import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ModuleClientHost, ModuleEventNoticeProps, ModuleKioskProps, ModulePageProps } from "@matchdesk/module-sdk";

type Format = "ko" | "groups" | "groups_ko";
type MatchStatus = "waiting" | "ready" | "reported" | "disputed" | "done" | "bye";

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
  winnerEntryId: string | null;
  status: MatchStatus;
  reportedByEntry: string | null;
  report: { a: number; b: number } | null;
  counter: { a: number; b: number } | null;
  canReport: boolean;
  canConfirm: boolean;
  canDecide: boolean;
};

type Summary = {
  id: string;
  mainEventId: string | null;
  mainEventName: string | null;
  mainEventStatus: string | null;
  title: string;
  gameTitle: string | null;
  description: string | null;
  format: Format;
  teamSize: number;
  groupCount: number;
  advancePerGroup: number;
  maxEntries: number;
  status: "signup" | "running" | "finished";
  winner: { id: string; name: string | null } | null;
  canManage: boolean;
  canPlay: boolean;
  resultMode: "confirm" | "direct" | "organizer";
  signedUp: boolean;
  signupCount: number;
  entryCount: number;
  myEntryId: string | null;
};

type Detail = Summary & {
  signups: Array<{ userId: string; name: string | null; entryId: string | null }>;
  entries: Array<{ id: string; name: string | null; teamName: string | null; seed: number; groupNo: number | null; members: Array<{ userId: string; name: string | null }> }>;
  koRounds: number;
  groups: Array<{
    groupNo: number;
    table: Array<{ entryId: string; name: string | null; played: number; wins: number; draws: number; losses: number; scored: number; conceded: number; points: number }>;
  }>;
  matches: Match[];
};

type EventChoice = { id: string; name: string; status: string; manageable: boolean };
type EventsResponse = { canManageGlobal: boolean; currentEventId: string | null; events: EventChoice[] };

type Round = {
  id: string;
  gameTitle: string;
  status: string;
  startsAt: string | null;
  participants: Array<{ userId: string; name: string | null }>;
  winners: Array<{ userId: string; name: string | null }>;
  note: string | null;
  canRecord: boolean;
};

type Review = {
  event: { id: string; name: string; status: string; startedAt: string | null; endedAt: string | null };
  stats: { participants: number; rounds: number; players: number; games: Array<{ gameTitle: string; rounds: number }> };
  leaderboard: Array<{ name: string | null; wins: number }>;
  tournaments: Array<{ id: string; title: string; gameTitle: string | null; status: string; entryCount: number; winner: string | null }>;
  feedback: {
    count: number;
    average: number | null;
    distribution: number[];
    comments: Array<{ rating: number; comment: string }> | null;
    mine: { rating: number; comment: string | null } | null;
    canGive: boolean;
  };
  canManage: boolean;
};

type Notice = {
  status: string;
  tournaments: number;
  firstTournamentId: string | null;
  openMatch: { tournamentId: string; title: string } | null;
  feedbackOpen: boolean;
};

type KioskData = {
  tournaments: Array<{
    id: string;
    title: string;
    gameTitle: string | null;
    format: Format;
    status: string;
    mainEventName: string | null;
    winner: string | null;
    groups: Array<{ groupNo: number; rows: Array<{ name: string | null; played: number; points: number; diff: number }> }>;
    ko: Array<Array<{ a: string | null; b: string | null; scoreA: number | null; scoreB: number | null; winner: "a" | "b" | null; status: string }>>;
    upcoming: Array<{ a: string | null; b: string | null }>;
  }>;
  roundWinners: Array<{ gameTitle: string; winners: string[] }>;
};

const BASE = "#mitmachen/tournaments";
const STYLE = `
.tn-tabs { margin-bottom: 12px; }
.tn-tabs a { text-decoration: none; }
.tn-grid { display: flex; gap: 12px; overflow-x: auto; padding-bottom: 8px; }
.tn-col { display: flex; flex-direction: column; min-width: 190px; }
.tn-col-body { flex: 1; display: flex; flex-direction: column; justify-content: space-around; gap: 10px; }
.tn-col h4 { margin: 0 0 8px; font-size: 0.85rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.tn-match { border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--paper); padding: 6px 8px; }
.tn-match--mine { border-color: var(--teal); box-shadow: 0 0 0 1px var(--teal); }
.tn-match--disputed { border-color: var(--rose); }
.tn-side { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }
.tn-side--win { font-weight: 700; }
.tn-side--empty { color: var(--muted); font-style: italic; }
.tn-score { font-variant-numeric: tabular-nums; min-width: 2ch; text-align: right; }
.tn-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.tn-table th, .tn-table td { padding: 4px 6px; text-align: right; border-bottom: 1px solid var(--line); }
.tn-table th:nth-child(2), .tn-table td:nth-child(2) { text-align: left; width: 100%; }
.tn-table th:first-child, .tn-table td:first-child { width: 2.5em; }
.tn-groups { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.tn-score-input { width: 4.5em; }
.tn-stats { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); margin: 8px 0 16px; }
.tn-stat { border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 10px 12px; background: var(--paper); }
.tn-stat strong { display: block; font-size: 1.6rem; }
.tn-bar { display: grid; grid-template-columns: minmax(6em, 12em) 1fr; align-items: center; gap: 8px; margin: 4px 0; }
.tn-bar span:last-child { height: 8px; border-radius: 4px; background: var(--surface-strong); overflow: hidden; }
.tn-bar i { display: block; height: 100%; background: var(--teal); }
.tn-stars { display: flex; flex-wrap: nowrap; gap: 4px; }
.tn-stars button { flex: 0 0 auto; width: 48px; min-width: 0; min-height: 44px; font-size: 1.4rem; padding: 0; }
.tn-stars button[aria-pressed="true"] { color: var(--amber); }
.tn-kiosk { display: grid; gap: clamp(16px, 2vw, 28px); }
.tn-kiosk-card { background: var(--paper); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); padding: clamp(14px, 2.4vw, 24px); }
.tn-kiosk-card h2 { margin: 0 0 4px; font-size: clamp(1.3rem, 2.2vw, 2rem); }
.tn-kiosk .tn-col { min-width: clamp(160px, 14vw, 240px); }
.tn-kiosk .tn-match { font-size: clamp(0.95rem, 1.3vw, 1.2rem); }
.tn-kiosk .tn-table { font-size: clamp(0.95rem, 1.3vw, 1.2rem); }
`;

