import type Database from "better-sqlite3";
import { z } from "zod";

/**
 * „Wer hat das Spiel?“: Spielebibliotheken der Teilnehmer.
 *
 * Zwei Quellen (Entscheidung René, 2026-12-27: „Steam API und Agent“):
 * - `steam`: gekaufte Spiele über die Steam Web API (IPlayerService/GetOwnedGames). Braucht den
 *   Schlüssel STEAM_WEB_API_KEY und ein Steam-Profil mit öffentlichen Spieldetails.
 * - `installed`: installierte Spiele, gemeldet vom Windows-Agenten (alle Launcher, die er kennt).
 *
 * Gespeichert werden nur App-ID, Titel und Launcher, keine Spielzeiten und keine Ordner. Wer den
 * Abgleich im Profil ausschaltet, dessen Bibliothek wird gelöscht und nicht mehr gelesen.
 */

export const LIBRARY_SOURCES = ["steam", "installed"] as const;
export type LibrarySource = (typeof LIBRARY_SOURCES)[number];

/** Obergrenzen gegen Ausreißer (größte bekannte Steam-Bibliotheken liegen weit darunter). */
export const MAX_STEAM_GAMES = 30_000;
export const MAX_INSTALLED_GAMES = 3_000;

/** Steam-Bibliothek gilt nach dieser Zeit als veraltet und wird neu gelesen. */
export const STEAM_REFRESH_MS = 12 * 60 * 60_000;
/** Nach einem Fehler (Steam nicht erreichbar, Limit) frühestens so spät wieder versuchen. */
export const STEAM_RETRY_MS = 60 * 60_000;
export const STEAM_TIMEOUT_MS = 15_000;

const STEAM_OWNED_GAMES_URL = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/";

/**
 * Für den Abgleich von Titeln: Akzente weg, Marken-Zeichen weg, „&“ wie „and“, dann wie im Kern
 * nur `[a-z0-9]`. „Counter-Strike® 2“ und „counter strike 2“ ergeben dasselbe.
 */
export function normalizeLibraryTitle(title: string): string {
  return title
    .replace(/[™®©]/g, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, "and")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

const installedLauncherSchema = z.enum(["steam", "epic", "gog", "ubisoft", "ea", "battlenet", "other"]);

const installedGameSchema = z.object({
  title: z.string().trim().min(1).max(160),
  launcher: installedLauncherSchema.catch("other"),
  appId: z.string().trim().max(64).regex(/^[A-Za-z0-9._:-]*$/).optional().catch(undefined)
});

/** Meldung des Agenten: `{ installed: [...] }`. Ungültige Einträge fallen weg. */
export const installedReportSchema = z.object({
  installed: z
    .array(z.unknown())
    .max(MAX_INSTALLED_GAMES)
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = installedGameSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    )
});
export type InstalledGame = z.infer<typeof installedGameSchema>;

/** Antwort von GetOwnedGames; private Profile liefern `{ response: {} }`. */
const ownedGamesSchema = z.object({
  response: z.object({
    game_count: z.number().int().nonnegative().optional(),
    games: z
      .array(z.object({ appid: z.number().int().positive(), name: z.string().max(300).optional() }).passthrough())
      .optional()
  })
});

export type SteamFetchResult =
  | { status: "ok"; games: Array<{ appId: string; title: string }> }
  | { status: "private" }
  | { status: "error"; error: "api_key_ungueltig" | "steam_limit" | "steam_nicht_erreichbar" | "steam_antwort_ungueltig" };

/**
 * Liest die gekauften Spiele eines Steam-Kontos. Der Schlüssel steht nur in der Anfrage; Fehler
 * geben nie die URL (mit Schlüssel) weiter.
 */
