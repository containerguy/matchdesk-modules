import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import type { ModuleContext, ModuleKioskScope, ModuleUser } from "@matchdesk/module-sdk";
import {
  distributeIntoGroups,
  separateGroups,
  drawTeams,
  koRoundCount,
  nextKoSlot,
  planKnockout,
  planRoundRobin,
  seedFromGroups,
  shuffle,
  standings,
  type Format,
  type PlannedMatch
} from "./bracket";
import type { TournamentSettings } from "./settings";

/*
 * Turniere, Sieger je Runde, Rückblick und Feedback.
 *
 * Ergebnisse (Einstellung resultMode, Standard "confirm"): ein Spieler eines beteiligten Teams meldet,
 * ein Spieler der Gegenseite bestätigt (oder meldet dasselbe). Widersprechen sich die Meldungen, steht
 * das Match auf "disputed" und die Orga entscheidet. Die Orga (tournaments.manage) kann jederzeit
 * eintragen und korrigieren, solange das Folgematch noch nicht gespielt ist.
 */

type Status = "signup" | "running" | "finished";
type MatchStatus = "waiting" | "ready" | "reported" | "disputed" | "done" | "bye";

type TournamentRow = {
  id: string;
  main_event_id: string | null;
  title: string;
  game_title: string | null;
  description: string | null;
  format: Format;
  team_size: number;
  group_count: number;
  advance_per_group: number;
  max_entries: number;
  status: Status;
  winner_entry_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type EntryRow = { id: string; tournament_id: string; name: string | null; seed: number; group_no: number | null };
type MemberRow = { entry_id: string; user_id: string; name: string | null };
type MatchRow = {
  id: string;
  tournament_id: string;
  stage: "group" | "ko";
  group_no: number | null;
  round_no: number;
  position: number;
  entry_a: string | null;
  entry_b: string | null;
  score_a: number | null;
  score_b: number | null;
  winner_entry_id: string | null;
  status: MatchStatus;
  reported_by_entry: string | null;
  report_a: number | null;
  report_b: number | null;
  counter_a: number | null;
  counter_b: number | null;
  reported_at: string | null;
  decided_by: string | null;
  updated_at: string;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

const FORMATS = ["ko", "groups", "groups_ko"] as const;
const score = z.number().int().min(0).max(999);
const text = (max: number) => z.string().trim().max(max);

const tournamentInput = z.object({
  title: text(120).min(1),
  gameTitle: text(120).nullable().optional(),
  description: text(2000).nullable().optional(),
  mainEventId: z.string().min(1).max(64).nullable().optional(),
  format: z.enum(FORMATS),
  teamSize: z.number().int().min(1).max(16).default(1),
  groupCount: z.number().int().min(1).max(16).default(1),
  advancePerGroup: z.number().int().min(1).max(8).default(2),
  maxEntries: z.number().int().min(2).max(256).default(64)
});

const tournamentUpdate = z.object({
  title: text(120).min(1).optional(),
  gameTitle: text(120).nullable().optional(),
  description: text(2000).nullable().optional(),
  format: z.enum(FORMATS).optional(),
  teamSize: z.number().int().min(1).max(16).optional(),
  groupCount: z.number().int().min(1).max(16).optional(),
  advancePerGroup: z.number().int().min(1).max(8).optional(),
  maxEntries: z.number().int().min(2).max(256).optional()
});

const resultInput = z.object({ scoreA: score, scoreB: score });
const roundResultInput = z.object({
  winnerUserIds: z.array(z.string().min(1).max(64)).min(1).max(64),
  note: text(300).nullable().optional()
});
const feedbackInput = z.object({ rating: z.number().int().min(1).max(5), comment: text(1000).nullable().optional() });
const idParam = z.string().min(1).max(64);

const now = () => new Date().toISOString();

export function register(ctx: ModuleContext) {
  const db = ctx.db;
  const settings = () => ctx.settings.get() as TournamentSettings;

  // Spalten des Kerns, die ältere Kerne oder die Testhilfe nicht haben.
  const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
  const roundColumns = columns("game_events");
  const userColumns = columns("users");
  const roundsNotDeleted = roundColumns.has("deleted_at") ? "AND g.deleted_at IS NULL" : "";
  const roundCreator = roundColumns.has("created_by_user_id");
  // Gelöschte Konten zeigen keinen Namen mehr.
  const userName = userColumns.has("deleted_at")
    ? "CASE WHEN u.deleted_at IS NULL THEN COALESCE(NULLIF(u.display_name, ''), u.username) END"
    : "COALESCE(NULLIF(u.display_name, ''), u.username)";

  // ---------- Hilfen ----------

  function fail(response: Response, error: unknown) {
    if (error instanceof HttpError) {
      response.status(error.status).json({ error: error.code });
      return;
    }
    if (error instanceof z.ZodError) {
      response.status(400).json({ error: "eingabe_ungueltig" });
      return;
    }
    ctx.log.error(error);
    response.status(500).json({ error: "modul_fehler" });
  }

  /** Lesende Route: angemeldet und tournaments.view. */
  function reader(handler: (user: ModuleUser, request: Request) => unknown) {
    return (request: Request, response: Response) => {
      try {
        const user = ctx.currentUser(request);
        if (!user) throw new HttpError(401, "nicht_angemeldet");
        if (!ctx.can(user, "tournaments.view")) throw new HttpError(403, "recht_fehlt");
        response.json(handler(user, request));
      } catch (error) {
        fail(response, error);
      }
    };
  }

  /** Schreibende Route: CSRF/Token-Schreibrecht prüft der Kern über requireWrite. */
  function writer(handler: (user: ModuleUser, request: Request) => unknown, status = 200) {
    return (request: Request, response: Response) => {
      try {
        if (!ctx.requireWrite(request, response)) return;
        const user = ctx.currentUser(request);
        if (!user) throw new HttpError(401, "nicht_angemeldet");
        if (!ctx.can(user, "tournaments.view")) throw new HttpError(403, "recht_fehlt");
        const result = db.transaction(() => handler(user, request))();
        response.status(status).json(result ?? { ok: true });
      } catch (error) {
        fail(response, error);
      }
    };
  }

  const param = (request: Request, name: string) => idParam.parse(String(request.params[name] ?? ""));

  function eventOf(mainEventId: string | null) {
    return mainEventId ? ctx.events.get(mainEventId) : null;
  }

  function requireVisibleEvent(user: ModuleUser, mainEventId: string) {
    const event = ctx.events.get(mainEventId);
    if (!event || !ctx.events.canSee(user, mainEventId)) throw new HttpError(404, "event_nicht_gefunden");
    return event;
  }

  const canManage = (user: ModuleUser, mainEventId: string | null) => ctx.can(user, "tournaments.manage", { mainEventId });
  const canPlay = (user: ModuleUser, mainEventId: string | null) => ctx.can(user, "tournaments.play", { mainEventId });

  function loadTournament(user: ModuleUser, id: string) {
    const tournament = db.prepare("SELECT * FROM tournaments_tournaments WHERE id = ?").get(id) as TournamentRow | undefined;
    if (!tournament || (tournament.main_event_id && !ctx.events.canSee(user, tournament.main_event_id))) {
      throw new HttpError(404, "turnier_nicht_gefunden");
    }
    return tournament;
  }

  function requireManage(user: ModuleUser, tournament: TournamentRow) {
    if (!canManage(user, tournament.main_event_id)) throw new HttpError(403, "recht_fehlt");
  }

  function touch(tournamentId: string) {
    db.prepare("UPDATE tournaments_tournaments SET updated_at = ? WHERE id = ?").run(now(), tournamentId);
  }

  // Ohne IDs: auch Turniere privater Events sollen nichts verraten. Die Seiten laden neu.
  const changed = () => ctx.realtime.broadcast("tournaments_changed");

  const entriesOf = (tournamentId: string) =>
    db.prepare("SELECT * FROM tournaments_entries WHERE tournament_id = ? ORDER BY seed, created_at").all(tournamentId) as EntryRow[];
  const membersOf = (tournamentId: string) =>
    db
      .prepare(
        `SELECT m.entry_id, m.user_id, ${userName} AS name FROM tournaments_members m JOIN users u ON u.id = m.user_id
         WHERE m.tournament_id = ? ORDER BY name`
      )
      .all(tournamentId) as MemberRow[];
  const matchesOf = (tournamentId: string) =>
    db
      .prepare("SELECT * FROM tournaments_matches WHERE tournament_id = ? ORDER BY stage DESC, group_no, round_no, position")
      .all(tournamentId) as MatchRow[];
  const signupsOf = (tournamentId: string) =>
    db
      .prepare(
        `SELECT s.user_id, ${userName} AS name FROM tournaments_signups s JOIN users u ON u.id = s.user_id
         WHERE s.tournament_id = ? ORDER BY s.created_at`
      )
      .all(tournamentId) as Array<{ user_id: string; name: string | null }>;

  /** Anzeigename je Eintrag: Teamname, sonst Name des (einzigen) Spielers; null = gelöschtes Konto. */
  function entryNames(entries: EntryRow[], members: MemberRow[]) {
    return new Map(
      entries.map((entry) => [entry.id, entry.name ?? members.find((member) => member.entry_id === entry.id)?.name ?? null])
    );
  }

  function myEntryId(tournamentId: string, userId: string) {
    return (
      (db.prepare("SELECT entry_id FROM tournaments_members WHERE tournament_id = ? AND user_id = ?").get(tournamentId, userId) as
        | { entry_id: string }
        | undefined)?.entry_id ?? null
    );
  }

  const memberIds = (entryId: string | null) =>
    entryId
      ? (db.prepare("SELECT user_id FROM tournaments_members WHERE entry_id = ?").all(entryId) as Array<{ user_id: string }>).map(
          (row) => row.user_id
        )
      : [];

  function groupTables(tournament: TournamentRow, entries: EntryRow[], matches: MatchRow[]) {
    if (tournament.format === "ko") return [];
    const groups = [...new Set(entries.map((entry) => entry.group_no).filter((group): group is number => group !== null))].sort((a, b) => a - b);
    return groups.map((groupNo) => ({
      groupNo,
      table: standings(
        entries.filter((entry) => entry.group_no === groupNo).map((entry) => entry.id),
        matches
          .filter((match) => match.stage === "group" && match.group_no === groupNo)
          .map((match) => ({
            groupNo: match.group_no,
            entryA: match.entry_a,
            entryB: match.entry_b,
            scoreA: match.score_a,
            scoreB: match.score_b,
            done: match.status === "done"
          }))
      )
    }));
  }

  function serialize(user: ModuleUser, tournament: TournamentRow, detail: boolean) {
    const event = eventOf(tournament.main_event_id);
    const manage = canManage(user, tournament.main_event_id);
    const play = canPlay(user, tournament.main_event_id);
    const entries = entriesOf(tournament.id);
    const members = membersOf(tournament.id);
    const names = entryNames(entries, members);
    const signups = signupsOf(tournament.id);
    const mine = myEntryId(tournament.id, user.id);
    const mode = settings().resultMode;
    const base = {
      id: tournament.id,
      mainEventId: tournament.main_event_id,
      mainEventName: event?.name ?? null,
      mainEventStatus: event?.status ?? null,
      title: tournament.title,
      gameTitle: tournament.game_title,
      description: tournament.description,
      format: tournament.format,
      teamSize: tournament.team_size,
      groupCount: tournament.group_count,
      advancePerGroup: tournament.advance_per_group,
      maxEntries: tournament.max_entries,
      status: tournament.status,
      createdAt: tournament.created_at,
      startedAt: tournament.started_at,
      finishedAt: tournament.finished_at,
      winner: tournament.winner_entry_id ? { id: tournament.winner_entry_id, name: names.get(tournament.winner_entry_id) ?? null } : null,
      canManage: manage,
      canPlay: play,
      resultMode: mode,
      signedUp: signups.some((signup) => signup.user_id === user.id),
      signupCount: signups.length,
      entryCount: entries.length,
      myEntryId: mine
    };
    if (!detail) return base;
    const matches = matchesOf(tournament.id);
    return {
      ...base,
      signups: signups.map((signup) => ({
        userId: signup.user_id,
        name: signup.name,
        entryId: members.find((member) => member.user_id === signup.user_id)?.entry_id ?? null
      })),
      entries: entries.map((entry) => ({
        id: entry.id,
        name: names.get(entry.id) ?? null,
        teamName: entry.name,
        seed: entry.seed,
        groupNo: entry.group_no,
        members: members.filter((member) => member.entry_id === entry.id).map((member) => ({ userId: member.user_id, name: member.name }))
      })),
      koRounds: matches.filter((match) => match.stage === "ko").reduce((max, match) => Math.max(max, match.round_no), 0),
      groups: groupTables(tournament, entries, matches).map((group) => ({
        groupNo: group.groupNo,
        table: group.table.map((row) => ({ ...row, name: names.get(row.entryId) ?? null }))
      })),
      matches: matches.map((match) => {
        const involved = Boolean(mine && (match.entry_a === mine || match.entry_b === mine));
        const open = tournament.status === "running" && ["ready", "reported", "disputed"].includes(match.status);
        const otherSide = match.status === "reported" && match.reported_by_entry !== mine;
        return {
          id: match.id,
          stage: match.stage,
          groupNo: match.group_no,
          roundNo: match.round_no,
          position: match.position,
          entryA: match.entry_a,
          entryB: match.entry_b,
          nameA: match.entry_a ? (names.get(match.entry_a) ?? null) : null,
          nameB: match.entry_b ? (names.get(match.entry_b) ?? null) : null,
          scoreA: match.score_a,
          scoreB: match.score_b,
          winnerEntryId: match.winner_entry_id,
          status: match.status,
          reportedByEntry: match.reported_by_entry,
          report: match.report_a !== null && match.report_b !== null ? { a: match.report_a, b: match.report_b } : null,
          counter: match.counter_a !== null && match.counter_b !== null ? { a: match.counter_a, b: match.counter_b } : null,
          // Strittig: nur noch die Orga entscheidet (bei "direct" gibt es keinen Streit).
          canReport: open && involved && play && mode !== "organizer" && !(mode === "confirm" && match.status === "disputed"),
          canConfirm: open && involved && play && mode === "confirm" && otherSide,
          canDecide: manage && tournament.status !== "signup" && match.status !== "bye" && match.status !== "waiting"
        };
      })
    };
  }

  // ---------- Benachrichtigungen ----------

  function pushTo(userIds: string[], title: string, body: string, tournamentId: string) {
    if (!settings().notifyMatches || userIds.length === 0) return;
    void ctx.push
      .toUsers([...new Set(userIds)], { title, body, url: `#mitmachen/tournaments/t/${tournamentId}` })
      .catch((error: unknown) => ctx.log.warn("Push fehlgeschlagen", error));
  }

  function matchLabel(tournament: TournamentRow, match: Pick<MatchRow, "entry_a" | "entry_b">) {
    const names = entryNames(entriesOf(tournament.id), membersOf(tournament.id));
    const name = (entryId: string | null) => (entryId ? (names.get(entryId) ?? "?") : "?");
    return `${name(match.entry_a)} – ${name(match.entry_b)} · ${tournament.title}`;
  }

  // ---------- Turnierablauf ----------

  function insertMatches(tournamentId: string, planned: PlannedMatch[]) {
    const insert = db.prepare(
      `INSERT INTO tournaments_matches (id, tournament_id, stage, group_no, round_no, position, entry_a, entry_b, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const timestamp = now();
    for (const match of planned) {
      const status: MatchStatus =
        match.entryA && match.entryB ? "ready" : match.stage === "ko" && match.roundNo === 1 ? "bye" : "waiting";
      insert.run(randomUUID(), tournamentId, match.stage, match.groupNo, match.roundNo, match.position, match.entryA, match.entryB, status, timestamp);
    }
    // Freilose: Wer ohne Gegner ist, zieht sofort weiter.
    const byes = db
      .prepare("SELECT * FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' AND status = 'bye'")
      .all(tournamentId) as MatchRow[];
    for (const bye of byes) {
      const winner = bye.entry_a ?? bye.entry_b;
      db.prepare("UPDATE tournaments_matches SET winner_entry_id = ? WHERE id = ?").run(winner, bye.id);
      advance(tournamentId, { ...bye, winner_entry_id: winner }, false);
    }
  }

  function koRounds(tournamentId: string) {
    return (
      (db.prepare("SELECT MAX(round_no) AS rounds FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko'").get(tournamentId) as {
        rounds: number | null;
      }).rounds ?? 0
    );
  }

  /** Sieger eines K.-o.-Matches ins Folgematch setzen; gibt das Folgematch zurück, wenn es jetzt spielbereit ist. */
  function advance(tournamentId: string, match: MatchRow, notify: boolean) {
    const slot = nextKoSlot(match.round_no, match.position, koRounds(tournamentId));
    if (!slot) return null;
    const next = db
      .prepare("SELECT * FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' AND round_no = ? AND position = ?")
      .get(tournamentId, slot.roundNo, slot.position) as MatchRow | undefined;
    if (!next) return null;
    const entryA = slot.slot === "a" ? match.winner_entry_id : next.entry_a;
    const entryB = slot.slot === "b" ? match.winner_entry_id : next.entry_b;
    const status: MatchStatus = entryA && entryB ? "ready" : "waiting";
    db.prepare(
      `UPDATE tournaments_matches SET entry_a = ?, entry_b = ?, status = ?, score_a = NULL, score_b = NULL, winner_entry_id = NULL,
       reported_by_entry = NULL, report_a = NULL, report_b = NULL, counter_a = NULL, counter_b = NULL, reported_at = NULL, updated_at = ?
       WHERE id = ?`
    ).run(entryA, entryB, status, now(), next.id);
    if (status === "ready" && notify) {
      const tournament = db.prepare("SELECT * FROM tournaments_tournaments WHERE id = ?").get(tournamentId) as TournamentRow;
      pushTo([...memberIds(entryA), ...memberIds(entryB)], "Dein nächstes Match", matchLabel(tournament, { entry_a: entryA, entry_b: entryB }), tournamentId);
    }
    return next;
  }

  function finish(tournament: TournamentRow, winnerEntryId: string | null) {
    db.prepare(
      "UPDATE tournaments_tournaments SET status = 'finished', winner_entry_id = ?, finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ?"
    ).run(winnerEntryId, now(), now(), tournament.id);
    if (tournament.status !== "finished") {
      const names = entryNames(entriesOf(tournament.id), membersOf(tournament.id));
      const allMembers = (db.prepare("SELECT user_id FROM tournaments_members WHERE tournament_id = ?").all(tournament.id) as Array<{ user_id: string }>).map(
        (row) => row.user_id
      );
      const winnerName = winnerEntryId ? (names.get(winnerEntryId) ?? "?") : "?";
      pushTo(allMembers, `${tournament.title}: Turnier beendet`, `Sieger: ${winnerName}`, tournament.id);
      ctx.audit({ action: "finished", summary: `Turnier „${tournament.title}“ beendet, Sieger: ${winnerName}`, entityId: tournament.id });
    }
  }

  /** Nach jedem Ergebnis: Gruppenphase abgeschlossen? Finale gespielt? */
  function afterResult(tournamentId: string) {
    const tournament = db.prepare("SELECT * FROM tournaments_tournaments WHERE id = ?").get(tournamentId) as TournamentRow;
    const matches = matchesOf(tournamentId);
    const groupMatches = matches.filter((match) => match.stage === "group");
    const koMatches = matches.filter((match) => match.stage === "ko");
    const groupsDone = groupMatches.length > 0 && groupMatches.every((match) => match.status === "done");

    if (tournament.format === "groups") {
      if (groupsDone) {
        const tables = groupTables(tournament, entriesOf(tournamentId), matches);
        finish(tournament, tables[0]?.table[0]?.entryId ?? null);
      } else if (tournament.status === "finished") {
        // Korrektur nach dem Ende ist nur über ein Ergebnis möglich, das danach wieder „done“ ist.
        reopen(tournamentId);
      }
      return;
    }

    if (tournament.format === "groups_ko" && groupsDone && koMatches.length === 0) {
      const tables = groupTables(tournament, entriesOf(tournamentId), matches);
      const seeded = seedFromGroups(
        tables.map((group) => group.table),
        tournament.advance_per_group
      );
      const groupOf = new Map(entriesOf(tournamentId).map((entry) => [entry.id, entry.group_no]));
      insertMatches(tournamentId, separateGroups(planKnockout(seeded), groupOf));
      for (const match of db
        .prepare("SELECT * FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' AND round_no = 1 AND status = 'ready'")
        .all(tournamentId) as MatchRow[]) {
        pushTo([...memberIds(match.entry_a), ...memberIds(match.entry_b)], "K.-o.-Phase: dein Match", matchLabel(tournament, match), tournamentId);
      }
      return;
    }

    const rounds = koRounds(tournamentId);
    const final = db
      .prepare("SELECT * FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' AND round_no = ? AND position = 0")
      .get(tournamentId, rounds) as MatchRow | undefined;
    if (final && (final.status === "done" || final.status === "bye")) {
      finish(tournament, final.winner_entry_id);
    } else if (tournament.status === "finished") {
      reopen(tournamentId);
    }
  }

  function reopen(tournamentId: string) {
    db.prepare("UPDATE tournaments_tournaments SET status = 'running', winner_entry_id = NULL, finished_at = NULL, updated_at = ? WHERE id = ?").run(
      now(),
      tournamentId
    );
  }

  /** Ergebnis festschreiben (Bestätigung, direkte Meldung oder Orga). */
  function applyResult(tournament: TournamentRow, match: MatchRow, scoreA: number, scoreB: number, decidedBy: string | null) {
    if (match.stage === "ko" && scoreA === scoreB) throw new HttpError(400, "unentschieden_im_ko");
    const winner = scoreA > scoreB ? match.entry_a : scoreA < scoreB ? match.entry_b : null;

    if (match.status === "done") {
      // Korrektur: in der Gruppenphase nur, solange die K.-o.-Phase noch nicht steht; im K.-o.
      // nur, solange das Folgematch nicht gespielt ist.
      if (match.stage === "group") {
        const ko = db.prepare("SELECT 1 FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' LIMIT 1").get(tournament.id);
        if (ko) throw new HttpError(409, "ko_phase_laeuft");
      } else {
        const slot = nextKoSlot(match.round_no, match.position, koRounds(tournament.id));
        if (slot) {
          const next = db
            .prepare("SELECT status FROM tournaments_matches WHERE tournament_id = ? AND stage = 'ko' AND round_no = ? AND position = ?")
            .get(tournament.id, slot.roundNo, slot.position) as { status: MatchStatus } | undefined;
          if (next && next.status === "done") throw new HttpError(409, "folgematch_gespielt");
        }
      }
    }

    const winnerChanged = match.status !== "done" || match.winner_entry_id !== winner;
    db.prepare(
      `UPDATE tournaments_matches SET score_a = ?, score_b = ?, winner_entry_id = ?, status = 'done', decided_by = ?,
       counter_a = NULL, counter_b = NULL, updated_at = ? WHERE id = ?`
    ).run(scoreA, scoreB, winner, decidedBy, now(), match.id);
    if (match.stage === "ko" && winnerChanged) advance(tournament.id, { ...match, winner_entry_id: winner }, true);
    afterResult(tournament.id);
  }

  function loadMatch(user: ModuleUser, matchId: string) {
    const match = db.prepare("SELECT * FROM tournaments_matches WHERE id = ?").get(matchId) as MatchRow | undefined;
    if (!match) throw new HttpError(404, "match_nicht_gefunden");
    const tournament = loadTournament(user, match.tournament_id);
    return { match, tournament };
  }

  function startTournament(user: ModuleUser, tournament: TournamentRow) {
    if (tournament.status !== "signup") throw new HttpError(409, "turnier_laeuft_schon");
    const timestamp = now();
    if (tournament.team_size === 1) {
      db.prepare("DELETE FROM tournaments_entries WHERE tournament_id = ?").run(tournament.id);
      const players = shuffle(signupsOf(tournament.id).map((signup) => signup.user_id));
      if (players.length > tournament.max_entries) throw new HttpError(409, "zu_viele_teilnehmer");
      players.forEach((userId, index) => {
        const entryId = randomUUID();
        db.prepare("INSERT INTO tournaments_entries (id, tournament_id, name, seed, group_no, created_at) VALUES (?, ?, NULL, ?, NULL, ?)").run(
          entryId,
          tournament.id,
          index + 1,
          timestamp
        );
        db.prepare("INSERT INTO tournaments_members (entry_id, tournament_id, user_id) VALUES (?, ?, ?)").run(entryId, tournament.id, userId);
      });
    } else {
      const unassigned = db
        .prepare(
          `SELECT COUNT(*) AS count FROM tournaments_signups s
           WHERE s.tournament_id = ? AND NOT EXISTS (SELECT 1 FROM tournaments_members m WHERE m.tournament_id = s.tournament_id AND m.user_id = s.user_id)`
        )
        .get(tournament.id) as { count: number };
      if (unassigned.count > 0) throw new HttpError(409, "spieler_ohne_team");
      const empty = db
        .prepare(
          `SELECT COUNT(*) AS count FROM tournaments_entries e
           WHERE e.tournament_id = ? AND NOT EXISTS (SELECT 1 FROM tournaments_members m WHERE m.entry_id = e.id)`
        )
        .get(tournament.id) as { count: number };
      if (empty.count > 0) throw new HttpError(409, "team_leer");
      // Setzliste der Teams zufällig, damit die Auslosung nicht die Paarungen bestimmt.
      shuffle(entriesOf(tournament.id)).forEach((entry, index) =>
        db.prepare("UPDATE tournaments_entries SET seed = ? WHERE id = ?").run(index + 1, entry.id)
      );
    }

    const entries = entriesOf(tournament.id).map((entry) => entry.id);
    if (entries.length < 2) throw new HttpError(409, "zu_wenige_teilnehmer");
    if (entries.length > tournament.max_entries) throw new HttpError(409, "zu_viele_teilnehmer");

    if (tournament.format === "ko") {
      insertMatches(tournament.id, planKnockout(entries));
    } else {
      const groupCount = tournament.format === "groups" ? 1 : tournament.group_count;
      if (tournament.format === "groups_ko") {
        if (groupCount < 2) throw new HttpError(409, "zu_wenige_gruppen");
        if (entries.length < groupCount * 2) throw new HttpError(409, "zu_wenige_teilnehmer");
        const smallest = Math.floor(entries.length / groupCount);
        if (tournament.advance_per_group > smallest || tournament.advance_per_group * groupCount < 2) {
          throw new HttpError(409, "weiterkommen_ungueltig");
        }
      }
      const groups = distributeIntoGroups(entries, groupCount);
      groups.forEach((group, index) => {
        for (const entryId of group) db.prepare("UPDATE tournaments_entries SET group_no = ? WHERE id = ?").run(index + 1, entryId);
        insertMatches(tournament.id, planRoundRobin(group, index + 1));
      });
    }
    db.prepare("UPDATE tournaments_tournaments SET status = 'running', started_at = ?, updated_at = ? WHERE id = ?").run(timestamp, timestamp, tournament.id);
    db.prepare("DELETE FROM tournaments_signups WHERE tournament_id = ?").run(tournament.id);
    afterResult(tournament.id);

    const players = (db.prepare("SELECT user_id FROM tournaments_members WHERE tournament_id = ?").all(tournament.id) as Array<{ user_id: string }>).map(
      (row) => row.user_id
    );
    pushTo(players, `${tournament.title} startet`, "Der Turnierplan steht. Schau nach, gegen wen du spielst.", tournament.id);
    ctx.audit({
      actor: user,
      action: "started",
      summary: `Turnier „${tournament.title}“ gestartet (${entries.length} Teilnehmer)`,
      entityId: tournament.id
    });
  }

  // ---------- Routen: Turniere ----------

  /** Events für Filter und Formulare; `manageable` = darf dort Turniere anlegen. */
  ctx.router.get(
    "/events",
    reader((user) => {
      const rows = db
        .prepare(
          `SELECT id FROM main_events
           ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
                    COALESCE(ended_at, started_at, planned_start_at) DESC LIMIT 200`
        )
        .all() as Array<{ id: string }>;
      return {
        canManageGlobal: canManage(user, null),
        currentEventId: ctx.events.currentIdOf(user),
        events: rows
          .filter((row) => ctx.events.canSee(user, row.id))
          .map((row) => ctx.events.get(row.id)!)
          .map((event) => ({ id: event.id, name: event.name, status: event.status, manageable: canManage(user, event.id) }))
      };
    })
  );

  ctx.router.get(
    "/tournaments",
    reader((user, request) => {
      const filter = typeof request.query.mainEventId === "string" ? request.query.mainEventId : "";
      const rows = (
        filter === "global"
          ? db.prepare("SELECT * FROM tournaments_tournaments WHERE main_event_id IS NULL ORDER BY created_at DESC LIMIT 200").all()
          : filter
            ? db.prepare("SELECT * FROM tournaments_tournaments WHERE main_event_id = ? ORDER BY created_at DESC LIMIT 200").all(filter)
            : db.prepare("SELECT * FROM tournaments_tournaments ORDER BY created_at DESC LIMIT 200").all()
      ) as TournamentRow[];
      return {
        tournaments: rows
          .filter((row) => !row.main_event_id || ctx.events.canSee(user, row.main_event_id))
          .map((row) => serialize(user, row, false))
      };
    })
  );

  ctx.router.get(
    "/tournaments/:id",
    reader((user, request) => serialize(user, loadTournament(user, param(request, "id")), true))
  );

  ctx.router.post(
    "/tournaments",
    writer((user, request) => {
      const input = tournamentInput.parse(request.body);
      const mainEventId = input.mainEventId ?? null;
      if (!canManage(user, mainEventId)) throw new HttpError(403, "recht_fehlt");
      if (mainEventId) {
        const event = requireVisibleEvent(user, mainEventId);
        if (event.status === "ended") throw new HttpError(409, "event_beendet");
      }
      const id = randomUUID();
      const timestamp = now();
      db.prepare(
        `INSERT INTO tournaments_tournaments (id, main_event_id, title, game_title, description, format, team_size, group_count,
           advance_per_group, max_entries, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'signup', ?, ?, ?)`
      ).run(
        id,
        mainEventId,
        input.title,
        input.gameTitle || null,
        input.description || null,
        input.format,
        input.teamSize,
        input.format === "groups" ? 1 : input.format === "groups_ko" ? Math.max(2, input.groupCount) : 1,
        input.advancePerGroup,
        input.maxEntries,
        user.id,
        timestamp,
        timestamp
      );
      ctx.audit({ actor: user, action: "created", summary: `Turnier „${input.title}“ angelegt`, entityId: id, metadata: { mainEventId } });
      changed();
      return serialize(user, db.prepare("SELECT * FROM tournaments_tournaments WHERE id = ?").get(id) as TournamentRow, true);
    }, 201)
  );

  ctx.router.patch(
    "/tournaments/:id",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      const input = tournamentUpdate.parse(request.body);
      const structural = ["format", "teamSize", "groupCount", "advancePerGroup", "maxEntries"].some(
        (key) => (input as Record<string, unknown>)[key] !== undefined
      );
      if (structural && tournament.status !== "signup") throw new HttpError(409, "turnier_laeuft_schon");
      const format = input.format ?? tournament.format;
      const teamSize = input.teamSize ?? tournament.team_size;
      if (teamSize !== tournament.team_size) {
        // Andere Teamgröße: gebildete Teams passen nicht mehr.
        db.prepare("DELETE FROM tournaments_entries WHERE tournament_id = ?").run(tournament.id);
      }
      const groupCount = format === "groups" ? 1 : format === "groups_ko" ? Math.max(2, input.groupCount ?? tournament.group_count) : 1;
      db.prepare(
        `UPDATE tournaments_tournaments SET title = ?, game_title = ?, description = ?, format = ?, team_size = ?, group_count = ?,
         advance_per_group = ?, max_entries = ?, updated_at = ? WHERE id = ?`
      ).run(
        input.title ?? tournament.title,
        input.gameTitle !== undefined ? input.gameTitle || null : tournament.game_title,
        input.description !== undefined ? input.description || null : tournament.description,
        format,
        teamSize,
        groupCount,
        input.advancePerGroup ?? tournament.advance_per_group,
        input.maxEntries ?? tournament.max_entries,
        now(),
        tournament.id
      );
      changed();
      return serialize(user, loadTournament(user, tournament.id), true);
    })
  );

  ctx.router.delete(
    "/tournaments/:id",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      db.prepare("DELETE FROM tournaments_tournaments WHERE id = ?").run(tournament.id);
      ctx.audit({ actor: user, action: "deleted", summary: `Turnier „${tournament.title}“ gelöscht`, entityId: tournament.id });
      changed();
      return { ok: true };
    })
  );

  function requireSignupOpen(tournament: TournamentRow) {
    if (tournament.status !== "signup") throw new HttpError(409, "anmeldung_geschlossen");
    const event = eventOf(tournament.main_event_id);
    if (event?.status === "ended") throw new HttpError(409, "event_beendet");
  }

  function addSignup(tournament: TournamentRow, userId: string) {
    if (db.prepare("SELECT 1 FROM tournaments_signups WHERE tournament_id = ? AND user_id = ?").get(tournament.id, userId)) return;
    const count = (db.prepare("SELECT COUNT(*) AS count FROM tournaments_signups WHERE tournament_id = ?").get(tournament.id) as { count: number }).count;
    if (count >= tournament.max_entries * tournament.team_size) throw new HttpError(409, "turnier_voll");
    db.prepare("INSERT OR IGNORE INTO tournaments_signups (tournament_id, user_id, created_at) VALUES (?, ?, ?)").run(tournament.id, userId, now());
  }

  function removeSignup(tournament: TournamentRow, userId: string) {
    db.prepare("DELETE FROM tournaments_signups WHERE tournament_id = ? AND user_id = ?").run(tournament.id, userId);
    db.prepare("DELETE FROM tournaments_members WHERE tournament_id = ? AND user_id = ?").run(tournament.id, userId);
  }

  ctx.router.post(
    "/tournaments/:id/signup",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      if (!canPlay(user, tournament.main_event_id)) throw new HttpError(403, "recht_fehlt");
      requireSignupOpen(tournament);
      addSignup(tournament, user.id);
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  ctx.router.delete(
    "/tournaments/:id/signup",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireSignupOpen(tournament);
      removeSignup(tournament, user.id);
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  /** Orga meldet jemanden an (Benutzername), z. B. wer am Platz kein Handy hat. */
  ctx.router.post(
    "/tournaments/:id/signups",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      const { username } = z.object({ username: text(64).min(1) }).parse(request.body);
      const deletedFilter = userColumns.has("deleted_at") ? "AND deleted_at IS NULL" : "";
      const target = db.prepare(`SELECT id, role FROM users WHERE username = ? ${deletedFilter}`).get(username) as
        | { id: string; role: string }
        | undefined;
      if (!target) throw new HttpError(404, "benutzer_nicht_gefunden");
      if (tournament.main_event_id && !ctx.events.canSee(target, tournament.main_event_id)) throw new HttpError(409, "benutzer_sieht_event_nicht");
      addSignup(tournament, target.id);
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  ctx.router.delete(
    "/tournaments/:id/signups/:userId",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      removeSignup(tournament, param(request, "userId"));
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  /** Teams zufällig aus den Angemeldeten bilden (ersetzt vorhandene Teams). */
  ctx.router.post(
    "/tournaments/:id/teams/draw",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      if (tournament.team_size < 2) throw new HttpError(409, "kein_teamturnier");
      const players = signupsOf(tournament.id).map((signup) => signup.user_id);
      if (players.length < 2) throw new HttpError(409, "zu_wenige_teilnehmer");
      const teams = drawTeams(players, tournament.team_size);
      if (teams.length > tournament.max_entries) throw new HttpError(409, "zu_viele_teilnehmer");
      db.prepare("DELETE FROM tournaments_entries WHERE tournament_id = ?").run(tournament.id);
      const timestamp = now();
      teams.forEach((team, index) => {
        const entryId = randomUUID();
        db.prepare("INSERT INTO tournaments_entries (id, tournament_id, name, seed, group_no, created_at) VALUES (?, ?, ?, ?, NULL, ?)").run(
          entryId,
          tournament.id,
          `Team ${index + 1}`,
          index + 1,
          timestamp
        );
        for (const userId of team) {
          db.prepare("INSERT INTO tournaments_members (entry_id, tournament_id, user_id) VALUES (?, ?, ?)").run(entryId, tournament.id, userId);
        }
      });
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  /** Leeres Team anlegen (für Teams per Hand). */
  ctx.router.post(
    "/tournaments/:id/teams",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      if (tournament.team_size < 2) throw new HttpError(409, "kein_teamturnier");
      const { name } = z.object({ name: text(60).min(1) }).parse(request.body);
      const count = entriesOf(tournament.id).length;
      if (count >= tournament.max_entries) throw new HttpError(409, "turnier_voll");
      db.prepare("INSERT INTO tournaments_entries (id, tournament_id, name, seed, group_no, created_at) VALUES (?, ?, ?, ?, NULL, ?)").run(
        randomUUID(),
        tournament.id,
        name,
        count + 1,
        now()
      );
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    }, 201)
  );

  function loadTeam(tournament: TournamentRow, entryId: string) {
    const entry = db.prepare("SELECT * FROM tournaments_entries WHERE id = ? AND tournament_id = ?").get(entryId, tournament.id) as EntryRow | undefined;
    if (!entry) throw new HttpError(404, "team_nicht_gefunden");
    if (tournament.team_size < 2) throw new HttpError(409, "kein_teamturnier");
    return entry;
  }

  /** Teamnamen ändern geht auch während des Turniers. */
  ctx.router.patch(
    "/tournaments/:id/teams/:entryId",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      const entry = loadTeam(tournament, param(request, "entryId"));
      const { name } = z.object({ name: text(60).min(1) }).parse(request.body);
      db.prepare("UPDATE tournaments_entries SET name = ? WHERE id = ?").run(name, entry.id);
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  ctx.router.delete(
    "/tournaments/:id/teams/:entryId",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      const entry = loadTeam(tournament, param(request, "entryId"));
      db.prepare("DELETE FROM tournaments_entries WHERE id = ?").run(entry.id);
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  /** Angemeldeten Spieler in ein Team setzen (entryId null = aus dem Team nehmen). */
  ctx.router.put(
    "/tournaments/:id/members/:userId",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      requireSignupOpen(tournament);
      const userId = param(request, "userId");
      const { entryId } = z.object({ entryId: idParam.nullable() }).parse(request.body);
      const signedUp = db.prepare("SELECT 1 FROM tournaments_signups WHERE tournament_id = ? AND user_id = ?").get(tournament.id, userId);
      if (!signedUp) throw new HttpError(404, "nicht_angemeldet_im_turnier");
      db.prepare("DELETE FROM tournaments_members WHERE tournament_id = ? AND user_id = ?").run(tournament.id, userId);
      if (entryId) {
        const entry = loadTeam(tournament, entryId);
        const size = (db.prepare("SELECT COUNT(*) AS count FROM tournaments_members WHERE entry_id = ?").get(entry.id) as { count: number }).count;
        if (size >= tournament.team_size) throw new HttpError(409, "team_voll");
        db.prepare("INSERT INTO tournaments_members (entry_id, tournament_id, user_id) VALUES (?, ?, ?)").run(entry.id, tournament.id, userId);
      }
      touch(tournament.id);
      changed();
      return serialize(user, tournament, true);
    })
  );

  ctx.router.post(
    "/tournaments/:id/start",
    writer((user, request) => {
      const tournament = loadTournament(user, param(request, "id"));
      requireManage(user, tournament);
      startTournament(user, tournament);
      changed();
      return serialize(user, loadTournament(user, tournament.id), true);
    })
  );

  // ---------- Routen: Ergebnisse ----------

  ctx.router.post(
    "/matches/:id/report",
    writer((user, request) => {
      const { match, tournament } = loadMatch(user, param(request, "id"));
      const { scoreA, scoreB } = resultInput.parse(request.body);
      const mode = settings().resultMode;
      if (mode === "organizer") throw new HttpError(403, "nur_orga");
      if (!canPlay(user, tournament.main_event_id)) throw new HttpError(403, "recht_fehlt");
      if (tournament.status !== "running" || !["ready", "reported", "disputed"].includes(match.status)) {
        throw new HttpError(409, "match_nicht_offen");
      }
      const mine = myEntryId(tournament.id, user.id);
      if (!mine || (mine !== match.entry_a && mine !== match.entry_b)) throw new HttpError(403, "nicht_beteiligt");
      if (match.stage === "ko" && scoreA === scoreB) throw new HttpError(400, "unentschieden_im_ko");

      if (mode === "direct") {
        applyResult(tournament, match, scoreA, scoreB, user.id);
      } else if (match.status === "ready" || (match.status === "reported" && match.reported_by_entry === mine)) {
        // Erste Meldung (oder eigene Meldung ändern): Gegenseite muss bestätigen.
        db.prepare(
          `UPDATE tournaments_matches SET status = 'reported', reported_by_entry = ?, report_a = ?, report_b = ?, reported_at = ?,
           counter_a = NULL, counter_b = NULL, updated_at = ? WHERE id = ?`
        ).run(mine, scoreA, scoreB, now(), now(), match.id);
        const other = mine === match.entry_a ? match.entry_b : match.entry_a;
        pushTo(memberIds(other), "Ergebnis bestätigen", `${scoreA}:${scoreB} · ${matchLabel(tournament, match)}`, tournament.id);
      } else if (match.status === "reported" && match.report_a === scoreA && match.report_b === scoreB) {
        applyResult(tournament, match, scoreA, scoreB, null);
      } else if (match.status === "reported") {
        db.prepare("UPDATE tournaments_matches SET status = 'disputed', counter_a = ?, counter_b = ?, updated_at = ? WHERE id = ?").run(
          scoreA,
          scoreB,
          now(),
          match.id
        );
        ctx.audit({
          actor: user,
          action: "disputed",
          summary: `Ergebnis strittig in „${tournament.title}“: ${match.report_a}:${match.report_b} gegen ${scoreA}:${scoreB}`,
          entityId: match.id
        });
      } else {
        // disputed: nur noch die Orga entscheidet.
        throw new HttpError(409, "ergebnis_strittig");
      }
      touch(tournament.id);
      changed();
      return serialize(user, loadTournament(user, tournament.id), true);
    })
  );

  ctx.router.post(
    "/matches/:id/confirm",
    writer((user, request) => {
      const { match, tournament } = loadMatch(user, param(request, "id"));
      if (settings().resultMode !== "confirm") throw new HttpError(409, "keine_bestaetigung_noetig");
      if (!canPlay(user, tournament.main_event_id)) throw new HttpError(403, "recht_fehlt");
      if (tournament.status !== "running" || match.status !== "reported" || match.report_a === null || match.report_b === null) {
        throw new HttpError(409, "nichts_zu_bestaetigen");
      }
      const mine = myEntryId(tournament.id, user.id);
      if (!mine || (mine !== match.entry_a && mine !== match.entry_b)) throw new HttpError(403, "nicht_beteiligt");
      if (mine === match.reported_by_entry) throw new HttpError(409, "eigene_meldung");
      applyResult(tournament, match, match.report_a, match.report_b, null);
      touch(tournament.id);
      changed();
      return serialize(user, loadTournament(user, tournament.id), true);
    })
  );

  /** Orga trägt ein oder korrigiert. */
  ctx.router.put(
    "/matches/:id/result",
    writer((user, request) => {
      const { match, tournament } = loadMatch(user, param(request, "id"));
      requireManage(user, tournament);
      if (tournament.status === "signup" || match.status === "waiting" || match.status === "bye" || !match.entry_a || !match.entry_b) {
        throw new HttpError(409, "match_nicht_offen");
      }
      const { scoreA, scoreB } = resultInput.parse(request.body);
      const before = match.status === "done" ? `${match.score_a}:${match.score_b}` : null;
      applyResult(tournament, match, scoreA, scoreB, user.id);
      ctx.audit({
        actor: user,
        action: before ? "result_corrected" : "result_set",
        summary: before
          ? `Ergebnis in „${tournament.title}“ korrigiert: ${before} → ${scoreA}:${scoreB}`
          : `Ergebnis in „${tournament.title}“ eingetragen: ${scoreA}:${scoreB}`,
        entityId: match.id
      });
      touch(tournament.id);
      changed();
      return serialize(user, loadTournament(user, tournament.id), true);
    })
  );

  // ---------- Sieger je Runde ----------

  type RoundRow = { id: string; game_title: string; status: string; starts_at: string | null; main_event_id: string | null; created_by: string | null };

  function loadRound(gameEventId: string) {
    const round = db
      .prepare(
        `SELECT g.id, g.game_title, g.status, g.starts_at, g.main_event_id, ${roundCreator ? "g.created_by_user_id" : "NULL"} AS created_by
         FROM game_events g WHERE g.id = ? ${roundsNotDeleted}`
      )
      .get(gameEventId) as RoundRow | undefined;
    if (!round) throw new HttpError(404, "runde_nicht_gefunden");
    return round;
  }

  const canRecordRound = (user: ModuleUser, round: RoundRow) => canManage(user, round.main_event_id) || (round.created_by !== null && round.created_by === user.id);

  function roundParticipants(gameEventId: string) {
    return db
      .prepare(
        `SELECT p.user_id, ${userName} AS name FROM participations p JOIN users u ON u.id = p.user_id
         WHERE p.event_id = ? AND p.status = 'joined' ORDER BY name`
      )
      .all(gameEventId) as Array<{ user_id: string; name: string | null }>;
  }

  function roundWinners(gameEventId: string) {
    return db
      .prepare(
        `SELECT w.user_id, ${userName} AS name FROM tournaments_round_winners w JOIN users u ON u.id = w.user_id
         WHERE w.game_event_id = ? ORDER BY name`
      )
      .all(gameEventId) as Array<{ user_id: string; name: string | null }>;
  }

  function serializeRound(user: ModuleUser, round: RoundRow) {
    const result = db.prepare("SELECT note, recorded_at FROM tournaments_round_results WHERE game_event_id = ?").get(round.id) as
      | { note: string | null; recorded_at: string }
      | undefined;
    return {
      id: round.id,
      gameTitle: round.game_title,
      status: round.status,
      startsAt: round.starts_at,
      participants: roundParticipants(round.id).map((row) => ({ userId: row.user_id, name: row.name })),
      winners: roundWinners(round.id).map((row) => ({ userId: row.user_id, name: row.name })),
      note: result?.note ?? null,
      recordedAt: result?.recorded_at ?? null,
      canRecord: canRecordRound(user, round)
    };
  }

  ctx.router.get(
    "/events/:id/rounds",
    reader((user, request) => {
      const mainEventId = param(request, "id");
      requireVisibleEvent(user, mainEventId);
      const rounds = db
        .prepare(
          `SELECT g.id, g.game_title, g.status, g.starts_at, g.main_event_id, ${roundCreator ? "g.created_by_user_id" : "NULL"} AS created_by
           FROM game_events g WHERE g.main_event_id = ? AND g.status != 'cancelled' ${roundsNotDeleted}
           ORDER BY datetime(g.starts_at) DESC LIMIT 300`
        )
        .all(mainEventId) as RoundRow[];
      return { rounds: rounds.map((round) => serializeRound(user, round)) };
    })
  );

  ctx.router.put(
    "/rounds/:id/result",
    writer((user, request) => {
      const round = loadRound(param(request, "id"));
      if (round.main_event_id) requireVisibleEvent(user, round.main_event_id);
      if (!canRecordRound(user, round)) throw new HttpError(403, "recht_fehlt");
      const input = roundResultInput.parse(request.body);
      const allowed = new Set(roundParticipants(round.id).map((row) => row.user_id));
      const winners = [...new Set(input.winnerUserIds)];
      if (winners.some((userId) => !allowed.has(userId))) throw new HttpError(400, "sieger_nicht_dabei");
      db.prepare(
        `INSERT INTO tournaments_round_results (game_event_id, main_event_id, note, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (game_event_id) DO UPDATE SET main_event_id = excluded.main_event_id, note = excluded.note,
           recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at`
      ).run(round.id, round.main_event_id, input.note || null, user.id, now());
      db.prepare("DELETE FROM tournaments_round_winners WHERE game_event_id = ?").run(round.id);
      for (const userId of winners) db.prepare("INSERT INTO tournaments_round_winners (game_event_id, user_id) VALUES (?, ?)").run(round.id, userId);
      ctx.audit({ actor: user, action: "round_result", summary: `Sieger für Runde „${round.game_title}“ eingetragen`, entityId: round.id });
      changed();
      return serializeRound(user, round);
    })
  );

  ctx.router.delete(
    "/rounds/:id/result",
    writer((user, request) => {
      const round = loadRound(param(request, "id"));
      if (round.main_event_id) requireVisibleEvent(user, round.main_event_id);
      if (!canRecordRound(user, round)) throw new HttpError(403, "recht_fehlt");
      db.prepare("DELETE FROM tournaments_round_results WHERE game_event_id = ?").run(round.id);
      changed();
      return serializeRound(user, round);
    })
  );

  // ---------- Rückblick und Feedback ----------

  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { count: number }).count;

  function canGiveFeedback(user: ModuleUser, mainEventId: string) {
    const event = ctx.events.get(mainEventId);
    return Boolean(
      event && event.status === "ended" && canPlay(user, mainEventId) && ctx.events.participantStatus(mainEventId, user.id) === "joined"
    );
  }

  ctx.router.get(
    "/events/:id/review",
    reader((user, request) => {
      const mainEventId = param(request, "id");
      const event = requireVisibleEvent(user, mainEventId);
      const manage = canManage(user, mainEventId);
      const games = db
        .prepare(
          `SELECT g.game_title AS gameTitle, COUNT(*) AS rounds FROM game_events g
           WHERE g.main_event_id = ? AND g.status != 'cancelled' ${roundsNotDeleted}
           GROUP BY g.game_title ORDER BY rounds DESC, g.game_title LIMIT 10`
        )
        .all(mainEventId) as Array<{ gameTitle: string; rounds: number }>;
      const roundCount = count(
        `SELECT COUNT(*) AS count FROM game_events g WHERE g.main_event_id = ? AND g.status != 'cancelled' ${roundsNotDeleted}`,
        mainEventId
      );
      const players = count(
        `SELECT COUNT(DISTINCT p.user_id) AS count FROM participations p JOIN game_events g ON g.id = p.event_id
         WHERE g.main_event_id = ? AND p.status = 'joined' AND g.status != 'cancelled' ${roundsNotDeleted}`,
        mainEventId
      );
      const participants = count(
        "SELECT COUNT(*) AS count FROM main_event_participants WHERE main_event_id = ? AND status = 'joined'",
        mainEventId
      );
      const leaderboard = db
        .prepare(
          `SELECT ${userName} AS name, COUNT(*) AS wins FROM tournaments_round_winners w
           JOIN tournaments_round_results r ON r.game_event_id = w.game_event_id
           JOIN game_events g ON g.id = r.game_event_id
           JOIN users u ON u.id = w.user_id
           WHERE g.main_event_id = ? ${roundsNotDeleted} GROUP BY w.user_id ORDER BY wins DESC, name LIMIT 10`
        )
        .all(mainEventId) as Array<{ name: string | null; wins: number }>;
      const tournaments = (db.prepare("SELECT * FROM tournaments_tournaments WHERE main_event_id = ? ORDER BY created_at").all(mainEventId) as TournamentRow[]).map(
        (tournament) => {
          const names = entryNames(entriesOf(tournament.id), membersOf(tournament.id));
          return {
            id: tournament.id,
            title: tournament.title,
            gameTitle: tournament.game_title,
            status: tournament.status,
            entryCount: count("SELECT COUNT(*) AS count FROM tournaments_entries WHERE tournament_id = ?", tournament.id),
            winner: tournament.winner_entry_id ? (names.get(tournament.winner_entry_id) ?? null) : null
          };
        }
      );
      const feedbackRows = db
        .prepare("SELECT rating, comment, user_id, created_at FROM tournaments_feedback WHERE main_event_id = ? ORDER BY created_at")
        .all(mainEventId) as Array<{ rating: number; comment: string | null; user_id: string | null; created_at: string }>;
      const mine = feedbackRows.find((row) => row.user_id === user.id);
      const distribution = [1, 2, 3, 4, 5].map((stars) => feedbackRows.filter((row) => row.rating === stars).length);
      return {
        event: { id: event.id, name: event.name, status: event.status, startedAt: event.startedAt, endedAt: event.endedAt },
        stats: { participants, rounds: roundCount, players, games },
        leaderboard,
        tournaments,
        feedback: {
          count: feedbackRows.length,
          average: feedbackRows.length ? Math.round((feedbackRows.reduce((sum, row) => sum + row.rating, 0) / feedbackRows.length) * 10) / 10 : null,
          distribution,
          // Anonym: nur Texte ohne Namen, nur für die Orga, gemischt statt in Abgabereihenfolge.
          comments: manage
            ? shuffle(feedbackRows.filter((row) => row.comment).map((row) => ({ rating: row.rating, comment: row.comment! })))
            : null,
          mine: mine ? { rating: mine.rating, comment: mine.comment } : null,
          canGive: canGiveFeedback(user, mainEventId)
        },
        canManage: manage
      };
    })
  );

  ctx.router.put(
    "/events/:id/feedback",
    writer((user, request) => {
      const mainEventId = param(request, "id");
      requireVisibleEvent(user, mainEventId);
      if (!canGiveFeedback(user, mainEventId)) throw new HttpError(403, "feedback_nicht_moeglich");
      const input = feedbackInput.parse(request.body);
      const timestamp = now();
      db.prepare(
        `INSERT INTO tournaments_feedback (id, main_event_id, user_id, rating, comment, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (main_event_id, user_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, updated_at = excluded.updated_at`
      ).run(randomUUID(), mainEventId, user.id, input.rating, input.comment || null, timestamp, timestamp);
      return { ok: true };
    })
  );

  ctx.router.delete(
    "/events/:id/feedback",
    writer((user, request) => {
      const mainEventId = param(request, "id");
      requireVisibleEvent(user, mainEventId);
      db.prepare("DELETE FROM tournaments_feedback WHERE main_event_id = ? AND user_id = ?").run(mainEventId, user.id);
      return { ok: true };
    })
  );

  /** Hinweiszeile in der Event-Karte. */
  ctx.router.get(
    "/events/:id/notice",
    reader((user, request) => {
      const mainEventId = param(request, "id");
      const event = requireVisibleEvent(user, mainEventId);
      const running = db
        .prepare("SELECT id, title FROM tournaments_tournaments WHERE main_event_id = ? AND status IN ('signup', 'running') ORDER BY created_at")
        .all(mainEventId) as Array<{ id: string; title: string }>;
      const openMatch = db
        .prepare(
          `SELECT t.id AS tournamentId, t.title FROM tournaments_matches m
           JOIN tournaments_tournaments t ON t.id = m.tournament_id
           JOIN tournaments_members me ON me.tournament_id = t.id AND me.user_id = ? AND me.entry_id IN (m.entry_a, m.entry_b)
           WHERE t.main_event_id = ? AND t.status = 'running' AND m.status IN ('ready', 'reported') LIMIT 1`
        )
        .get(user.id, mainEventId) as { tournamentId: string; title: string } | undefined;
      const hasFeedback = Boolean(db.prepare("SELECT 1 FROM tournaments_feedback WHERE main_event_id = ? AND user_id = ?").get(mainEventId, user.id));
      return {
        status: event.status,
        tournaments: running.length,
        firstTournamentId: running[0]?.id ?? null,
        openMatch: openMatch ?? null,
        feedbackOpen: canGiveFeedback(user, mainEventId) && !hasFeedback
      };
    })
  );

  // ---------- Kiosk ----------

  function kioskData(scope: ModuleKioskScope) {
    const ids = scope.mainEventIds.slice(0, 50);
    const where = [
      ids.length ? `main_event_id IN (${ids.map(() => "?").join(", ")})` : null,
      scope.includeUnassigned ? "main_event_id IS NULL" : null
    ].filter(Boolean);
    if (where.length === 0) return null;
    const since = new Date(Date.now() - settings().kioskRecentHours * 3_600_000).toISOString();
    const rows = db
      .prepare(
        `SELECT * FROM tournaments_tournaments WHERE (${where.join(" OR ")})
         AND (status = 'running' OR (status = 'finished' AND finished_at >= ?))
         ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at DESC LIMIT 6`
      )
      .all(...ids, since) as TournamentRow[];
    const tournaments = rows.map((tournament) => {
      const entries = entriesOf(tournament.id);
      const names = entryNames(entries, membersOf(tournament.id));
      const matches = matchesOf(tournament.id);
      const name = (entryId: string | null) => (entryId ? (names.get(entryId) ?? null) : null);
      const ko = matches.filter((match) => match.stage === "ko");
      const rounds = ko.reduce((max, match) => Math.max(max, match.round_no), 0);
      return {
        id: tournament.id,
        title: tournament.title,
        gameTitle: tournament.game_title,
        format: tournament.format,
        status: tournament.status,
        mainEventName: eventOf(tournament.main_event_id)?.name ?? null,
        winner: tournament.winner_entry_id ? name(tournament.winner_entry_id) : null,
        groups: groupTables(tournament, entries, matches).map((group) => ({
          groupNo: group.groupNo,
          rows: group.table.map((row) => ({
            name: name(row.entryId),
            played: row.played,
            points: row.points,
            diff: row.scored - row.conceded
          }))
        })),
        ko: Array.from({ length: rounds }, (_, index) =>
          ko
            .filter((match) => match.round_no === index + 1)
            .map((match) => ({
              a: name(match.entry_a),
              b: name(match.entry_b),
              scoreA: match.score_a,
              scoreB: match.score_b,
              winner: match.winner_entry_id ? (match.winner_entry_id === match.entry_a ? "a" : "b") : null,
              status: match.status
            }))
        ),
        upcoming: matches
          .filter((match) => match.status === "ready" || match.status === "reported")
          .slice(0, 6)
          .map((match) => ({ a: name(match.entry_a), b: name(match.entry_b) }))
      };
    });
    const roundWhere = [
      // Event der Runde selbst, nicht die Kopie beim Eintragen: eine später verschobene Runde zählt dort, wo sie jetzt ist.
      ids.length ? `g.main_event_id IN (${ids.map(() => "?").join(", ")})` : null,
      scope.includeUnassigned ? "g.main_event_id IS NULL" : null
    ].filter(Boolean);
    const recentRounds = db
      .prepare(
        `SELECT r.game_event_id AS id, g.game_title AS gameTitle FROM tournaments_round_results r JOIN game_events g ON g.id = r.game_event_id
         WHERE (${roundWhere.join(" OR ")}) AND r.recorded_at >= ? ${roundsNotDeleted} ORDER BY r.recorded_at DESC LIMIT 6`
      )
      .all(...ids, since) as Array<{ id: string; gameTitle: string }>;
    const roundWinnersList = recentRounds.map((round) => ({
      gameTitle: round.gameTitle,
      winners: roundWinners(round.id)
        .map((row) => row.name)
        .filter((name): name is string => Boolean(name))
    }));
    if (tournaments.length === 0 && roundWinnersList.length === 0) return null;
    return { tournaments, roundWinners: roundWinnersList };
  }

  ctx.kiosk?.provide(kioskData);

  // ---------- Konto gelöscht ----------

  ctx.on("user.deleted", ({ userId }) => {
    db.transaction(() => {
      // Vor dem Start: Anmeldung und Teamplatz frei machen. Laufende und beendete Turniere behalten
      // den Eintrag, zeigen aber keinen Namen mehr (siehe userName).
      db.prepare(
        `DELETE FROM tournaments_members WHERE user_id = ? AND tournament_id IN (SELECT id FROM tournaments_tournaments WHERE status = 'signup')`
      ).run(userId);
      db.prepare("DELETE FROM tournaments_signups WHERE user_id = ?").run(userId);
      db.prepare("DELETE FROM tournaments_round_winners WHERE user_id = ?").run(userId);
      // Anonymes Feedback bleibt als Bewertung, die Verbindung zum Konto nicht.
      db.prepare("UPDATE tournaments_feedback SET user_id = NULL WHERE user_id = ?").run(userId);
    })();
  });
}
