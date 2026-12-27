import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createTestModule, type TestModule } from "@matchdesk/module-sdk/testing";
import { register } from "../src/server";

const moduleDir = path.resolve(import.meta.dirname, "..");
let module: TestModule | undefined;

afterEach(async () => {
  await module?.stop();
  module = undefined;
});

const PLAYERS = ["anna", "ben", "cara", "dora", "emil", "fritz"];

async function setup(settings: Record<string, unknown> = {}) {
  const mod = await createTestModule({
    moduleDir,
    register,
    settings,
    users: [
      { username: "admin", role: "admin" },
      { username: "orga", role: "organizer" },
      ...PLAYERS.map((username) => ({ username, role: "user" as const, displayName: username[0]!.toUpperCase() + username.slice(1) }))
    ]
  });
  module = mod;
  mod.addEvent({ id: "lan", name: "Winter-LAN" });
  return mod;
}

const as = (mod: TestModule, user: string) => ({
  get: (url: string) => request(mod.app).get(`/api/m/tournaments${url}`).set("x-test-user", user),
  post: (url: string, body: unknown = {}) => request(mod.app).post(`/api/m/tournaments${url}`).set("x-test-user", user).send(body as object),
  patch: (url: string, body: unknown) => request(mod.app).patch(`/api/m/tournaments${url}`).set("x-test-user", user).send(body as object),
  put: (url: string, body: unknown) => request(mod.app).put(`/api/m/tournaments${url}`).set("x-test-user", user).send(body as object),
  delete: (url: string) => request(mod.app).delete(`/api/m/tournaments${url}`).set("x-test-user", user)
});

type Match = {
  id: string;
  stage: "group" | "ko";
  groupNo: number | null;
  roundNo: number;
  position: number;
  entryA: string | null;
  entryB: string | null;
  nameA: string | null;
  nameB: string | null;
  scoreA: number | null;
  scoreB: number | null;
  status: string;
  winnerEntryId: string | null;
  canReport: boolean;
  canConfirm: boolean;
};
type Tournament = {
  id: string;
  status: string;
  matches: Match[];
  entries: Array<{ id: string; name: string | null; members: Array<{ userId: string; name: string | null }> }>;
  signups: Array<{ userId: string; name: string | null; entryId: string | null }>;
  groups: Array<{ groupNo: number; table: Array<{ entryId: string; points: number; name: string | null }> }>;
  winner: { id: string; name: string | null } | null;
  myEntryId: string | null;
};

async function createAndFill(mod: TestModule, body: Record<string, unknown>, players: string[]) {
  const created = (await as(mod, "orga").post("/tournaments", { title: "Cup", mainEventId: "lan", ...body }).expect(201)).body as Tournament;
  for (const player of players) await as(mod, player).post(`/tournaments/${created.id}/signup`).expect(200);
  return created.id;
}

async function detail(mod: TestModule, id: string, user = "orga") {
  return (await as(mod, user).get(`/tournaments/${id}`).expect(200)).body as Tournament;
}

/** Spieler eines Eintrags (Einzel: der Spieler selbst). */
function playerOf(mod: TestModule, tournament: Tournament, entryId: string) {
  const member = tournament.entries.find((entry) => entry.id === entryId)!.members[0]!;
  return PLAYERS.find((name) => mod.userId(name) === member.userId)!;
}

/** Spielt ein Match über Meldung + Bestätigung: Seite A gewinnt. */
async function playMatch(mod: TestModule, tournamentId: string, match: Match, scoreA = 2, scoreB = 1) {
  const tournament = await detail(mod, tournamentId);
  const a = playerOf(mod, tournament, match.entryA!);
  const b = playerOf(mod, tournament, match.entryB!);
  await as(mod, a).post(`/matches/${match.id}/report`, { scoreA, scoreB }).expect(200);
  await as(mod, b).post(`/matches/${match.id}/confirm`).expect(200);
}