export async function fetchSteamOwnedGames(
  fetchImpl: typeof fetch,
  apiKey: string,
  steamId: string
): Promise<SteamFetchResult> {
  const url = new URL(STEAM_OWNED_GAMES_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("steamid", steamId);
  url.searchParams.set("include_appinfo", "1");
  url.searchParams.set("include_played_free_games", "1");
  url.searchParams.set("format", "json");
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(STEAM_TIMEOUT_MS)
    });
  } catch {
    return { status: "error", error: "steam_nicht_erreichbar" };
  }
  if (response.status === 401 || response.status === 403) return { status: "error", error: "api_key_ungueltig" };
  if (response.status === 429) return { status: "error", error: "steam_limit" };
  if (!response.ok) return { status: "error", error: "steam_nicht_erreichbar" };
  let json: unknown;
  try {
    const text = await response.text();
    if (text.length > 20_000_000) return { status: "error", error: "steam_antwort_ungueltig" };
    json = JSON.parse(text);
  } catch {
    return { status: "error", error: "steam_antwort_ungueltig" };
  }
  const parsed = ownedGamesSchema.safeParse(json);
  if (!parsed.success) return { status: "error", error: "steam_antwort_ungueltig" };
  const games = parsed.data.response.games;
  if (!games) return { status: "private" };
  return {
    status: "ok",
    games: games
      .slice(0, MAX_STEAM_GAMES)
      .map((game) => ({ appId: String(game.appid), title: (game.name ?? "").trim().slice(0, 160) }))
  };
}

// ---------- Speicher ----------

type StatusRow = {
  user_id: string;
  steam_status: "ok" | "private" | "error" | null;
  steam_account_id: string | null;
  steam_game_count: number | null;
  steam_fetched_at: string | null;
  steam_error: string | null;
  installed_count: number | null;
  installed_reported_at: string | null;
  opted_out_at: string | null;
};

function nowIso() {
  return new Date().toISOString();
}

function statusRow(db: Database.Database, userId: string) {
  return db.prepare("SELECT * FROM presence_library_status WHERE user_id = ?").get(userId) as StatusRow | undefined;
}

function ensureStatus(db: Database.Database, userId: string) {
  db.prepare("INSERT INTO presence_library_status (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING").run(userId);
}

export function isOptedOut(db: Database.Database, userId: string) {
  return Boolean(statusRow(db, userId)?.opted_out_at);
}

function replaceGames(
  db: Database.Database,
  userId: string,
  source: LibrarySource,
  games: Array<{ launcher: string; appId?: string; title: string }>
) {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO presence_library_games (user_id, source, launcher, app_id, title, title_norm)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  db.prepare("DELETE FROM presence_library_games WHERE user_id = ? AND source = ?").run(userId, source);
  let count = 0;
  for (const game of games) {
    const norm = normalizeLibraryTitle(game.title);
    if (!norm && !game.appId) continue;
    const result = insert.run(userId, source, game.launcher, game.appId ?? "", game.title, norm);
    count += result.changes;
  }
  return count;
}

/** Ergebnis eines Steam-Abrufs speichern. Privat oder Fehler: alte Steam-Daten bleiben nur bei Fehlern. */
export function storeSteamResult(db: Database.Database, userId: string, steamId: string, result: SteamFetchResult) {
  db.transaction(() => {
    if (isOptedOut(db, userId)) return;
    ensureStatus(db, userId);
    const at = nowIso();
    if (result.status === "ok") {
      const count = replaceGames(
        db,
        userId,
        "steam",
        result.games.map((game) => ({ launcher: "steam", appId: game.appId, title: game.title }))
      );
      db.prepare(
        `UPDATE presence_library_status SET steam_status = 'ok', steam_account_id = ?, steam_game_count = ?,
         steam_fetched_at = ?, steam_error = NULL WHERE user_id = ?`
      ).run(steamId, count, at, userId);
    } else if (result.status === "private") {
      // Das Profil ist (jetzt) privat: was wir früher gesehen haben, gilt nicht mehr.
      db.prepare("DELETE FROM presence_library_games WHERE user_id = ? AND source = 'steam'").run(userId);
      db.prepare(
        `UPDATE presence_library_status SET steam_status = 'private', steam_account_id = ?, steam_game_count = NULL,
         steam_fetched_at = ?, steam_error = NULL WHERE user_id = ?`
      ).run(steamId, at, userId);
    } else {
      const previous = statusRow(db, userId);
      if (previous?.steam_account_id !== steamId) {
        db.prepare("DELETE FROM presence_library_games WHERE user_id = ? AND source = 'steam'").run(userId);
      }
      db.prepare(
        `UPDATE presence_library_status SET steam_status = 'error', steam_account_id = ?, steam_fetched_at = ?,
         steam_error = ?, steam_game_count = CASE WHEN steam_account_id = ? THEN steam_game_count ELSE NULL END
         WHERE user_id = ?`
      ).run(steamId, at, result.error, steamId, userId);
    }
  })();
}

