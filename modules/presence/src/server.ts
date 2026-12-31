import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Request, Response } from "express";
import type { ModuleContext } from "@matchdesk/module-sdk";
import {
  acceptPendingSteam,
  dismissGameAccountPrompt,
  dismissPendingSteam,
  gameAccountsUpdateSchema,
  getGameAccounts,
  listAllGameAccounts,
  reportSteamAccount,
  updateGameAccounts
} from "./server/accounts";
import {
  clearSteamLibrary,
  dueSteamUsers,
  purgeDeletedUsers,
  fetchSteamOwnedGames,
  getMyLibrary,
  installedReportSchema,
  isOptedOut,
  libraryCircleSize,
  normalizeLibraryTitle,
  popularTitles,
  queryOwnership,
  setOptOut,
  storeInstalled,
  storeSteamResult,
  type OwnershipQuery
} from "./server/library";
import { createPresenceStore, presenceReportSchema } from "./server/presence-store";
import type { PresenceSettings } from "./settings";
import { z } from "zod";

/**
 * „Spielt gerade“ (bis Matchdesk 0.16 im Kern unter /api/presence).
 *
 * - GET    /                      wer spielt gerade was (nur angemeldet)
 * - POST   /game                  Bericht des Agenten (`{ playing: [...] }`)
 * - DELETE /game                  eigenen Eintrag sofort entfernen (Agent beendet)
 * - DELETE /agent-key             Agent trennen (Schlüssel widerrufen)
 * - POST   /agent/pair-code       Einmalcode zum Verbinden des Agenten (5 min, Link matchdesk-agent://)
 * - POST   /agent/pair            Agent tauscht den Einmalcode gegen seinen Schlüssel (ohne Anmeldung)
 * - GET    /agent/version         aktuelle Agent-Version (Update-Hinweis im Tray)
 * - GET    /agent/download        Installer des Windows-Agenten (liegt im Modulpaket unter assets/)
 * - GET    /accounts              Spielkonten aller Teilnehmer
 * - GET    /accounts/me           eigene Spielkonten (+ fehlende, Steam-Vorschlag)
 * - PUT    /accounts/me           eigene Spielkonten pflegen
 * - POST   /accounts/me/steam/accept|dismiss   Steam-Vorschlag des Agenten
 * - POST   /accounts/me/prompt-dismiss          „Nicht mehr fragen“
 * - PUT    /agent/installed       installierte Spiele vom Agenten („Wer hat das Spiel?“)
 * - GET    /library/me            Stand der eigenen Bibliothek (Steam, Agent, Abgleich aus?)
 * - PUT    /library/me            `{ optedOut }`: Abgleich aus- oder einschalten
 * - POST   /library/me/refresh    Steam-Bibliothek jetzt neu lesen (höchstens alle 2 Minuten)
 * - POST   /ownership             wer besitzt diese Spiele (`{ items: [{ title, mainEventId?, gameEventId? }] }`)
 *
 * Der Agent meldet sich mit seinem Schlüssel (`Bearer md_ga_…`). Der Schlüssel taugt nur für
 * `/game`, `/agent/installed`, `/agent/version` und `/agent/download`; Sitzung + CSRF oder ein API-Token mit
 * Vollzugriff gehen dort ebenfalls. Den Schlüssel bekommt der Agent nur über den Einmalcode,
 * er erscheint nie im Browser.
 */

export const AGENT_KEY_PREFIX = "md_ga_";
/** Wie der Kern: Ohne neue Meldung verschwinden Einträge, geprüft alle 30 s. */
const SWEEP_INTERVAL_MS = 30_000;

/** Einmalcode: 8 Zeichen ohne verwechselbare (0/O, 1/I/L), 5 Minuten gültig. */
const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PAIR_CODE_TTL_MS = 5 * 60_000;
/** Falsche Codes: höchstens so viele pro Minute, danach 429 (gegen Durchprobieren). */
const PAIR_FAILURES_PER_MINUTE = 20;
export const AGENT_INSTALLER_NAME = "Mitspielzentrale-Agent-Setup.exe";