describe("Turniere", () => {
  it("legt nur mit Verwaltungsrecht an und prüft das Event", async () => {
    const mod = await setup();
    await as(mod, "anna").post("/tournaments", { title: "Cup", format: "ko" }).expect(403);
    await as(mod, "orga").post("/tournaments", { title: "", format: "ko" }).expect(400);
    await as(mod, "orga").post("/tournaments", { title: "Cup", format: "ko", mainEventId: "gibtsnicht" }).expect(404);
    mod.addEvent({ id: "alt", name: "Alt", status: "ended" });
    await as(mod, "orga").post("/tournaments", { title: "Cup", format: "ko", mainEventId: "alt" }).expect(409);
    // Mit Event-Vergabe darf auch ein normaler Benutzer im Event anlegen, aber nicht global.
    mod.grant("anna", "tournaments.manage", "lan");
    await as(mod, "anna").post("/tournaments", { title: "Cup", format: "ko", mainEventId: "lan" }).expect(201);
    await as(mod, "anna").post("/tournaments", { title: "Cup", format: "ko" }).expect(403);
    expect(mod.audits.some((entry) => entry.action === "tournaments.created")).toBe(true);
  });

  it("spielt ein K.-o.-Turnier mit Freilosen, Meldung und Bestätigung bis zum Sieger", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "ko" }, PLAYERS.slice(0, 5));
    await as(mod, "anna").post(`/tournaments/${id}/start`).expect(403);
    const started = (await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200)).body as Tournament;
    expect(started.status).toBe("running");
    expect(started.entries).toHaveLength(5);
    const first = started.matches.filter((match) => match.roundNo === 1);
    expect(first.filter((match) => match.status === "bye")).toHaveLength(3);
    const open = first.find((match) => match.status === "ready")!;
    expect(mod.pushes.some((push) => push.payload.title === "Cup startet")).toBe(true);

    // Unbeteiligte dürfen nicht melden; Unentschieden gibt es im K.-o. nicht.
    const view = await detail(mod, id);
    const outsider = PLAYERS.slice(0, 5).find((name) => ![playerOf(mod, view, open.entryA!), playerOf(mod, view, open.entryB!)].includes(name))!;
    await as(mod, outsider).post(`/matches/${open.id}/report`, { scoreA: 1, scoreB: 0 }).expect(403);
    const a = playerOf(mod, view, open.entryA!);
    const b = playerOf(mod, view, open.entryB!);
    await as(mod, a).post(`/matches/${open.id}/report`, { scoreA: 1, scoreB: 1 }).expect(400);

    // Meldung, eigene Bestätigung geht nicht, Gegner bestätigt.
    const reported = (await as(mod, a).post(`/matches/${open.id}/report`, { scoreA: 3, scoreB: 1 }).expect(200)).body as Tournament;
    expect(reported.matches.find((match) => match.id === open.id)).toEqual(expect.objectContaining({ status: "reported", canConfirm: false }));
    expect(mod.pushes.at(-1)).toEqual(expect.objectContaining({ userIds: [mod.userId(b)], payload: expect.objectContaining({ title: "Ergebnis bestätigen" }) }));
    await as(mod, a).post(`/matches/${open.id}/confirm`).expect(409);
    const forB = await detail(mod, id, b);
    expect(forB.matches.find((match) => match.id === open.id)!.canConfirm).toBe(true);
    await as(mod, b).post(`/matches/${open.id}/confirm`).expect(200);

    // Sieger zieht weiter; alle restlichen Matches spielen.
    for (let guard = 0; guard < 10; guard += 1) {
      const current = await detail(mod, id);
      if (current.status === "finished") break;
      const next = current.matches.find((match) => match.status === "ready")!;
      await playMatch(mod, id, next);
    }
    const done = await detail(mod, id);
    expect(done.status).toBe("finished");
    expect(done.winner?.name).toBeTruthy();
    const final = done.matches.find((match) => match.roundNo === 3)!;
    expect(done.winner?.id).toBe(final.entryA);
    expect(mod.audits.some((entry) => entry.action === "tournaments.finished")).toBe(true);
  });

  it("markiert widersprüchliche Meldungen als strittig, die Orga entscheidet und korrigiert", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "ko" }, PLAYERS.slice(0, 4));
    const started = (await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200)).body as Tournament;
    const [m1, m2] = started.matches.filter((match) => match.roundNo === 1);
    const a = playerOf(mod, started, m1!.entryA!);
    const b = playerOf(mod, started, m1!.entryB!);
    await as(mod, a).post(`/matches/${m1!.id}/report`, { scoreA: 2, scoreB: 0 }).expect(200);
    const disputed = (await as(mod, b).post(`/matches/${m1!.id}/report`, { scoreA: 0, scoreB: 2 }).expect(200)).body as Tournament;
    expect(disputed.matches.find((match) => match.id === m1!.id)!.status).toBe("disputed");
    expect((await detail(mod, id, a)).matches.find((match) => match.id === m1!.id)!.canReport).toBe(false);
    await as(mod, a).post(`/matches/${m1!.id}/report`, { scoreA: 2, scoreB: 0 }).expect(409);
    await as(mod, a).put(`/matches/${m1!.id}/result`, { scoreA: 2, scoreB: 0 }).expect(403);
    await as(mod, "orga").put(`/matches/${m1!.id}/result`, { scoreA: 0, scoreB: 2 }).expect(200);

    // Gleiche Meldung beider Seiten bestätigt automatisch.
    const c = playerOf(mod, started, m2!.entryA!);
    const d = playerOf(mod, started, m2!.entryB!);
    await as(mod, c).post(`/matches/${m2!.id}/report`, { scoreA: 1, scoreB: 0 }).expect(200);
    const both = (await as(mod, d).post(`/matches/${m2!.id}/report`, { scoreA: 1, scoreB: 0 }).expect(200)).body as Tournament;
    const final = both.matches.find((match) => match.roundNo === 2)!;
    expect(final.status).toBe("ready");
    expect([final.entryA, final.entryB]).toEqual([m1!.entryB, m2!.entryA]);

    // Korrektur vor dem Finale tauscht den Finalisten aus.
    await as(mod, "orga").put(`/matches/${m1!.id}/result`, { scoreA: 3, scoreB: 0 }).expect(200);
    const corrected = await detail(mod, id);
    expect(corrected.matches.find((match) => match.roundNo === 2)!.entryA).toBe(m1!.entryA);
    expect(mod.audits.some((entry) => entry.action === "tournaments.result_corrected")).toBe(true);

    // Nach dem Finale nicht mehr.
    await as(mod, "orga").put(`/matches/${final.id}/result`, { scoreA: 1, scoreB: 0 }).expect(200);
    await as(mod, "orga").put(`/matches/${m1!.id}/result`, { scoreA: 0, scoreB: 3 }).expect(409);
    const finished = await detail(mod, id);
    expect(finished.status).toBe("finished");
    expect(finished.winner?.id).toBe(m1!.entryA);
    // Finale korrigieren ändert den Sieger.
    await as(mod, "orga").put(`/matches/${final.id}/result`, { scoreA: 0, scoreB: 1 }).expect(200);
    expect((await detail(mod, id)).winner?.id).toBe(m2!.entryA);
  });

  it("spielt Gruppen mit K.-o.-Phase und kreuzt die Gruppen", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "groups_ko", groupCount: 2, advancePerGroup: 2 }, PLAYERS);
    const started = (await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200)).body as Tournament;
    expect(started.groups).toHaveLength(2);
    const groupMatches = started.matches.filter((match) => match.stage === "group");
    expect(groupMatches).toHaveLength(6);
    expect(groupMatches.every((match) => match.status === "ready")).toBe(true);
    // Unentschieden in der Gruppe ist erlaubt.
    await playMatch(mod, id, groupMatches[0]!, 1, 1);
    for (const match of groupMatches.slice(1)) await playMatch(mod, id, match, 2, 0);
    const ko = (await detail(mod, id)).matches.filter((match) => match.stage === "ko");
    expect(ko).toHaveLength(3);
    const groupOf = new Map((await detail(mod, id)).groups.flatMap((group) => group.table.map((row) => [row.entryId, group.groupNo])));
    for (const match of ko.filter((entry) => entry.roundNo === 1)) {
      expect(groupOf.get(match.entryA!)).not.toBe(groupOf.get(match.entryB!));
    }
    // Gruppenergebnis ist nach Beginn der K.-o.-Phase fest.
    await as(mod, "orga").put(`/matches/${groupMatches[0]!.id}/result`, { scoreA: 3, scoreB: 0 }).expect(409);
    await playMatch(mod, id, ko[0]!);
    await playMatch(mod, id, ko[1]!);
    const final = (await detail(mod, id)).matches.find((match) => match.stage === "ko" && match.roundNo === 2)!;
    await playMatch(mod, id, final);
    expect((await detail(mod, id)).status).toBe("finished");
  });

  it("lost Teams aus, erlaubt Umsetzen und spielt Jeder gegen jeden", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "groups", teamSize: 2 }, PLAYERS);
    await as(mod, "anna").post(`/tournaments/${id}/teams/draw`).expect(403);
    const drawn = (await as(mod, "orga").post(`/tournaments/${id}/teams/draw`).expect(200)).body as Tournament;
    expect(drawn.entries).toHaveLength(3);
    expect(drawn.entries.every((entry) => entry.members.length === 2)).toBe(true);
    const [team1, team2] = drawn.entries;
    await as(mod, "orga").patch(`/tournaments/${id}/teams/${team1!.id}`, { name: "Die Roten" }).expect(200);
    // Umsetzen: Team voll -> erst rausnehmen.
    const mover = team2!.members[0]!.userId;
    await as(mod, "orga").put(`/tournaments/${id}/members/${mover}`, { entryId: team1!.id }).expect(409);
    await as(mod, "orga").put(`/tournaments/${id}/members/${mover}`, { entryId: null }).expect(200);
    await as(mod, "orga").post(`/tournaments/${id}/start`).expect(409); // Spieler ohne Team
    await as(mod, "orga").put(`/tournaments/${id}/members/${mover}`, { entryId: team2!.id }).expect(200);
    const started = (await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200)).body as Tournament;
    expect(started.matches).toHaveLength(3);
    expect(started.entries.find((entry) => entry.id === team1!.id)!.name).toBe("Die Roten");

    // Jedes Teammitglied darf für das Team melden, das andere Team bestätigt.
    const match = started.matches[0]!;
    const memberA = started.entries.find((entry) => entry.id === match.entryA)!.members[1]!.userId;
    const memberB = started.entries.find((entry) => entry.id === match.entryB)!.members[1]!.userId;
    const nameOf = (userId: string) => PLAYERS.find((name) => mod.userId(name) === userId)!;
    await as(mod, nameOf(memberA)).post(`/matches/${match.id}/report`, { scoreA: 16, scoreB: 10 }).expect(200);
    await as(mod, nameOf(memberB)).post(`/matches/${match.id}/confirm`).expect(200);
    for (const other of started.matches.slice(1)) await as(mod, "orga").put(`/matches/${other.id}/result`, { scoreA: 1, scoreB: 0 }).expect(200);
    const done = await detail(mod, id);
    expect(done.status).toBe("finished");
    expect(done.winner?.id).toBe(done.groups[0]!.table[0]!.entryId);
  });

  it("verbirgt Turniere privater Events und respektiert den Ergebnis-Modus", async () => {
    const mod = await setup({ resultMode: "direct" });
    mod.addEvent({ id: "geheim", name: "Geheim", visibility: "private" });
    const hidden = (await as(mod, "admin").post("/tournaments", { title: "Geheim-Cup", format: "ko", mainEventId: "geheim" }).expect(201)).body;
    await as(mod, "anna").get(`/tournaments/${hidden.id}`).expect(404);
    await as(mod, "anna").post(`/tournaments/${hidden.id}/signup`).expect(404);
    expect((await as(mod, "anna").get("/tournaments").expect(200)).body.tournaments).toEqual([]);
    mod.invite("anna", "geheim");
    expect((await as(mod, "anna").get("/tournaments").expect(200)).body.tournaments).toHaveLength(1);

    // direct: Meldung gilt sofort.
    const id = await createAndFill(mod, { format: "ko" }, ["anna", "ben"]);
    const started = (await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200)).body as Tournament;
    const match = started.matches[0]!;
    const reporter = playerOf(mod, started, match.entryA!);
    await as(mod, reporter).post(`/matches/${match.id}/report`, { scoreA: 1, scoreB: 0 }).expect(200);
    expect((await detail(mod, id)).status).toBe("finished");
    mod.setSettings({ resultMode: "organizer" });
    const id2 = await createAndFill(mod, { format: "ko" }, ["cara", "dora"]);
    const started2 = (await as(mod, "orga").post(`/tournaments/${id2}/start`).expect(200)).body as Tournament;
    await as(mod, playerOf(mod, started2, started2.matches[0]!.entryA!)).post(`/matches/${started2.matches[0]!.id}/report`, { scoreA: 1, scoreB: 0 }).expect(403);
  });

  it("schließt die Anmeldung beim Start, begrenzt Plätze und lässt die Orga Leute anmelden", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "ko", maxEntries: 2 }, ["anna", "ben"]);
    await as(mod, "cara").post(`/tournaments/${id}/signup`).expect(409);
    await as(mod, "ben").delete(`/tournaments/${id}/signup`).expect(200);
    await as(mod, "anna").post(`/tournaments/${id}/signups`, { username: "cara" }).expect(403);
    await as(mod, "orga").post(`/tournaments/${id}/signups`, { username: "niemand" }).expect(404);
    await as(mod, "orga").post(`/tournaments/${id}/signups`, { username: "cara" }).expect(200);
    await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200);
    await as(mod, "dora").post(`/tournaments/${id}/signup`).expect(409);
    await as(mod, "orga").patch(`/tournaments/${id}`, { format: "groups" }).expect(409);
    await as(mod, "orga").patch(`/tournaments/${id}`, { title: "Finale" }).expect(200);
    await as(mod, "anna").delete(`/tournaments/${id}`).expect(403);
    await as(mod, "orga").delete(`/tournaments/${id}`).expect(200);
    await as(mod, "orga").get(`/tournaments/${id}`).expect(404);
  });
});