/** Steam-Konto entfernt: Steam-Teil der Bibliothek löschen. */
export function clearSteamLibrary(db: Database.Database, userId: string) {
  db.transaction(() => {
    db.prepare("DELETE FROM presence_library_games WHERE user_id = ? AND source = 'steam'").run(userId);
    db.prepare(
      `UPDATE presence_library_status SET steam_status = NULL, steam_account_id = NULL, steam_game_count = NULL,
       steam_fetched_at = NULL, steam_error = NULL WHERE user_id = ?`
    ).run(userId);
  })();
}

export function storeInstalled(db: Database.Database, userId: string, games: InstalledGame[]) {
  return db.transaction(() => {
    if (isOptedOut(db, userId)) return false;
    ensureStatus(db, userId);
    const count = replaceGames(db, userId, "installed", games);
    db.prepare("UPDATE presence_library_status SET installed_count = ?, installed_reported_at = ? WHERE user_id = ?").run(
      count,
      nowIso(),
      userId
    );
    return true;
  })();
}

/** Abgleich aus- oder einschalten. Ausschalten löscht die gespeicherte Bibliothek sofort. */
export function setOptOut(db: Database.Database, userId: string, optedOut: boolean) {
  db.transaction(() => {
    ensureStatus(db, userId);
    if (optedOut) {
      db.prepare("DELETE FROM presence_library_games WHERE user_id = ?").run(userId);
      db.prepare(
        `UPDATE presence_library_status SET opted_out_at = ?, steam_status = NULL, steam_account_id = NULL,
         steam_game_count = NULL, steam_fetched_at = NULL, steam_error = NULL, installed_count = NULL,
         installed_reported_at = NULL WHERE user_id = ?`
      ).run(nowIso(), userId);
    } else {
      db.prepare("UPDATE presence_library_status SET opted_out_at = NULL WHERE user_id = ?").run(userId);
    }
  })();
}

export type MyLibraryView = {
  optedOut: boolean;
  apiConfigured: boolean;
  steamLinked: boolean;
  steam: { status: "ok" | "private" | "error" | null; gameCount: number | null; fetchedAt: string | null; error: string | null };
  installed: { count: number | null; reportedAt: string | null };
};

export function getMyLibrary(db: Database.Database, userId: string, apiConfigured: boolean): MyLibraryView {
  const row = statusRow(db, userId);
  const steamLinked = Boolean(
    db.prepare("SELECT 1 FROM presence_game_accounts WHERE user_id = ? AND platform = 'steam'").get(userId)
  );
  return {
    optedOut: Boolean(row?.opted_out_at),
    apiConfigured,
    steamLinked,
    steam: {
      status: row?.steam_status ?? null,
      gameCount: row?.steam_game_count ?? null,
      fetchedAt: row?.steam_fetched_at ?? null,
      error: row?.steam_error ?? null
    },
    installed: { count: row?.installed_count ?? null, reportedAt: row?.installed_reported_at ?? null }
  };
}

/**
 * Wer ist mit dem Steam-Abruf dran? Konto neu oder geändert, nie gelesen, älter als
 * STEAM_REFRESH_MS oder nach einem Fehler älter als STEAM_RETRY_MS. Abgemeldete und gelöschte
 * Benutzer nie.
 */
export function dueSteamUsers(db: Database.Database, now: number, limit: number) {
  const rows = db
    .prepare(
      `SELECT a.user_id AS userId, a.account_id AS steamId, s.steam_account_id AS fetchedFor,
              s.steam_fetched_at AS fetchedAt, s.steam_status AS status
       FROM presence_game_accounts a
       JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL
       LEFT JOIN presence_library_status s ON s.user_id = a.user_id
       WHERE a.platform = 'steam' AND (s.opted_out_at IS NULL)`
    )
    .all() as Array<{ userId: string; steamId: string; fetchedFor: string | null; fetchedAt: string | null; status: string | null }>;
  const due = rows.filter((row) => {
    if (row.fetchedFor !== row.steamId || !row.fetchedAt) return true;
    const age = now - Date.parse(row.fetchedAt);
    return row.status === "error" ? age >= STEAM_RETRY_MS : age >= STEAM_REFRESH_MS;
  });
  // Nie gelesene (oder Konto gewechselt) zuerst, dann die ältesten.
  const key = (row: (typeof due)[number]) =>
    row.fetchedFor !== row.steamId || !row.fetchedAt ? -1 : Date.parse(row.fetchedAt) || 0;
  due.sort((a, b) => key(a) - key(b));
  return due.slice(0, limit).map((row) => ({ userId: row.userId, steamId: row.steamId }));
}