/** Steam-Bibliotheken: alle 5 Minuten höchstens so viele Konten lesen (Steam-Limit schonen). */
const STEAM_SYNC_INTERVAL_MS = 5 * 60_000;
const STEAM_SYNC_BATCH = 4;
const MANUAL_REFRESH_MS = 2 * 60_000;
/** Jeder Steam-Abruf eines Benutzers, egal wodurch ausgelöst: höchstens alle 2 Minuten. */
const STEAM_MIN_INTERVAL_MS = 2 * 60_000;
/** Und insgesamt höchstens so viele Abrufe pro Minute (Steam erlaubt rund 100 000 am Tag). */
const STEAM_CALLS_PER_MINUTE = 20;
const MAX_OWNERSHIP_ITEMS = 60;

const ownershipRequestSchema = z.object({
  items: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(160),
        mainEventId: z.string().max(100).nullable().optional(),
        gameEventId: z.string().max(100).nullable().optional()
      })
    )
    .max(MAX_OWNERSHIP_ITEMS)
});

export type PresenceOptions = {
  agentPath?: string;
  ttlMs?: number;
  now?: () => number;
  /** Für Tests: Ersatz für den Steam-Abruf (Standard: ctx.http.fetch). */
  fetch?: typeof fetch;
};

export function normalizePairCode(code: string) {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

function newPairCode() {
  const bytes = randomBytes(8);
  return Array.from(bytes, (byte) => PAIR_CODE_ALPHABET[byte % PAIR_CODE_ALPHABET.length]).join("");
}

function defaultAgentPath() {
  try {
    return fileURLToPath(new URL("./assets/matchdesk-agent-setup.exe", import.meta.url));
  } catch {
    return "";
  }
}

function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function bearer(request: Request) {
  const match = request.get("authorization")?.match(/^\s*Bearer\s+(\S+)\s*$/i);
  return match?.[1];
}

export function register(ctx: ModuleContext, options: PresenceOptions = {}) {
  const db = ctx.db;
  const store = createPresenceStore({ ttlMs: options.ttlMs, now: options.now });
  const agentPath = options.agentPath ?? defaultAgentPath();
  const agentAvailable = () => Boolean(agentPath) && fs.existsSync(agentPath);
  const router = ctx.router;
  const now = options.now ?? Date.now;
  /** Einmalcodes nur im Speicher: Hash des Codes -> Benutzer + Ablauf. Ein Code pro Benutzer. */
  const pairCodes = new Map<string, { userId: string; expiresAt: number }>();
  let pairFailures = { windowStart: 0, count: 0 };

  ctx.schedule(SWEEP_INTERVAL_MS, () => {
    store.sweep();
    for (const [hash, entry] of pairCodes) if (entry.expiresAt <= now()) pairCodes.delete(hash);
  });
  ctx.onStop(() => store.clearAll());

  // ---------- „Wer hat das Spiel?“: Steam-Bibliotheken ----------

  const settings = () => ctx.settings.get() as Partial<PresenceSettings>;
  const steamKey = () => ctx.env("STEAM_WEB_API_KEY")?.trim() || "";
  const steamFetch: typeof fetch = options.fetch ?? ((...args) => ctx.http.fetch(...args));
  const syncing = new Map<string, Promise<void>>();
  const lastManualRefresh = new Map<string, number>();
  const lastSteamAttempt = new Map<string, number>();
  let steamWindow = { start: 0, count: 0 };
  let stopped = false;
  ctx.onStop(() => {
    stopped = true;
  });

  function syncSteam(userId: string, steamId: string): Promise<void> {
    const running = syncing.get(userId);
    if (running) return running;
    const key = steamKey();
    if (!key || isOptedOut(db, userId)) return Promise.resolve();
    // Kontowechsel oder An/Aus im Sekundentakt dürfen das Kontingent des Schlüssels nicht leeren:
    // zu früh → überspringen, der nächste geplante Lauf holt es nach.
    const t = now();
    if (t - (lastSteamAttempt.get(userId) ?? -Infinity) < STEAM_MIN_INTERVAL_MS) return Promise.resolve();
    if (t - steamWindow.start >= 60_000) steamWindow = { start: t, count: 0 };
    if (steamWindow.count >= STEAM_CALLS_PER_MINUTE) return Promise.resolve();
    steamWindow.count += 1;
    lastSteamAttempt.set(userId, t);
    const task = fetchSteamOwnedGames(steamFetch, key, steamId)
      .then((result) => {
        if (stopped) return;
        // Konto inzwischen gewechselt oder entfernt? Dann nichts speichern, der nächste Lauf holt es.
        const current = db
          .prepare("SELECT account_id AS steamId FROM presence_game_accounts WHERE user_id = ? AND platform = 'steam'")
          .get(userId) as { steamId: string } | undefined;
        if (current?.steamId !== steamId) return;
        storeSteamResult(db, userId, steamId, result);
        if (result.status === "error") ctx.log.warn(`Steam-Bibliothek nicht gelesen (${result.error})`);
      })
      .catch((error: unknown) => {
        ctx.log.warn("Steam-Bibliothek: Fehler beim Speichern", error instanceof Error ? error.message : String(error));
      })
      .finally(() => syncing.delete(userId));
    syncing.set(userId, task);
    return task;
  }

  async function syncDue() {
    // Gelöschte Benutzer (der Kern löscht weich): Bibliothek nicht aufbewahren.
    purgeDeletedUsers(db);
    if (!steamKey()) return;
    for (const { userId, steamId } of dueSteamUsers(db, now(), STEAM_SYNC_BATCH)) {
      if (stopped) return;
      await syncSteam(userId, steamId);
    }
  }

  /** Nach jeder Änderung am Steam-Konto: Bibliothek gleich lesen bzw. löschen. */
  function steamAccountChanged(userId: string) {
    const row = db
      .prepare("SELECT account_id AS steamId FROM presence_game_accounts WHERE user_id = ? AND platform = 'steam'")
      .get(userId) as { steamId: string } | undefined;
    if (!row) {
      clearSteamLibrary(db, userId);
      return;
    }
    const status = db.prepare("SELECT steam_account_id AS fetchedFor FROM presence_library_status WHERE user_id = ?").get(userId) as
      | { fetchedFor: string | null }
      | undefined;
    if (status?.fetchedFor !== row.steamId) void syncSteam(userId, row.steamId);
  }

  ctx.schedule(STEAM_SYNC_INTERVAL_MS, () => syncDue());

  function issueAgentKey(userId: string) {
    const key = `${AGENT_KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO presence_agent_keys (user_id, key_hash, created_at, last_used_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(user_id) DO UPDATE SET key_hash = excluded.key_hash, created_at = excluded.created_at, last_used_at = NULL`
    ).run(userId, hashKey(key), createdAt);
    return { key, createdAt };
  }

  function agentKeyInfo(userId: string) {
    const row = db
      .prepare("SELECT created_at AS createdAt, last_used_at AS lastUsedAt FROM presence_agent_keys WHERE user_id = ?")
      .get(userId) as { createdAt: string; lastUsedAt: string | null } | undefined;
    return row ?? null;
  }

  /** Benutzer zum Schlüssel (nur aktive, nicht gelöschte Benutzer) und letzte Nutzung vermerken. */
  function resolveAgentKey(key: string) {
    const row = db
      .prepare(
        `SELECT k.user_id AS userId FROM presence_agent_keys k JOIN users u ON u.id = k.user_id
         WHERE k.key_hash = ? AND u.deleted_at IS NULL`
      )
      .get(hashKey(key)) as { userId: string } | undefined;
    if (!row) return undefined;
    db.prepare("UPDATE presence_agent_keys SET last_used_at = ? WHERE user_id = ?").run(new Date().toISOString(), row.userId);
    return row.userId;
  }

  function guard(request: Request, response: Response) {
    const user = ctx.currentUser(request);
    if (!user) {
      response.status(401).json({ error: "nicht_angemeldet" });
      return undefined;
    }
    return user;
  }

  /** Seite „Spielt gerade“: was andere spielen und welche Spielkonten sie haben. */
  function guardView(request: Request, response: Response) {
    const user = guard(request, response);
    if (!user) return undefined;
    if (!ctx.can(user, "presence.view")) {
      response.status(403).json({ error: "recht_fehlt" });
      return undefined;
    }
    return user;
  }

  /** Schreibender Zugriff für den eigenen Benutzer: Sitzung + CSRF oder API-Token mit Vollzugriff. */
  function guardWrite(request: Request, response: Response) {
    const user = guard(request, response);
    if (!user || !ctx.requireWrite(request, response)) return undefined;
    return user.id;
  }

  /** Lesender Zugriff für den Agenten (Version, Download): Agent-Schlüssel oder Sitzung. */
  function guardAgentRead(request: Request, response: Response) {
    const key = bearer(request);
    if (key?.startsWith(AGENT_KEY_PREFIX)) {
      const userId = resolveAgentKey(key);
      if (!userId) response.status(401).json({ error: "agent_schluessel_ungueltig" });
      return userId;
    }
    return guard(request, response)?.id;
  }

  /** Für /game zusätzlich: Agent-Schlüssel. */
  function guardReport(request: Request, response: Response) {
    const key = bearer(request);
    if (key?.startsWith(AGENT_KEY_PREFIX)) {
      const userId = resolveAgentKey(key);
      if (!userId) {
        response.status(401).json({ error: "agent_schluessel_ungueltig" });
        return undefined;
      }
      return userId;
    }
    return guardWrite(request, response);
  }

  router.get("/", (request, response) => {
    const user = guardView(request, response);
    if (!user) return;
    const entries = store.list();
    const userIds = entries.map((entry) => entry.userId);
    const rows =
      userIds.length === 0
        ? []
        : (db
            .prepare(
              `SELECT id, username, display_name AS displayName FROM users
               WHERE deleted_at IS NULL AND id IN (${userIds.map(() => "?").join(", ")})`
            )
            .all(...userIds) as Array<{ id: string; username: string; displayName: string | null }>);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const players = entries
      .filter((entry) => byId.has(entry.userId))
      .map((entry) => {
        const row = byId.get(entry.userId)!;
        return {
          userId: entry.userId,
          username: row.username,
          displayName: row.displayName,
          games: entry.games,
          updatedAt: entry.updatedAt
        };
      })
      .sort((a, b) => a.username.localeCompare(b.username));
    response.json({ players, agentAvailable: agentAvailable(), agentKey: agentKeyInfo(user.id) });
  });

  router.post("/game", (request, response) => {
    const userId = guardReport(request, response);
    if (!userId) return;
    const parsed = presenceReportSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "ungueltige_meldung" });
      return;
    }
    store.report(userId, parsed.data.playing);
    if (parsed.data.steamAccount) {
      reportSteamAccount(db, userId, parsed.data.steamAccount);
      steamAccountChanged(userId);
    }
    response.status(204).end();
  });

  router.delete("/game", (request, response) => {
    const userId = guardReport(request, response);
    if (!userId) return;
    store.clear(userId);
    response.status(204).end();
  });

  router.delete("/agent-key", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    db.prepare("DELETE FROM presence_agent_keys WHERE user_id = ?").run(userId);
    store.clear(userId);
    response.status(204).end();
  });

  router.get("/accounts", (request, response) => {
    if (!guardView(request, response)) return;
    response.json({ users: listAllGameAccounts(db) });
  });

  router.get("/accounts/me", (request, response) => {
    const user = guard(request, response);
    if (!user) return;
    response.json(getGameAccounts(db, user.id));
  });

  router.put("/accounts/me", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    const parsed = gameAccountsUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      const steamInvalid = parsed.error.issues.some((issue) => issue.message === "steam_id_ungueltig");
      response.status(400).json({ error: steamInvalid ? "steam_id_ungueltig" : "ungueltige_eingabe" });
      return;
    }
    updateGameAccounts(db, userId, parsed.data);
    if (parsed.data.steam !== undefined) steamAccountChanged(userId);
    response.json(getGameAccounts(db, userId));
  });

  router.post("/accounts/me/steam/accept", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    if (!acceptPendingSteam(db, userId)) {
      response.status(404).json({ error: "kein_vorschlag" });
      return;
    }
    steamAccountChanged(userId);
    response.json(getGameAccounts(db, userId));
  });

  router.post("/accounts/me/steam/dismiss", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    dismissPendingSteam(db, userId);
    response.json(getGameAccounts(db, userId));
  });

  router.post("/accounts/me/prompt-dismiss", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    dismissGameAccountPrompt(db, userId);
    response.status(204).end();
  });

  // ---------- „Wer hat das Spiel?“ ----------

  /** Installierte Spiele vom Agenten. Abgleich ausgeschaltet: angenommen, aber verworfen. */
  router.put("/agent/installed", (request, response) => {
    const userId = guardReport(request, response);
    if (!userId) return;
    const parsed = installedReportSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "ungueltige_meldung" });
      return;
    }
    // stored: false (Abgleich aus) sagt dem Agenten, dass er die Liste später noch einmal schicken soll.
    const stored = storeInstalled(db, userId, parsed.data.installed);
    response.json({ stored });
  });

  router.get("/library/me", (request, response) => {
    const user = guard(request, response);
    if (!user) return;
    response.json(getMyLibrary(db, user.id, Boolean(steamKey())));
  });

  router.put("/library/me", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    const parsed = z.object({ optedOut: z.boolean() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "ungueltige_eingabe" });
      return;
    }
    setOptOut(db, userId, parsed.data.optedOut);
    if (!parsed.data.optedOut) steamAccountChanged(userId);
    response.json(getMyLibrary(db, userId, Boolean(steamKey())));
  });

  router.post("/library/me/refresh", async (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    if (!steamKey()) {
      response.status(409).json({ error: "steam_api_fehlt" });
      return;
    }
    if (isOptedOut(db, userId)) {
      response.status(409).json({ error: "abgleich_aus" });
      return;
    }
    const steam = db
      .prepare("SELECT account_id AS steamId FROM presence_game_accounts WHERE user_id = ? AND platform = 'steam'")
      .get(userId) as { steamId: string } | undefined;
    if (!steam) {
      response.status(409).json({ error: "kein_steam_konto" });
      return;
    }
    const last = lastManualRefresh.get(userId) ?? 0;
    if (now() - last < MANUAL_REFRESH_MS) {
      response.status(429).json({ error: "zu_viele_versuche" });
      return;
    }
    lastManualRefresh.set(userId, now());
    await syncSteam(userId, steam.steamId);
    response.json(getMyLibrary(db, userId, true));
  });

  /** Kreis einer Abfrage: „dabei“ in der Runde, sonst im Event, sonst alle. Unsichtbares: null. */
  function circleFor(
    user: { id: string; role: string },
    item: { mainEventId?: string | null; gameEventId?: string | null }
  ): { scope: "round" | "event" | "all"; userIds: string[] | null } | null {
    let mainEventId = item.mainEventId ?? null;
    if (item.gameEventId) {
      const round = db.prepare("SELECT * FROM game_events WHERE id = ?").get(item.gameEventId) as
        | { main_event_id: string | null; deleted_at?: string | null }
        | undefined;
      if (!round || round.deleted_at) return null;
      mainEventId = round.main_event_id ?? null;
      if (mainEventId && !ctx.events.canSee(user, mainEventId)) return null;
      const joined = (
        db.prepare(
          `SELECT p.user_id AS userId FROM participations p JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
           WHERE p.event_id = ? AND p.status = 'joined'`
        ).all(item.gameEventId) as Array<{
          userId: string;
        }>
      ).map((row) => row.userId);
      if (joined.length > 0) return { scope: "round", userIds: joined };
    }
    if (mainEventId) {
      if (!ctx.events.canSee(user, mainEventId)) return null;
      const joined = (
        db
          .prepare(
            `SELECT p.user_id AS userId FROM main_event_participants p JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
             WHERE p.main_event_id = ? AND p.status = 'joined'`
          )
          .all(mainEventId) as Array<{ userId: string }>
      ).map((row) => row.userId);
      if (joined.length > 0) return { scope: "event", userIds: joined };
    }
    return { scope: "all", userIds: null };
  }

  // ---------- Seite „Spiele“: Besitz je Spiel und häufig besessene Spiele ----------

  /** Spiele, die außerhalb von Katalog und Runden auf der Seite „Spiele“ erscheinen dürfen. */
  const POPULAR_LIMIT = 40;
  /** Grenzen des Kerns je Beitrag: höchstens 300 Spiele, 50 Namen je Spiel. */
  const GAMES_LIMIT = 300;
  const OWNER_NAMES_LIMIT = 50;

  ctx.games?.provide(({ mainEventId, viewer, knownTitles }) => {
    // Kreis wie bei „Wer hat das Spiel?“: „dabei“ im Event, sonst alle. Der Kern gibt nur Events,
    // die der Betrachter sehen darf; trotzdem selbst prüfen.
    const circle = circleFor(viewer, { mainEventId });
    if (!circle) return null;
    const known = new Set(knownTitles.map((title) => normalizeLibraryTitle(title)));
    const minOwners = settings().gamesMinOwners ?? 2;
    const popular = popularTitles(db, { userIds: circle.userIds, minOwners, limit: POPULAR_LIMIT + known.size }).filter(
      (entry) => !known.has(normalizeLibraryTitle(entry.title))
    );
    const titles = [...knownTitles.slice(0, GAMES_LIMIT), ...popular.slice(0, POPULAR_LIMIT).map((entry) => entry.title)];
    const showNames = settings().showOwnerNames !== false;
    const results = queryOwnership(
      db,
      titles.map((title) => ({ title, userIds: circle.userIds })),
      settings().steamAliases
    );
    return {
      circleSize: libraryCircleSize(db, circle.userIds),
      games: results
        .filter((result) => result.owners.length > 0)
        .sort((a, b) => b.owners.length - a.owners.length)
        .slice(0, GAMES_LIMIT)
        .map((result) => ({
          title: result.title,
          steamAppId: result.steamAppId,
          ownerCount: result.owners.length,
          owners: showNames ? result.owners.slice(0, OWNER_NAMES_LIMIT).map((owner) => owner.name) : null
        }))
    };
  });

  router.post("/ownership", (request, response) => {
    const user = guard(request, response);
    if (!user) return;
    const parsed = ownershipRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "ungueltige_eingabe" });
      return;
    }
    const showNames = settings().showOwnerNames !== false;
    const circles = parsed.data.items.map((item) => circleFor(user, item));
    const queries: OwnershipQuery[] = parsed.data.items.map((item, index) => ({
      title: item.title,
      userIds: circles[index]?.userIds ?? null
    }));
    const results = queryOwnership(db, queries, settings().steamAliases);
    response.json({
      showNames,
      items: results.map((result, index) => {
        const circle = circles[index];
        if (!circle) {
          return { title: result.title, scope: null, steamAppId: null, ownerCount: 0, installedCount: 0, missingCount: 0, unknownCount: 0 };
        }
        return {
          title: result.title,
          scope: circle.scope,
          steamAppId: result.steamAppId,
          ownerCount: result.owners.length,
          installedCount: result.owners.filter((owner) => owner.installed).length,
          missingCount: result.missing.length,
          unknownCount: result.unknownCount,
          ...(showNames
            ? {
                owners: result.owners.map((owner) => ({
                  name: owner.name,
                  installed: owner.installed,
                  owned: owner.owned,
                  me: owner.userId === user.id
                })),
                missing: result.missing.map((entry) => ({ name: entry.name, me: entry.userId === user.id }))
              }
            : {})
        };
      })
    });
  });

  router.post("/agent/pair-code", (request, response) => {
    const userId = guardWrite(request, response);
    if (!userId) return;
    for (const [hash, entry] of pairCodes) if (entry.userId === userId) pairCodes.delete(hash);
    const code = newPairCode();
    const expiresAt = now() + PAIR_CODE_TTL_MS;
    pairCodes.set(hashKey(code), { userId, expiresAt });
    response.status(201).json({ code, expiresAt: new Date(expiresAt).toISOString() });
  });

  /** Ohne Anmeldung: Der Einmalcode ist der Nachweis. Er gilt genau einmal. */
  router.post("/agent/pair", (request, response) => {
    const t = now();
    if (t - pairFailures.windowStart >= 60_000) pairFailures = { windowStart: t, count: 0 };
    if (pairFailures.count >= PAIR_FAILURES_PER_MINUTE) {
      response.status(429).json({ error: "zu_viele_versuche" });
      return;
    }
    const raw = typeof request.body?.code === "string" ? normalizePairCode(request.body.code) : "";
    const hash = hashKey(raw);
    const entry = raw.length === 8 ? pairCodes.get(hash) : undefined;
    if (!entry || entry.expiresAt <= t) {
      if (entry) pairCodes.delete(hash);
      pairFailures.count += 1;
      response.status(400).json({ error: "code_ungueltig" });
      return;
    }
    pairCodes.delete(hash);
    const user = db
      .prepare("SELECT username, display_name AS displayName FROM users WHERE id = ? AND deleted_at IS NULL")
      .get(entry.userId) as { username: string; displayName: string | null } | undefined;
    if (!user) {
      response.status(400).json({ error: "code_ungueltig" });
      return;
    }
    const { key } = issueAgentKey(entry.userId);
    response.status(201).json({ key, username: user.username, displayName: user.displayName });
  });

  router.get("/agent/version", (request, response) => {
    if (!guardAgentRead(request, response)) return;
    response.json({ version: ctx.version, available: agentAvailable() });
  });

  router.get("/agent/download", (request, response) => {
    if (!guardAgentRead(request, response)) return;
    if (!agentAvailable()) {
      response.status(404).json({ error: "agent_nicht_vorhanden" });
      return;
    }
    response.download(agentPath, AGENT_INSTALLER_NAME, {
      headers: { "Content-Type": "application/vnd.microsoft.portable-executable" }
    });
  });
}