export default function createModule(host: ModuleClientHost) {
  const { t, api } = host;
  const formatDate = (value: string) =>
    new Date(value).toLocaleString(host.locale, { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const nameOr = (name: string | null) => name ?? t("entry.deleted");

  /** Fehlercodes des Servers in Text übersetzen (unbekannte bleiben als Code stehen). */
  function errorText(caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    const code = /^[a-z_]+$/.test(message) ? message : ((caught as { code?: string })?.code ?? message);
    const key = `error.${code}`;
    const translated = t(key);
    return translated === key ? message : translated;
  }

  function Style() {
    return <style>{STYLE}</style>;
  }

  function useLoad<T>(path: string | null) {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    const latest = useRef(0);
    const load = useCallback(() => {
      if (!path) return;
      // Nur die jüngste Anfrage zählt (Filterwechsel, Echtzeit-Neuladen).
      const ticket = ++latest.current;
      api<T>(path)
        .then((next) => {
          if (ticket !== latest.current) return;
          setData(next);
          setError(null);
        })
        .catch((caught: unknown) => ticket === latest.current && setError(errorText(caught)));
    }, [path]);
    useEffect(() => {
      setData(null);
      load();
      return host.onRealtime("tournaments_changed", load);
    }, [load]);
    return { data, setData, error, setError, reload: load };
  }

  // ---------- Bausteine ----------

  function StatusBadge({ status }: { status: Summary["status"] }) {
    const kind = status === "running" ? "badge--ok" : status === "signup" ? "badge--warn" : "";
    return <span className={`badge ${kind}`}>{t(`status.${status}`)}</span>;
  }

  function MatchBox({ match, mine, onPick }: { match: Match; mine: string | null; onPick?: (match: Match) => void }) {
    const involved = Boolean(mine && (match.entryA === mine || match.entryB === mine));
    const side = (entryId: string | null, name: string | null, scoreValue: number | null) => {
      const win = match.winnerEntryId !== null && match.winnerEntryId === entryId;
      const empty = !entryId;
      return (
        <div className={`tn-side${win ? " tn-side--win" : ""}${empty ? " tn-side--empty" : ""}`}>
          <span>{empty ? (match.status === "bye" ? t("match.bye") : t("match.tbd")) : nameOr(name)}</span>
          <span className="tn-score">{scoreValue ?? ""}</span>
        </div>
      );
    };
    const clickable = Boolean(onPick && (match.canReport || match.canConfirm || match.canDecide));
    return (
      <div className={`tn-match${involved ? " tn-match--mine" : ""}${match.status === "disputed" ? " tn-match--disputed" : ""}`}>
        {side(match.entryA, match.nameA, match.scoreA)}
        {side(match.entryB, match.nameB, match.scoreB)}
        {match.status === "reported" ? <p className="muted">{t("match.reported", { a: match.report!.a, b: match.report!.b })}</p> : null}
        {match.status === "disputed" ? <p className="error">{t("match.disputed")}</p> : null}
        {clickable ? (
          <button type="button" className="secondary" onClick={() => onPick!(match)}>
            {match.canConfirm ? t("match.confirm") : match.canReport ? t("match.report") : t("match.decide")}
          </button>
        ) : null}
      </div>
    );
  }

  function ResultForm({
    tournament,
    match,
    onDone,
    onError
  }: {
    tournament: Detail;
    match: Match;
    onDone: (next: Detail) => void;
    onError: (message: string) => void;
  }) {
    const [a, setA] = useState(String(match.report?.a ?? match.scoreA ?? ""));
    const [b, setB] = useState(String(match.report?.b ?? match.scoreB ?? ""));
    const [busy, setBusy] = useState(false);

    async function run(action: () => Promise<Detail>) {
      setBusy(true);
      try {
        onDone(await action());
      } catch (caught) {
        onError(errorText(caught));
      } finally {
        setBusy(false);
      }
    }

    function submit(event: FormEvent, asOrga: boolean) {
      event.preventDefault();
      const body = JSON.stringify({ scoreA: Number(a), scoreB: Number(b) });
      void run(() =>
        asOrga
          ? api<Detail>(`/matches/${match.id}/result`, { method: "PUT", body })
          : api<Detail>(`/matches/${match.id}/report`, { method: "POST", body })
      );
    }

    const valid = /^\d{1,3}$/.test(a) && /^\d{1,3}$/.test(b) && (match.stage === "group" || a !== b);
    return (
      <form className="admin-form inline-form" onSubmit={(event) => submit(event, !match.canReport && match.canDecide)}>
        <p className="item-title">
          {nameOr(match.nameA)} – {nameOr(match.nameB)}
        </p>
        {match.canConfirm && match.report ? (
          <div className="action-row">
            <span>{t("match.confirmText", { a: match.report.a, b: match.report.b })}</span>
            <button type="button" disabled={busy} onClick={() => void run(() => api<Detail>(`/matches/${match.id}/confirm`, { method: "POST" }))}>
              {t("match.confirm")}
            </button>
          </div>
        ) : null}
        <div className="action-row">
          <label>
            {nameOr(match.nameA)}
            <input className="tn-score-input" inputMode="numeric" value={a} onChange={(event) => setA(event.target.value.trim())} />
          </label>
          <label>
            {nameOr(match.nameB)}
            <input className="tn-score-input" inputMode="numeric" value={b} onChange={(event) => setB(event.target.value.trim())} />
          </label>
        </div>
        {match.stage === "ko" && a !== "" && a === b ? <p className="muted">{t("match.noDraw")}</p> : null}
        <div className="action-row">
          {match.canReport ? (
            <button type="submit" disabled={busy || !valid}>
              {match.canConfirm ? t("match.counter") : t("match.send")}
            </button>
          ) : null}
          {match.canDecide ? (
            <button type="button" className={match.canReport ? "secondary" : ""} disabled={busy || !valid} onClick={(event) => submit(event, true)}>
              {t("match.decideSave")}
            </button>
          ) : null}
        </div>
        {match.canReport && tournament.resultMode === "confirm" && !match.canConfirm ? <p className="muted">{t("match.confirmHint")}</p> : null}
      </form>
    );
  }

  function Bracket({ tournament, onPick, kiosk }: { tournament: Detail; onPick?: (match: Match) => void; kiosk?: boolean }) {
    const ko = tournament.matches.filter((match) => match.stage === "ko");
    if (ko.length === 0) return null;
    const rounds = tournament.koRounds;
    const roundName = (round: number) =>
      round === rounds ? t("round.final") : round === rounds - 1 ? t("round.semi") : round === rounds - 2 ? t("round.quarter") : t("round.n", { n: round });
    return (
      <div className="tn-grid" aria-label={t("bracket.aria")}>
        {Array.from({ length: rounds }, (_, index) => index + 1).map((round) => (
          <div key={round} className="tn-col">
            <h4>{roundName(round)}</h4>
            <div className="tn-col-body">
              {ko
                .filter((match) => match.roundNo === round)
                .map((match) => (
                  <MatchBox key={match.id} match={match} mine={kiosk ? null : tournament.myEntryId} onPick={onPick} />
                ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  function GroupTables({ tournament }: { tournament: Detail }) {
    if (tournament.groups.length === 0) return null;
    const single = tournament.groups.length === 1;
    return (
      <div className="tn-groups">
        {tournament.groups.map((group) => (
          <div key={group.groupNo}>
            {single ? null : <h4>{t("group.name", { n: String.fromCharCode(64 + group.groupNo) })}</h4>}
            <table className="tn-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{t("table.name")}</th>
                  <th title={t("table.playedLong")}>{t("table.played")}</th>
                  <th title={t("table.diffLong")}>{t("table.diff")}</th>
                  <th title={t("table.pointsLong")}>{t("table.points")}</th>
                </tr>
              </thead>
              <tbody>
                {group.table.map((row, index) => (
                  <tr key={row.entryId}>
                    <td>{index + 1}</td>
                    <td>{nameOr(row.name)}</td>
                    <td>{row.played}</td>
                    <td>{row.scored - row.conceded}</td>
                    <td>{row.points}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    );
  }

  // ---------- Anlegen ----------

  function CreateTournament({ events, onCreated, onError }: { events: EventsResponse; onCreated: (id: string) => void; onError: (message: string) => void }) {
    const manageable = events.events.filter((event) => event.manageable && event.status !== "ended");
    const preferred = manageable.find((event) => event.id === events.currentEventId)?.id ?? manageable[0]?.id ?? "";
    const [form, setForm] = useState({
      title: "",
      gameTitle: "",
      description: "",
      mainEventId: preferred,
      format: "ko" as Format,
      teamSize: "1",
      groupCount: "2",
      advancePerGroup: "2",
      maxEntries: "32"
    });
    const [busy, setBusy] = useState(false);
    if (!events.canManageGlobal && manageable.length === 0) return null;

    async function submit(event: FormEvent) {
      event.preventDefault();
      setBusy(true);
      try {
        const created = await api<Detail>("/tournaments", {
          method: "POST",
          body: JSON.stringify({
            title: form.title,
            gameTitle: form.gameTitle || null,
            description: form.description || null,
            mainEventId: form.mainEventId || null,
            format: form.format,
            teamSize: Number(form.teamSize),
            groupCount: Number(form.groupCount),
            advancePerGroup: Number(form.advancePerGroup),
            maxEntries: Number(form.maxEntries)
          })
        });
        onCreated(created.id);
      } catch (caught) {
        onError(errorText(caught));
      } finally {
        setBusy(false);
      }
    }

    return (
      <details>
        <summary>{t("create.title")}</summary>
        <form className="admin-form" onSubmit={submit}>
          <label>
            {t("create.name")}
            <input required maxLength={120} value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} />
          </label>
          <label>
            {t("create.game")}
            <input maxLength={120} value={form.gameTitle} onChange={(event) => setForm({ ...form, gameTitle: event.target.value })} />
          </label>
          <label>
            {t("create.event")}
            <select value={form.mainEventId} onChange={(event) => setForm({ ...form, mainEventId: event.target.value })}>
              {events.canManageGlobal ? <option value="">{t("filter.global")}</option> : null}
              {manageable.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("create.format")}
            <select value={form.format} onChange={(event) => setForm({ ...form, format: event.target.value as Format })}>
              {(["ko", "groups", "groups_ko"] as Format[]).map((format) => (
                <option key={format} value={format}>
                  {t(`format.${format}`)}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">{t(`format.${form.format}.hint`)}</p>
          <label>
            {t("create.teamSize")}
            <input type="number" min={1} max={16} value={form.teamSize} onChange={(event) => setForm({ ...form, teamSize: event.target.value })} />
          </label>
          <p className="muted">{t("create.teamSizeHint")}</p>
          {form.format === "groups_ko" ? (
            <>
              <label>
                {t("create.groupCount")}
                <input type="number" min={2} max={16} value={form.groupCount} onChange={(event) => setForm({ ...form, groupCount: event.target.value })} />
              </label>
              <label>
                {t("create.advance")}
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={form.advancePerGroup}
                  onChange={(event) => setForm({ ...form, advancePerGroup: event.target.value })}
                />
              </label>
            </>
          ) : null}
          <label>
            {t("create.maxEntries")}
            <input type="number" min={2} max={256} value={form.maxEntries} onChange={(event) => setForm({ ...form, maxEntries: event.target.value })} />
          </label>
          <label>
            {t("create.description")}
            <textarea maxLength={2000} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} />
          </label>
          <button type="submit" disabled={busy || !form.title.trim()}>
            {t("create.submit")}
          </button>
        </form>
      </details>
    );
  }

  // ---------- Liste ----------

  function TournamentList() {
    const events = useLoad<EventsResponse>("/events");
    const [filter, setFilter] = useState<string | null>(null);
    const effective = filter ?? events.data?.currentEventId ?? "";
    const list = useLoad<{ tournaments: Summary[] }>(events.data ? `/tournaments${effective ? `?mainEventId=${encodeURIComponent(effective)}` : ""}` : null);
    const error = events.error ?? list.error;
    const tournaments = list.data?.tournaments ?? [];
    const active = tournaments.filter((tournament) => tournament.status !== "finished");
    const finished = tournaments.filter((tournament) => tournament.status === "finished");

    const row = (tournament: Summary) => (
      <li key={tournament.id} className="device-row">
        <div>
          <p className="item-title">
            <a href={`${BASE}/t/${tournament.id}`}>{tournament.title}</a> <StatusBadge status={tournament.status} />
            {tournament.signedUp || tournament.myEntryId ? <span className="badge badge--ok">{t("list.mine")}</span> : null}
          </p>
          <p className="item-sub">
            {[
              tournament.gameTitle,
              t(`format.${tournament.format}`),
              tournament.teamSize > 1 ? t("list.teams", { size: tournament.teamSize }) : t("list.solo"),
              tournament.mainEventName ?? t("filter.global"),
              tournament.status === "signup"
                ? t("list.signups", { count: tournament.signupCount })
                : t("list.entries", { count: tournament.entryCount }),
              tournament.winner ? t("list.winner", { name: nameOr(tournament.winner.name) }) : null
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </li>
    );

    return (
      <section>
        <Style />
        {error ? <p className="error">{error}</p> : null}
        {events.data ? (
          <label>
            {t("filter.label")}
            <select value={effective} onChange={(event) => setFilter(event.target.value)}>
              <option value="">{t("filter.all")}</option>
              <option value="global">{t("filter.global")}</option>
              {events.data.events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {events.data ? (
          <CreateTournament events={events.data} onCreated={(id) => (window.location.hash = `${BASE}/t/${id}`)} onError={events.setError} />
        ) : null}
        {!list.data ? <p className="muted">…</p> : null}
        {list.data && tournaments.length === 0 ? <p className="muted empty-state">{t("list.empty")}</p> : null}
        {active.length > 0 ? <ul className="device-list">{active.map(row)}</ul> : null}
        {finished.length > 0 ? (
          <details>
            <summary>{t("list.finished", { count: finished.length })}</summary>
            <ul className="device-list">{finished.map(row)}</ul>
          </details>
        ) : null}
      </section>
    );
  }

  // ---------- Detail ----------

  function SignupPanel({ tournament, run }: { tournament: Detail; run: (path: string, init?: RequestInit) => void }) {
    const [username, setUsername] = useState("");
    const [teamName, setTeamName] = useState("");
    const teams = tournament.teamSize > 1;
    const unassigned = tournament.signups.filter((signup) => !signup.entryId);
    const eventEnded = tournament.mainEventStatus === "ended";

    return (
      <>
        <div className="action-row">
          {tournament.canPlay && !eventEnded ? (
            tournament.signedUp ? (
              <button type="button" className="secondary" onClick={() => run(`/tournaments/${tournament.id}/signup`, { method: "DELETE" })}>
                {t("signup.leave")}
              </button>
            ) : (
              <button type="button" onClick={() => run(`/tournaments/${tournament.id}/signup`, { method: "POST" })}>
                {t("signup.join")}
              </button>
            )
          ) : null}
          {tournament.canManage ? (
            <button type="button" onClick={() => run(`/tournaments/${tournament.id}/start`, { method: "POST" })}>
              {t("signup.start")}
            </button>
          ) : null}
        </div>
        <h3>{t("signup.list", { count: tournament.signups.length, max: tournament.maxEntries * tournament.teamSize })}</h3>
        {tournament.signups.length === 0 ? <p className="muted empty-state">{t("signup.empty")}</p> : null}
        {!teams || tournament.canManage ? (
          <ul className="device-list">
            {(teams ? unassigned : tournament.signups).map((signup) => (
              <li key={signup.userId} className="device-row">
                <div>
                  <p className="item-title">{nameOr(signup.name)}</p>
                </div>
                {tournament.canManage ? (
                  <div className="device-actions">
                    {teams && tournament.entries.length > 0 ? (
                      <select
                        aria-label={t("teams.moveTo")}
                        value=""
                        onChange={(event) =>
                          run(`/tournaments/${tournament.id}/members/${signup.userId}`, { method: "PUT", body: JSON.stringify({ entryId: event.target.value }) })
                        }
                      >
                        <option value="">{t("teams.moveTo")}</option>
                        {tournament.entries.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {nameOr(entry.name)}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <button
                      type="button"
                      className="secondary danger"
                      onClick={() => run(`/tournaments/${tournament.id}/signups/${signup.userId}`, { method: "DELETE" })}
                    >
                      {t("signup.remove")}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {tournament.canManage ? (
          <form
            className="admin-form inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              run(`/tournaments/${tournament.id}/signups`, { method: "POST", body: JSON.stringify({ username: username.trim() }) });
              setUsername("");
            }}
          >
            <label>
              {t("signup.addByName")}
              <input value={username} maxLength={64} onChange={(event) => setUsername(event.target.value)} />
            </label>
            <button type="submit" className="secondary" disabled={!username.trim()}>
              {t("signup.add")}
            </button>
          </form>
        ) : null}
        {teams ? (
          <>
            <h3>{t("teams.title", { size: tournament.teamSize })}</h3>
            {tournament.entries.length === 0 ? <p className="muted empty-state">{t("teams.empty")}</p> : null}
            <ul className="device-list">
              {tournament.entries.map((entry) => (
                <li key={entry.id} className="device-row">
                  <div>
                    <p className="item-title">
                      {nameOr(entry.name)} <span className="item-meta">{entry.members.length}/{tournament.teamSize}</span>
                    </p>
                    <p className="item-sub">{entry.members.map((member) => nameOr(member.name)).join(", ") || "–"}</p>
                  </div>
                  {tournament.canManage ? (
                    <div className="device-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          const name = window.prompt(t("teams.rename"), entry.teamName ?? "");
                          if (name && name.trim()) run(`/tournaments/${tournament.id}/teams/${entry.id}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
                        }}
                      >
                        {t("teams.rename")}
                      </button>
                      {entry.members.map((member) => (
                        <button
                          key={member.userId}
                          type="button"
                          className="secondary"
                          onClick={() =>
                            run(`/tournaments/${tournament.id}/members/${member.userId}`, { method: "PUT", body: JSON.stringify({ entryId: null }) })
                          }
                        >
                          {t("teams.removeMember", { name: nameOr(member.name) })}
                        </button>
                      ))}
                      <button type="button" className="secondary danger" onClick={() => run(`/tournaments/${tournament.id}/teams/${entry.id}`, { method: "DELETE" })}>
                        {t("teams.delete")}
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            {tournament.canManage ? (
              <div className="action-row">
                <button type="button" className="secondary" onClick={() => run(`/tournaments/${tournament.id}/teams/draw`, { method: "POST" })}>
                  {tournament.entries.length > 0 ? t("teams.redraw") : t("teams.draw")}
                </button>
                <form
                  className="admin-form inline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    run(`/tournaments/${tournament.id}/teams`, { method: "POST", body: JSON.stringify({ name: teamName.trim() }) });
                    setTeamName("");
                  }}
                >
                  <label>
                    {t("teams.newName")}
                    <input value={teamName} maxLength={60} onChange={(event) => setTeamName(event.target.value)} />
                  </label>
                  <button type="submit" className="secondary" disabled={!teamName.trim()}>
                    {t("teams.add")}
                  </button>
                </form>
              </div>
            ) : null}
          </>
        ) : null}
      </>
    );
  }

  function TournamentDetail({ id }: { id: string }) {
    const { data, setData, error, setError } = useLoad<Detail>(`/tournaments/${encodeURIComponent(id)}`);
    const [picked, setPicked] = useState<string | null>(null);

    function run(path: string, init?: RequestInit) {
      api<Detail | { ok: true }>(path, init)
        .then((next) => {
          if ("id" in next) setData(next);
          setError(null);
        })
        .catch((caught: unknown) => setError(errorText(caught)));
    }

    if (!data) return error ? <p className="error">{error}</p> : <p className="muted">…</p>;
    const tournament = data;
    const pickedMatch = tournament.matches.find((match) => match.id === picked) ?? null;
    const myOpen = tournament.matches.filter((match) => match.canReport || match.canConfirm);
    const disputed = tournament.canManage ? tournament.matches.filter((match) => match.status === "disputed") : [];
    const groupMatches = tournament.matches.filter((match) => match.stage === "group");

    return (
      <section>
        <Style />
        <p>
          <a href={BASE}>{t("detail.back")}</a>
        </p>
        <h2>
          {tournament.title} <StatusBadge status={tournament.status} />
        </h2>
        <p className="muted">
          {[
            tournament.gameTitle,
            t(`format.${tournament.format}`),
            tournament.teamSize > 1 ? t("list.teams", { size: tournament.teamSize }) : t("list.solo"),
            tournament.mainEventName ?? t("filter.global")
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {tournament.description ? <p>{tournament.description}</p> : null}
        {tournament.winner ? <p className="notice">🏆 {t("detail.winner", { name: nameOr(tournament.winner.name) })}</p> : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        {tournament.status === "signup" ? <SignupPanel tournament={tournament} run={run} /> : null}

        {pickedMatch ? (
          <ResultForm
            key={pickedMatch.id}
            tournament={tournament}
            match={pickedMatch}
            onDone={(next) => {
              setData(next);
              setPicked(null);
              setError(null);
            }}
            onError={setError}
          />
        ) : null}

        {myOpen.length > 0 ? (
          <>
            <h3>{t("detail.myMatches")}</h3>
            <ul className="device-list">
              {myOpen.map((match) => (
                <li key={match.id} className="device-row">
                  <div>
                    <p className="item-title">
                      {nameOr(match.nameA)} – {nameOr(match.nameB)}
                    </p>
                    <p className="item-sub">{match.canConfirm ? t("match.waitingForYou") : t(`match.status.${match.status}`)}</p>
                  </div>
                  <div className="device-actions">
                    <button type="button" onClick={() => setPicked(match.id)}>
                      {match.canConfirm ? t("match.confirm") : t("match.report")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {disputed.length > 0 ? (
          <>
            <h3>{t("detail.disputed")}</h3>
            <ul className="device-list">
              {disputed.map((match) => (
                <li key={match.id} className="device-row">
                  <div>
                    <p className="item-title">
                      {nameOr(match.nameA)} – {nameOr(match.nameB)}
                    </p>
                    <p className="item-sub">
                      {t("match.disputedDetail", { a: match.report?.a ?? "?", b: match.report?.b ?? "?", ca: match.counter?.a ?? "?", cb: match.counter?.b ?? "?" })}
                    </p>
                  </div>
                  <div className="device-actions">
                    <button type="button" onClick={() => setPicked(match.id)}>
                      {t("match.decide")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {tournament.status !== "signup" ? (
          <>
            <GroupTables tournament={tournament} />
            {groupMatches.length > 0 ? (
              <details open={tournament.format === "groups"}>
                <summary>{t("detail.groupMatches", { count: groupMatches.length })}</summary>
                <div className="tn-groups">
                  {groupMatches.map((match) => (
                    <MatchBox key={match.id} match={match} mine={tournament.myEntryId} onPick={(next) => setPicked(next.id)} />
                  ))}
                </div>
              </details>
            ) : null}
            <Bracket tournament={tournament} onPick={(next) => setPicked(next.id)} />
            {tournament.teamSize > 1 ? (
              <details>
                <summary>{t("detail.teams", { count: tournament.entries.length })}</summary>
                <ul className="device-list">
                  {tournament.entries.map((entry) => (
                    <li key={entry.id} className="device-row">
                      <div>
                        <p className="item-title">{nameOr(entry.name)}</p>
                        <p className="item-sub">{entry.members.map((member) => nameOr(member.name)).join(", ") || "–"}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {tournament.format === "groups_ko" && tournament.koRounds === 0 ? <p className="muted">{t("detail.koLater")}</p> : null}
          </>
        ) : null}

        {tournament.canManage ? (
          <details>
            <summary>{t("detail.manage")}</summary>
            <div className="action-row">
              <button
                type="button"
                className="secondary danger"
                onClick={() => {
                  if (!window.confirm(t("detail.deleteConfirm", { title: tournament.title }))) return;
                  api(`/tournaments/${tournament.id}`, { method: "DELETE" })
                    .then(() => (window.location.hash = BASE))
                    .catch((caught: unknown) => setError(errorText(caught)));
                }}
              >
                {t("detail.delete")}
              </button>
            </div>
          </details>
        ) : null}
      </section>
    );
  }

  // ---------- Rückblick ----------

  function RoundResult({ round, onSaved, onError }: { round: Round; onSaved: (next: Round) => void; onError: (message: string) => void }) {
    const [editing, setEditing] = useState(false);
    const [chosen, setChosen] = useState<string[]>(round.winners.map((winner) => winner.userId));
    const [note, setNote] = useState(round.note ?? "");

    function save(event: FormEvent) {
      event.preventDefault();
      api<Round>(`/rounds/${round.id}/result`, { method: "PUT", body: JSON.stringify({ winnerUserIds: chosen, note: note || null }) })
        .then((next) => {
          onSaved(next);
          setEditing(false);
        })
        .catch((caught: unknown) => onError(errorText(caught)));
    }

    return (
      <li className="device-row">
        <div>
          <p className="item-title">
            {round.gameTitle}
            {round.startsAt ? <span className="item-meta"> · {formatDate(round.startsAt)}</span> : null}
          </p>
          <p className="item-sub">
            {round.winners.length > 0
              ? `🏆 ${round.winners.map((winner) => nameOr(winner.name)).join(", ")}${round.note ? ` · ${round.note}` : ""}`
              : t("rounds.noWinner")}
          </p>
          {editing ? (
            <form className="admin-form" onSubmit={save}>
              <fieldset>
                <legend>{t("rounds.pick")}</legend>
                {round.participants.length === 0 ? <p className="muted">{t("rounds.noParticipants")}</p> : null}
                {round.participants.map((participant) => (
                  <label key={participant.userId}>
                    <input
                      type="checkbox"
                      checked={chosen.includes(participant.userId)}
                      onChange={(event) =>
                        setChosen(event.target.checked ? [...chosen, participant.userId] : chosen.filter((userId) => userId !== participant.userId))
                      }
                    />{" "}
                    {nameOr(participant.name)}
                  </label>
                ))}
              </fieldset>
              <label>
                {t("rounds.note")}
                <input value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
              </label>
              <div className="action-row">
                <button type="submit" disabled={chosen.length === 0}>
                  {t("rounds.save")}
                </button>
                {round.winners.length > 0 ? (
                  <button
                    type="button"
                    className="secondary danger"
                    onClick={() =>
                      api<Round>(`/rounds/${round.id}/result`, { method: "DELETE" })
                        .then((next) => {
                          onSaved(next);
                          setChosen([]);
                          setEditing(false);
                        })
                        .catch((caught: unknown) => onError(errorText(caught)))
                    }
                  >
                    {t("rounds.clear")}
                  </button>
                ) : null}
                <button type="button" className="secondary" onClick={() => setEditing(false)}>
                  {t("common.cancel")}
                </button>
              </div>
            </form>
          ) : null}
        </div>
        {round.canRecord && !editing ? (
          <div className="device-actions">
            <button type="button" className="secondary" onClick={() => setEditing(true)}>
              {round.winners.length > 0 ? t("rounds.edit") : t("rounds.record")}
            </button>
          </div>
        ) : null}
      </li>
    );
  }

  function FeedbackForm({ eventId, mine, onSaved, onError }: { eventId: string; mine: Review["feedback"]["mine"]; onSaved: () => void; onError: (message: string) => void }) {
    const [rating, setRating] = useState(mine?.rating ?? 0);
    const [comment, setComment] = useState(mine?.comment ?? "");
    const [saved, setSaved] = useState(false);
    function submit(event: FormEvent) {
      event.preventDefault();
      api(`/events/${eventId}/feedback`, { method: "PUT", body: JSON.stringify({ rating, comment: comment.trim() || null }) })
        .then(() => {
          setSaved(true);
          onSaved();
        })
        .catch((caught: unknown) => onError(errorText(caught)));
    }
    return (
      <form className="admin-form" onSubmit={submit}>
        <p>{mine ? t("feedback.change") : t("feedback.ask")}</p>
        <div className="tn-stars" role="group" aria-label={t("feedback.stars")}>
          {[1, 2, 3, 4, 5].map((stars) => (
            <button
              key={stars}
              type="button"
              className="secondary"
              aria-pressed={rating >= stars}
              aria-label={t("feedback.starsN", { n: stars })}
              onClick={() => setRating(stars)}
            >
              {rating >= stars ? "★" : "☆"}
            </button>
          ))}
        </div>
        <label>
          {t("feedback.comment")}
          <textarea maxLength={1000} value={comment} onChange={(event) => setComment(event.target.value)} />
        </label>
        <p className="muted">{t("feedback.anonymous")}</p>
        <div className="action-row">
          <button type="submit" disabled={rating === 0}>
            {t("feedback.send")}
          </button>
          {mine ? (
            <button
              type="button"
              className="secondary danger"
              onClick={() =>
                api(`/events/${eventId}/feedback`, { method: "DELETE" })
                  .then(() => {
                    setRating(0);
                    setComment("");
                    onSaved();
                  })
                  .catch((caught: unknown) => onError(errorText(caught)))
              }
            >
              {t("feedback.withdraw")}
            </button>
          ) : null}
        </div>
        {saved ? <p className="notice">{t("feedback.thanks")}</p> : null}
      </form>
    );
  }

  function ReviewPage({ eventId }: { eventId: string }) {
    const events = useLoad<EventsResponse>("/events");
    const fallback = events.data ? (events.data.currentEventId ?? events.data.events[0]?.id ?? "") : "";
    const selected = eventId || fallback;
    const review = useLoad<Review>(selected ? `/events/${encodeURIComponent(selected)}/review` : null);
    const rounds = useLoad<{ rounds: Round[] }>(selected ? `/events/${encodeURIComponent(selected)}/rounds` : null);
    const error = events.error ?? review.error ?? rounds.error;
    const data = review.data;

    return (
      <section>
        <Style />
        {error ? <p className="error">{error}</p> : null}
        {events.data ? (
          <label>
            {t("review.event")}
            <select value={selected} onChange={(event) => (window.location.hash = `${BASE}/rueckblick/${event.target.value}`)}>
              {events.data.events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                  {event.status === "ended" ? ` (${t("review.ended")})` : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {events.data && events.data.events.length === 0 ? <p className="muted empty-state">{t("review.noEvents")}</p> : null}
        {selected && !data ? <p className="muted">…</p> : null}
        {data ? (
          <>
            <div className="tn-stats">
              <div className="tn-stat">
                <strong>{data.stats.participants}</strong>
                {t("review.participants")}
              </div>
              <div className="tn-stat">
                <strong>{data.stats.rounds}</strong>
                {t("review.rounds")}
              </div>
              <div className="tn-stat">
                <strong>{data.stats.players}</strong>
                {t("review.players")}
              </div>
              <div className="tn-stat">
                <strong>{data.tournaments.length}</strong>
                {t("review.tournaments")}
              </div>
              <div className="tn-stat">
                <strong>{data.feedback.average !== null ? `${data.feedback.average.toLocaleString(host.locale)} ★` : "–"}</strong>
                {t("review.rating", { count: data.feedback.count })}
              </div>
            </div>

            {data.feedback.canGive ? (
              <details open={!data.feedback.mine}>
                <summary>{t("feedback.title")}</summary>
                <FeedbackForm eventId={data.event.id} mine={data.feedback.mine} onSaved={review.reload} onError={review.setError} />
              </details>
            ) : null}

            {data.tournaments.length > 0 ? (
              <>
                <h3>{t("review.tournaments")}</h3>
                <ul className="device-list">
                  {data.tournaments.map((tournament) => (
                    <li key={tournament.id} className="device-row">
                      <div>
                        <p className="item-title">
                          <a href={`${BASE}/t/${tournament.id}`}>{tournament.title}</a>
                        </p>
                        <p className="item-sub">
                          {[
                            tournament.gameTitle,
                            t("list.entries", { count: tournament.entryCount }),
                            tournament.winner ? `🏆 ${tournament.winner}` : t(`status.${tournament.status}`)
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}

            {data.leaderboard.length > 0 ? (
              <>
                <h3>{t("review.leaderboard")}</h3>
                <table className="tn-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>{t("table.name")}</th>
                      <th>{t("review.wins")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.leaderboard.map((row, index) => (
                      <tr key={index}>
                        <td>{index + 1}</td>
                        <td>{nameOr(row.name)}</td>
                        <td>{row.wins}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : null}

            {data.stats.games.length > 0 ? (
              <>
                <h3>{t("review.games")}</h3>
                {data.stats.games.map((game) => (
                  <div key={game.gameTitle} className="tn-bar">
                    <span>
                      {game.gameTitle} ({game.rounds})
                    </span>
                    <span>
                      <i style={{ width: `${Math.round((game.rounds / data.stats.games[0]!.rounds) * 100)}%` }} />
                    </span>
                  </div>
                ))}
              </>
            ) : null}

            {data.feedback.count > 0 ? (
              <>
                <h3>{t("feedback.summary")}</h3>
                {[5, 4, 3, 2, 1].map((stars) => (
                  <div key={stars} className="tn-bar">
                    <span>{"★".repeat(stars)}</span>
                    <span>
                      <i style={{ width: `${Math.round(((data.feedback.distribution[stars - 1] ?? 0) / data.feedback.count) * 100)}%` }} />
                    </span>
                  </div>
                ))}
                {data.feedback.comments ? (
                  <details>
                    <summary>{t("feedback.comments", { count: data.feedback.comments.length })}</summary>
                    <p className="muted">{t("feedback.commentsHint")}</p>
                    <ul className="device-list">
                      {data.feedback.comments.map((entry, index) => (
                        <li key={index} className="device-row">
                          <div>
                            <p className="item-title">{"★".repeat(entry.rating)}</p>
                            <p className="item-sub">{entry.comment}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </>
            ) : null}

            <h3>{t("rounds.title")}</h3>
            {rounds.data && rounds.data.rounds.length === 0 ? <p className="muted empty-state">{t("rounds.empty")}</p> : null}
            {rounds.data ? (
              <ul className="device-list">
                {rounds.data.rounds.map((round) => (
                  <RoundResult
                    key={round.id}
                    round={round}
                    onSaved={(next) => {
                      rounds.setData({ rounds: rounds.data!.rounds.map((entry) => (entry.id === next.id ? next : entry)) });
                      review.reload();
                    }}
                    onError={rounds.setError}
                  />
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </section>
    );
  }

  // ---------- Slots ----------

  /** Ein Modul hat nur einen Menüpunkt (Modulregel M2), deshalb wechselt man die Ansicht hier. */
  function ViewTabs({ active }: { active: "list" | "review" }) {
    const tab = (view: "list" | "review", href: string) => (
      <a href={href} className={active === view ? "tab-strip__tab active" : "tab-strip__tab"} aria-current={active === view ? "page" : undefined}>
        {t(`tabs.${view}`)}
      </a>
    );
    return (
      <nav className="tab-strip tn-tabs" aria-label={t("tabs.aria")}>
        {tab("list", BASE)}
        {tab("review", `${BASE}/rueckblick`)}
      </nav>
    );
  }

  function Page(props: ModulePageProps) {
    const [kind, id] = props.subPath.split("/");
    if (kind === "t" && id) return <TournamentDetail id={id} />;
    const review = kind === "rueckblick";
    return (
      <>
        <ViewTabs active={review ? "review" : "list"} />
        {review ? <ReviewPage eventId={id ?? ""} /> : <TournamentList />}
      </>
    );
  }

  function EventNotice({ mainEventId }: ModuleEventNoticeProps) {
    const [notice, setNotice] = useState<Notice | null>(null);
    useEffect(() => {
      let cancelled = false;
      api<Notice>(`/events/${encodeURIComponent(mainEventId)}/notice`)
        .then((next) => !cancelled && setNotice(next))
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }, [mainEventId]);
    if (!notice) return null;
    if (notice.openMatch) {
      return (
        <p className="notice">
          <a href={`${BASE}/t/${notice.openMatch.tournamentId}`}>{t("notice.openMatch", { title: notice.openMatch.title })}</a>
        </p>
      );
    }
    if (notice.feedbackOpen) {
      return (
        <p className="notice">
          <a href={`${BASE}/rueckblick/${mainEventId}`}>{t("notice.feedback")}</a>
        </p>
      );
    }
    if (notice.status === "ended") {
      return (
        <p className="muted">
          <a href={`${BASE}/rueckblick/${mainEventId}`}>{t("notice.review")}</a>
        </p>
      );
    }
    if (notice.tournaments > 0) {
      const target = notice.tournaments === 1 && notice.firstTournamentId ? `${BASE}/t/${notice.firstTournamentId}` : BASE;
      return (
        <p className="muted">
          <a href={target}>{t("notice.tournaments", { count: notice.tournaments })}</a>
        </p>
      );
    }
    return null;
  }

  /** Öffentliche Tafel: nur Props, kein API-Aufruf (der Kiosk hat keine Sitzung). */
  function Kiosk({ data }: ModuleKioskProps) {
    const kiosk = data as KioskData | null;
    if (!kiosk || (kiosk.tournaments.length === 0 && kiosk.roundWinners.length === 0)) return null;
    return (
      <div className="tn-kiosk">
        <Style />
        {kiosk.tournaments.map((tournament) => {
          const rounds = tournament.ko.length;
          const roundName = (round: number) =>
            round === rounds ? t("round.final") : round === rounds - 1 ? t("round.semi") : round === rounds - 2 ? t("round.quarter") : t("round.n", { n: round });
          return (
            <article key={tournament.id} className="tn-kiosk-card">
              <h2>
                🏆 {tournament.title}
                {tournament.gameTitle ? <span className="muted"> · {tournament.gameTitle}</span> : null}
              </h2>
              {tournament.winner ? <p className="notice">{t("detail.winner", { name: tournament.winner })}</p> : null}
              {tournament.groups.length > 0 ? (
                <div className="tn-groups">
                  {tournament.groups.map((group) => (
                    <div key={group.groupNo}>
                      {tournament.groups.length > 1 ? <h4>{t("group.name", { n: String.fromCharCode(64 + group.groupNo) })}</h4> : null}
                      <table className="tn-table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>{t("table.name")}</th>
                            <th>{t("table.played")}</th>
                            <th>{t("table.diff")}</th>
                            <th>{t("table.points")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.rows.map((row, index) => (
                            <tr key={index}>
                              <td>{index + 1}</td>
                              <td>{nameOr(row.name)}</td>
                              <td>{row.played}</td>
                              <td>{row.diff}</td>
                              <td>{row.points}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              ) : null}
              {rounds > 0 ? (
                <div className="tn-grid">
                  {tournament.ko.map((matches, index) => (
                    <div key={index} className="tn-col">
                      <h4>{roundName(index + 1)}</h4>
                      <div className="tn-col-body">
                      {matches.map((match, position) => (
                        <div key={position} className="tn-match">
                          {(["a", "b"] as const).map((sideKey) => {
                            const name = sideKey === "a" ? match.a : match.b;
                            const scoreValue = sideKey === "a" ? match.scoreA : match.scoreB;
                            return (
                              <div
                                key={sideKey}
                                className={`tn-side${match.winner === sideKey ? " tn-side--win" : ""}${name ? "" : " tn-side--empty"}`}
                              >
                                <span>{name ?? (match.status === "bye" ? t("match.bye") : t("match.tbd"))}</span>
                                <span className="tn-score">{scoreValue ?? ""}</span>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {tournament.status === "running" && tournament.upcoming.length > 0 ? (
                <p className="muted">
                  {t("kiosk.upcoming")}: {tournament.upcoming.map((match) => `${nameOr(match.a)} – ${nameOr(match.b)}`).join(" · ")}
                </p>
              ) : null}
            </article>
          );
        })}
        {kiosk.roundWinners.length > 0 ? (
          <article className="tn-kiosk-card">
            <h2>{t("kiosk.roundWinners")}</h2>
            <ul className="device-list">
              {kiosk.roundWinners.map((round, index) => (
                <li key={index} className="device-row">
                  <div>
                    <p className="item-title">{round.gameTitle}</p>
                    <p className="item-sub">🏆 {round.winners.join(", ") || t("entry.deleted")}</p>
                  </div>
                </li>
              ))}
            </ul>
          </article>
        ) : null}
      </div>
    );
  }

  return { Page, EventNotice, Kiosk };
}