/** Der Kern löscht Benutzer weich (deleted_at), ON DELETE CASCADE greift dann nicht. */
export function purgeDeletedUsers(db: Database.Database) {
  db.transaction(() => {
    for (const table of ["presence_library_games", "presence_library_status"]) {
      db.prepare(`DELETE FROM ${table} WHERE user_id IN (SELECT id FROM users WHERE deleted_at IS NOT NULL)`).run();
    }
  })();
}

// ---------- Abgleich ----------

/** „CS2=730; AoE2=813780“: Titel aus dem Spielkatalog, deren Steam-Name anders lautet. */
export function parseSteamAliases(input: unknown): Map<string, string> {
  const aliases = new Map<string, string>();
  if (typeof input !== "string") return aliases;
  for (const part of input.split(/[;\n]/)) {
    const match = part.match(/^\s*(.+?)\s*=\s*(\d{1,10})\s*$/);
    if (!match) continue;
    const norm = normalizeLibraryTitle(match[1]);
    if (norm) aliases.set(norm, match[2]);
  }
  return aliases;
}

export type OwnershipQuery = {
  title: string;
  /** Wer zählt: Teilnehmer dieser Runde, sonst dieses Events, sonst alle. */
  userIds: string[] | null;
};

export type OwnershipPerson = { userId: string; name: string; installed: boolean; owned: boolean };

export type OwnershipResult = {
  title: string;
  steamAppId: string | null;
  /** Besitzen es (gekauft laut Steam oder installiert laut Agent). */
  owners: OwnershipPerson[];
  /** Haben eine Bibliothek, aber das Spiel fehlt. Nur bei eingeschränktem Kreis (Runde/Event). */
  missing: Array<{ userId: string; name: string }>;
  /** Im Kreis, aber ohne Bibliothek (kein Steam/Agent, privat oder abgemeldet). */
  unknownCount: number;
};

type LibraryUser = { userId: string; name: string };

/**
 * Benutzer mit Bibliothek (Steam gelesen, auch wenn der letzte Abruf scheiterte, oder Agent gemeldet),
 * Abgleich nicht ausgeschaltet, nicht gelöscht.
 */
function usersWithLibrary(db: Database.Database): Map<string, LibraryUser> {
  const rows = db
    .prepare(
      `SELECT u.id AS userId, COALESCE(NULLIF(TRIM(u.display_name), ''), u.username) AS name
       FROM presence_library_status s JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL
       WHERE s.opted_out_at IS NULL
         AND (s.steam_status = 'ok' OR s.steam_game_count IS NOT NULL OR s.installed_reported_at IS NOT NULL)`
    )
    .all() as LibraryUser[];
  return new Map(rows.map((row) => [row.userId, row]));
}