describe("Sieger je Runde, Rückblick und Feedback", () => {
  function addRound(mod: TestModule, id: string, gameTitle: string, players: string[], mainEventId = "lan") {
    mod.db.prepare("INSERT INTO game_events (id, game_title, main_event_id, status, starts_at) VALUES (?, ?, ?, 'archived', ?)").run(
      id,
      gameTitle,
      mainEventId,
      new Date().toISOString()
    );
    for (const player of players) {
      mod.db.prepare("INSERT INTO participations (id, event_id, user_id, status) VALUES (?, ?, ?, 'joined')").run(`${id}-${player}`, id, mod.userId(player));
    }
  }

  it("trägt Sieger nur aus den Mitspielern ein und zählt sie im Rückblick", async () => {
    const mod = await setup();
    addRound(mod, "r1", "Quake", ["anna", "ben", "cara"]);
    addRound(mod, "r2", "Quake", ["anna", "ben"]);
    addRound(mod, "r3", "Worms", ["cara", "dora"]);
    await as(mod, "anna").put("/rounds/r1/result", { winnerUserIds: [mod.userId("anna")] }).expect(403);
    await as(mod, "orga").put("/rounds/r1/result", { winnerUserIds: [mod.userId("dora")] }).expect(400);
    await as(mod, "orga").put("/rounds/r1/result", { winnerUserIds: [mod.userId("anna")], note: "Knapp" }).expect(200);
    await as(mod, "orga").put("/rounds/r2/result", { winnerUserIds: [mod.userId("anna")] }).expect(200);
    await as(mod, "orga").put("/rounds/r3/result", { winnerUserIds: [mod.userId("cara"), mod.userId("dora")] }).expect(200);

    const rounds = (await as(mod, "anna").get("/events/lan/rounds").expect(200)).body.rounds;
    expect(rounds).toHaveLength(3);
    expect(rounds.find((round: { id: string }) => round.id === "r1")).toEqual(
      expect.objectContaining({ note: "Knapp", canRecord: false, winners: [{ userId: mod.userId("anna"), name: "Anna" }] })
    );

    const review = (await as(mod, "anna").get("/events/lan/review").expect(200)).body;
    expect(review.stats).toEqual(
      expect.objectContaining({ rounds: 3, players: 4, games: [{ gameTitle: "Quake", rounds: 2 }, { gameTitle: "Worms", rounds: 1 }] })
    );
    expect(review.leaderboard[0]).toEqual({ name: "Anna", wins: 2 });
    await as(mod, "orga").delete("/rounds/r1/result").expect(200);
    expect((await as(mod, "anna").get("/events/lan/review").expect(200)).body.leaderboard[0]).toEqual({ name: "Anna", wins: 1 });
  });

  it("nimmt Feedback nur nach Eventende von Teilnehmern an und zeigt es anonym", async () => {
    const mod = await setup();
    mod.join("anna", "lan");
    mod.join("ben", "lan");
    mod.join("cara", "lan", "interested");
    await as(mod, "anna").put("/events/lan/feedback", { rating: 5 }).expect(403);
    mod.db.prepare("UPDATE main_events SET status = 'ended' WHERE id = 'lan'").run();
    await as(mod, "anna").put("/events/lan/feedback", { rating: 6 }).expect(400);
    await as(mod, "anna").put("/events/lan/feedback", { rating: 5, comment: "Super Orga" }).expect(200);
    await as(mod, "anna").put("/events/lan/feedback", { rating: 4, comment: "Super Orga!" }).expect(200);
    await as(mod, "ben").put("/events/lan/feedback", { rating: 2, comment: "Zu kalt" }).expect(200);
    await as(mod, "cara").put("/events/lan/feedback", { rating: 1 }).expect(403);
    await as(mod, "dora").put("/events/lan/feedback", { rating: 1 }).expect(403);

    const forAnna = (await as(mod, "anna").get("/events/lan/review").expect(200)).body.feedback;
    expect(forAnna).toEqual(
      expect.objectContaining({ count: 2, average: 3, distribution: [0, 1, 0, 1, 0], comments: null, mine: { rating: 4, comment: "Super Orga!" } })
    );
    const forOrga = (await as(mod, "orga").get("/events/lan/review").expect(200)).body.feedback;
    expect(forOrga.comments.map((entry: { comment: string }) => entry.comment).sort()).toEqual(["Super Orga!", "Zu kalt"]);
    expect(JSON.stringify(forOrga)).not.toMatch(/anna|ben|u-/i);

    const notice = (await as(mod, "ben").get("/events/lan/notice").expect(200)).body;
    expect(notice.feedbackOpen).toBe(false);
    await as(mod, "ben").delete("/events/lan/feedback").expect(200);
    expect((await as(mod, "ben").get("/events/lan/notice").expect(200)).body.feedbackOpen).toBe(true);
  });

  it("liefert dem Kiosk nur Turniere der übergebenen Events", async () => {
    const mod = await setup();
    mod.addEvent({ id: "andere", name: "Andere LAN" });
    expect(await mod.kiosk({ mainEventIds: ["lan"] })).toBeNull();
    const id = await createAndFill(mod, { format: "ko", title: "Quake-Cup" }, PLAYERS.slice(0, 4));
    await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200);
    const other = (await as(mod, "orga").post("/tournaments", { title: "Fremd", format: "ko", mainEventId: "andere" }).expect(201)).body.id;
    for (const player of ["emil", "fritz"]) await as(mod, player).post(`/tournaments/${other}/signup`).expect(200);
    await as(mod, "orga").post(`/tournaments/${other}/start`).expect(200);
    addRound(mod, "r1", "Worms", ["anna", "ben"]);
    await as(mod, "orga").put("/rounds/r1/result", { winnerUserIds: [mod.userId("ben")] }).expect(200);

    const data = (await mod.kiosk({ mainEventIds: ["lan"], includeUnassigned: false })) as {
      tournaments: Array<{ title: string; ko: Array<Array<{ a: string | null }>> }>;
      roundWinners: Array<{ gameTitle: string; winners: string[] }>;
    };
    expect(data.tournaments.map((entry) => entry.title)).toEqual(["Quake-Cup"]);
    expect(data.tournaments[0]!.ko).toHaveLength(2);
    expect(data.tournaments[0]!.ko[0]!.every((match) => match.a)).toBe(true);
    expect(data.roundWinners).toEqual([{ gameTitle: "Worms", winners: ["Ben"] }]);
    // Keine Konto-IDs im öffentlichen Kiosk.
    expect(JSON.stringify(data)).not.toContain("u-");
    expect(await mod.kiosk({ mainEventIds: [], includeUnassigned: false })).toBeNull();
  });

  it("zeigt gelöschte Konten ohne Namen", async () => {
    const mod = await setup();
    const id = await createAndFill(mod, { format: "ko" }, ["anna", "ben"]);
    await as(mod, "orga").post(`/tournaments/${id}/start`).expect(200);
    mod.db.prepare("UPDATE users SET deleted_at = ? WHERE username = 'anna'").run(new Date().toISOString());
    const view = await detail(mod, id);
    expect(view.entries.map((entry) => entry.name).sort()).toEqual(["Ben", null].sort());
  });
});