export function queryOwnership(db: Database.Database, queries: OwnershipQuery[], aliasSetting: unknown): OwnershipResult[] {
  const aliases = parseSteamAliases(aliasSetting);
  const withLibrary = usersWithLibrary(db);
  const byNorm = db.prepare(
    "SELECT user_id AS userId, source, launcher, app_id AS appId FROM presence_library_games WHERE title_norm = ?"
  );
  const byApp = db.prepare(
    "SELECT user_id AS userId, source, launcher, app_id AS appId FROM presence_library_games WHERE launcher = 'steam' AND app_id = ?"
  );
  const namesOf = (ids: string[]) => {
    if (ids.length === 0) return new Map<string, string>();
    const rows = db
      .prepare(
        `SELECT id, COALESCE(NULLIF(TRIM(display_name), ''), username) AS name FROM users
         WHERE deleted_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`
      )
      .all(...ids) as Array<{ id: string; name: string }>;
    return new Map(rows.map((row) => [row.id, row.name]));
  };

  return queries.map((query) => {
    const norm = normalizeLibraryTitle(query.title);
    type Hit = { userId: string; source: LibrarySource; launcher: string; appId: string };
    let steamAppId = aliases.get(norm) ?? null;
    let hits: Hit[] = norm ? (byNorm.all(norm) as Hit[]) : [];
    if (!steamAppId) {
      // Häufigste Steam-App-ID unter den Treffern: so zählen auch Bibliotheken, in denen der
      // Name leicht anders heißt, solange die App-ID dieselbe ist.
      const counts = new Map<string, number>();
      // Nur Daten aus der Steam Web API zählen: Agent-Meldungen könnte jeder fälschen und so einen
      // Titel auf die App-ID eines anderen Spiels umbiegen.
      for (const hit of hits) if (hit.source === "steam" && hit.appId) counts.set(hit.appId, (counts.get(hit.appId) ?? 0) + 1);
      steamAppId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    }
    if (steamAppId) hits = hits.concat(byApp.all(steamAppId) as Hit[]);

    const people = new Map<string, { installed: boolean; owned: boolean }>();
    for (const hit of hits) {
      if (!withLibrary.has(hit.userId)) continue;
      const entry = people.get(hit.userId) ?? { installed: false, owned: false };
      if (hit.source === "installed") entry.installed = true;
      else entry.owned = true;
      people.set(hit.userId, entry);
    }

    const circle = query.userIds ? new Set(query.userIds) : null;
    const ownerIds = [...people.keys()].filter((id) => !circle || circle.has(id));
    const missingIds = circle ? [...circle].filter((id) => withLibrary.has(id) && !people.has(id)) : [];
    const unknownCount = circle ? [...circle].filter((id) => !withLibrary.has(id)).length : 0;
    const names = namesOf([...ownerIds, ...missingIds]);
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "de");
    return {
      title: query.title,
      steamAppId,
      owners: ownerIds
        .filter((id) => names.has(id))
        .map((id) => ({ userId: id, name: names.get(id)!, ...people.get(id)! }))
        .sort(byName),
      missing: missingIds.filter((id) => names.has(id)).map((id) => ({ userId: id, name: names.get(id)! })).sort(byName),
      unknownCount
    };
  });
}

/**
 * Spiele, die im Kreis mindestens `minOwners` Personen laut Steam Web API besitzen (für die Seite
 * „Spiele“), meistbesessene zuerst. `userIds` null = alle mit Bibliothek. Nur Steam-Daten zählen:
 * Agent-Meldungen könnte jeder fälschen und so beliebige Titel auf die Seite bringen.
 * Ergebnis: ein Anzeigetitel je normalisiertem Titel.
 */
export function popularTitles(
  db: Database.Database,
  options: { userIds: string[] | null; minOwners: number; limit: number }
): Array<{ title: string; ownerCount: number }> {
  if (options.minOwners < 1 || options.limit < 1) return [];
  const withLibrary = usersWithLibrary(db);
  const circle = options.userIds ? new Set(options.userIds) : null;
  const ids = [...withLibrary.keys()].filter((id) => !circle || circle.has(id));
  if (ids.length < options.minOwners) return [];
  const rows = db
    .prepare(
      `SELECT title_norm AS norm, MAX(title) AS title, COUNT(DISTINCT user_id) AS owners
       FROM presence_library_games
       WHERE source = 'steam' AND title_norm != '' AND user_id IN (${ids.map(() => "?").join(", ")})
       GROUP BY title_norm
       HAVING COUNT(DISTINCT user_id) >= ?
       ORDER BY owners DESC, title_norm ASC
       LIMIT ?`
    )
    .all(...ids, options.minOwners, options.limit) as Array<{ norm: string; title: string; owners: number }>;
  return rows.map((row) => ({ title: row.title, ownerCount: row.owners }));
}

/** Personen im Kreis, deren Besitz bekannt ist (Bibliothek vorhanden, Abgleich an). */
export function libraryCircleSize(db: Database.Database, userIds: string[] | null): number {
  const withLibrary = usersWithLibrary(db);
  if (!userIds) return withLibrary.size;
  return userIds.filter((id) => withLibrary.has(id)).length;
}
