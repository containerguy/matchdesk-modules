import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createTestModule, type TestModule } from "@matchdesk/module-sdk/testing";
import { register, type PresenceOptions } from "../src/server";
import { normalizeLibraryTitle, parseSteamAliases } from "../src/server/library";

const moduleDir = path.resolve(import.meta.dirname, "..");
const base = "/api/m/presence";
let mod: TestModule | undefined;

const STEAM_IDS: Record<string, string> = {
  anna: "76561198000000001",
  ben: "76561198000000002",
  carla: "76561198000000003"
};

type FakeLibrary = Record<string, Array<{ appid: number; name: string }> | "private" | 403>;

/** Steam Web API zum Nachspielen: Bibliothek je SteamID, zählt Aufrufe, merkt sich die URLs. */
function fakeSteam(libraries: FakeLibrary) {
  const calls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url);
    const library = libraries[url.searchParams.get("steamid") ?? ""];
    if (library === 403) return new Response("Forbidden", { status: 403 });
    if (library === "private" || !library) return Response.json({ response: {} });
    return Response.json({ response: { game_count: library.length, games: library.map((game) => ({ ...game, playtime_forever: 5 })) } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function start(options: PresenceOptions & { secrets?: Record<string, string>; settings?: Record<string, unknown> } = {}) {
  const { secrets, settings, ...presenceOptions } = options;
  mod = await createTestModule({
    moduleDir,
    register: (ctx) => register(ctx, { agentPath: "", ...presenceOptions }),
    secrets: secrets ?? { STEAM_WEB_API_KEY: "geheim-123" },
    settings,
    users: [
      { username: "anna", displayName: "Anna" },
      { username: "ben", displayName: "Ben" },
      { username: "carla", displayName: "Carla" },
      { username: "dora", displayName: "Dora" }
    ]
  });
  return mod;
}

afterEach(async () => {
  await mod?.stop();
  mod = undefined;
});

const as = (username: string) => ({
  get: (url: string) => request(mod!.app).get(`${base}${url}`).set("x-test-user", username),
  post: (url: string, body: unknown = {}) => request(mod!.app).post(`${base}${url}`).set("x-test-user", username).send(body as object),
  put: (url: string, body: unknown = {}) => request(mod!.app).put(`${base}${url}`).set("x-test-user", username).send(body as object)
});

async function linkSteam(username: string) {
  await as(username).put("/accounts/me", { steam: STEAM_IDS[username] }).expect(200);
  // Der Abruf läuft im Hintergrund an; warten, bis er durch ist.
  for (let i = 0; i < 50; i += 1) {
    const { body } = await as(username).get("/library/me");
    if (body.steam.status) return body;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Steam-Abruf kam nicht an");
}

async function ownership(username: string, items: Array<{ title: string; mainEventId?: string; gameEventId?: string }>) {
  const { body } = await as(username).post("/ownership", { items }).expect(200);
  return body;
}

describe("Wer hat das Spiel?", () => {
  it("normalisiert Titel und liest App-ID-Zuordnungen", () => {
    expect(normalizeLibraryTitle("Counter-Strike® 2")).toBe(normalizeLibraryTitle("counter strike 2"));
    expect(normalizeLibraryTitle("Die Siedler™ & Co")).toBe("diesiedlerandco");
    expect(normalizeLibraryTitle("Ökö")).toBe("oko");
    expect([...parseSteamAliases("CS2=730; AoE2 = 813780\nkaputt; =5")]).toEqual([
      ["cs2", "730"],
      ["aoe2", "813780"]
    ]);
  });

  it("liest Steam-Bibliotheken nach dem Verknüpfen und zeigt, wer ein Spiel besitzt", async () => {
    const steam = fakeSteam({
      [STEAM_IDS.anna]: [
        { appid: 730, name: "Counter-Strike 2" },
        { appid: 892970, name: "Valheim" }
      ],
      [STEAM_IDS.ben]: [{ appid: 730, name: "Counter-Strike 2" }],
      [STEAM_IDS.carla]: "private"
    });
    await start({ fetch: steam.fetchImpl });

    expect((await linkSteam("anna")).steam).toMatchObject({ status: "ok", gameCount: 2 });
    await linkSteam("ben");
    expect((await linkSteam("carla")).steam).toMatchObject({ status: "private", gameCount: null });
    expect(steam.calls.every((url) => url.hostname === "api.steampowered.com" && url.searchParams.get("key") === "geheim-123")).toBe(true);

    const body = await ownership("dora", [{ title: "Counter-Strike® 2" }, { title: "Valheim" }, { title: "Tetris" }]);
    expect(body.showNames).toBe(true);
    expect(body.items[0]).toMatchObject({
      scope: "all",
      steamAppId: "730",
      ownerCount: 2,
      owners: [
        { name: "Anna", owned: true, installed: false, me: false },
        { name: "Ben", owned: true, installed: false, me: false }
      ]
    });
    expect(body.items[1]).toMatchObject({ ownerCount: 1, owners: [{ name: "Anna" }] });
    expect(body.items[2]).toMatchObject({ ownerCount: 0, steamAppId: null, owners: [] });
    // Der Schlüssel taucht nirgends in Antworten auf.
    expect(JSON.stringify(body)).not.toContain("geheim");
  });

  it("zählt in einer Runde nur, wer dabei ist, und nennt, wem das Spiel fehlt", async () => {
    const steam = fakeSteam({
      [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }],
      [STEAM_IDS.ben]: [{ appid: 570, name: "Dota 2" }],
      [STEAM_IDS.carla]: [{ appid: 730, name: "Counter-Strike 2" }]
    });
    await start({ fetch: steam.fetchImpl });
    for (const name of ["anna", "ben", "carla"]) await linkSteam(name);
    mod!.addEvent({ id: "lan", name: "LAN", status: "running" });
    mod!.db.prepare("INSERT INTO game_events (id, game_title, main_event_id) VALUES ('r1', 'Counter-Strike 2', 'lan')").run();
    for (const [index, name] of ["anna", "ben", "dora"].entries()) {
      mod!.db
        .prepare("INSERT INTO participations (id, event_id, user_id, status) VALUES (?, 'r1', ?, 'joined')")
        .run(`p${index}`, mod!.userId(name));
    }

    const body = await ownership("ben", [{ title: "Counter-Strike 2", gameEventId: "r1", mainEventId: "lan" }]);
    expect(body.items[0]).toMatchObject({
      scope: "round",
      ownerCount: 1,
      owners: [{ name: "Anna" }],
      missingCount: 1,
      missing: [{ name: "Ben", me: true }],
      unknownCount: 1
    });
  });

  it("zählt im Event nur die Teilnehmer und verrät nichts über unsichtbare private Events", async () => {
    const steam = fakeSteam({
      [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }],
      [STEAM_IDS.ben]: [{ appid: 730, name: "Counter-Strike 2" }]
    });
    await start({ fetch: steam.fetchImpl });
    await linkSteam("anna");
    await linkSteam("ben");
    mod!.addEvent({ id: "lan", name: "LAN" });
    mod!.join("anna", "lan");
    mod!.addEvent({ id: "geheim", name: "Privat", visibility: "private" });
    mod!.join("ben", "geheim");
    mod!.db.prepare("INSERT INTO game_events (id, game_title, main_event_id) VALUES ('r2', 'Counter-Strike 2', 'geheim')").run();

    const body = await ownership("dora", [
      { title: "Counter-Strike 2", mainEventId: "lan" },
      { title: "Counter-Strike 2", mainEventId: "geheim" },
      { title: "Counter-Strike 2", gameEventId: "r2" }
    ]);
    expect(body.items[0]).toMatchObject({ scope: "event", ownerCount: 1, owners: [{ name: "Anna" }] });
    expect(body.items[1]).toEqual({
      title: "Counter-Strike 2",
      scope: null,
      steamAppId: null,
      ownerCount: 0,
      installedCount: 0,
      missingCount: 0,
      unknownCount: 0
    });
    expect(body.items[2]).toMatchObject({ scope: null, ownerCount: 0 });
  });

  it("nimmt installierte Spiele vom Agenten an und markiert sie", async () => {
    await start({ secrets: {} });
    const { body: code } = await as("anna").post("/agent/pair-code").expect(201);
    const { body: paired } = await request(mod!.app).post(`${base}/agent/pair`).send({ code: code.code }).expect(201);
    await request(mod!.app)
      .put(`${base}/agent/installed`)
      .set("Authorization", `Bearer ${paired.key}`)
      .send({
        installed: [
          { title: "Counter-Strike 2", launcher: "steam", appId: "730", dir: "C:\\Spiele\\cs2" },
          { title: "Battlefield 2042", launcher: "ea" },
          { title: "", launcher: "gog" },
          "kaputt"
        ]
      })
      .expect(200, { stored: true });
    await request(mod!.app).put(`${base}/agent/installed`).send({ installed: [] }).expect(401);

    const library = await as("anna").get("/library/me").expect(200);
    expect(library.body).toMatchObject({ apiConfigured: false, installed: { count: 2 } });
    const stored = mod!.db.prepare("SELECT * FROM presence_library_games").all();
    expect(JSON.stringify(stored)).not.toContain("Spiele");

    const body = await ownership("ben", [{ title: "Battlefield 2042" }, { title: "Counter-Strike 2" }]);
    expect(body.items[0]).toMatchObject({ ownerCount: 1, installedCount: 1, owners: [{ name: "Anna", installed: true, owned: false }] });
    expect(body.items[1]).toMatchObject({ steamAppId: null, ownerCount: 1 });
  });

  it("findet Spiele über App-ID-Zuordnungen, wenn der Titel bei Steam anders heißt", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 813780, name: "Age of Empires II: Definitive Edition" }] });
    await start({ fetch: steam.fetchImpl, settings: { steamAliases: "AoE2=813780" } });
    await linkSteam("anna");
    const body = await ownership("ben", [{ title: "AoE 2" }]);
    expect(body.items[0]).toMatchObject({ steamAppId: "813780", ownerCount: 1 });
  });

  it("zeigt nur Anzahlen, wenn Namen ausgeschaltet sind", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    await start({ fetch: steam.fetchImpl, settings: { showOwnerNames: false } });
    await linkSteam("anna");
    const body = await ownership("ben", [{ title: "Counter-Strike 2" }]);
    expect(body.showNames).toBe(false);
    expect(body.items[0].ownerCount).toBe(1);
    expect(body.items[0].owners).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("Anna");
  });

  it("Abgleich aus: Bibliothek wird gelöscht, nicht mehr gelesen und nicht mehr gezählt", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    let clock = Date.parse("2026-12-27T20:00:00Z");
    await start({ fetch: steam.fetchImpl, now: () => clock });
    await linkSteam("anna");
    const off = await as("anna").put("/library/me", { optedOut: true }).expect(200);
    expect(off.body).toMatchObject({ optedOut: true, steam: { status: null } });
    expect(mod!.db.prepare("SELECT COUNT(*) AS n FROM presence_library_games").get()).toEqual({ n: 0 });
    expect((await ownership("ben", [{ title: "Counter-Strike 2" }])).items[0].ownerCount).toBe(0);

    const callsBefore = steam.calls.length;
    await as("anna").post("/library/me/refresh").expect(409);
    await as("anna").put("/accounts/me", { steam: STEAM_IDS.anna }).expect(200);
    expect(steam.calls.length).toBe(callsBefore);

    await as("anna").put("/agent/installed", { installed: [{ title: "Valheim", launcher: "steam", appId: "892970" }] }).expect(200, { stored: false });
    clock += 3 * 60_000;
    const on = await as("anna").put("/library/me", { optedOut: false }).expect(200);
    expect(on.body.optedOut).toBe(false);
    await linkSteam("anna");
    expect((await ownership("ben", [{ title: "Counter-Strike 2" }])).items[0].ownerCount).toBe(1);
  });

  it("Steam-Konto entfernt: Steam-Teil der Bibliothek ist weg", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    await start({ fetch: steam.fetchImpl });
    await linkSteam("anna");
    await as("anna").put("/accounts/me", { steam: null }).expect(200);
    expect((await ownership("ben", [{ title: "Counter-Strike 2" }])).items[0].ownerCount).toBe(0);
  });

  it("meldet einen ungültigen Schlüssel, ohne alte Daten zu verlieren, und begrenzt Neu-Lesen", async () => {
    const libraries: FakeLibrary = { [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] };
    const steam = fakeSteam(libraries);
    let clock = Date.parse("2026-12-27T20:00:00Z");
    await start({ fetch: steam.fetchImpl, now: () => clock });
    await linkSteam("anna");
    libraries[STEAM_IDS.anna] = 403;
    clock += 3 * 60_000;
    const refreshed = await as("anna").post("/library/me/refresh").expect(200);
    expect(refreshed.body.steam).toMatchObject({ status: "error", error: "api_key_ungueltig", gameCount: 1 });
    expect((await ownership("ben", [{ title: "Counter-Strike 2" }])).items[0].ownerCount).toBe(1);
    await as("anna").post("/library/me/refresh").expect(429);
  });

  it("ohne Schlüssel liest der Server Steam nie und sagt das im Profil", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    await start({ fetch: steam.fetchImpl, secrets: {} });
    await as("anna").put("/accounts/me", { steam: STEAM_IDS.anna }).expect(200);
    const { body } = await as("anna").get("/library/me").expect(200);
    expect(body).toMatchObject({ apiConfigured: false, steamLinked: true, steam: { status: null } });
    await as("anna").post("/library/me/refresh").expect(409);
    expect(steam.calls).toHaveLength(0);
  });

  it("braucht eine Anmeldung und prüft Eingaben", async () => {
    await start();
    await request(mod!.app).post(`${base}/ownership`).send({ items: [] }).expect(401);
    await request(mod!.app).get(`${base}/library/me`).expect(401);
    await as("anna").post("/ownership", { items: Array.from({ length: 61 }, () => ({ title: "x" })) }).expect(400);
    await as("anna").put("/library/me", { optedOut: "ja" }).expect(400);
  });
  it("Kontowechsel im Sekundentakt löst höchstens einen Steam-Abruf alle 2 Minuten aus", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    await start({ fetch: steam.fetchImpl });
    await linkSteam("anna");
    for (let i = 0; i < 5; i += 1) {
      await as("anna").put("/accounts/me", { steam: STEAM_IDS.ben }).expect(200);
      await as("anna").put("/accounts/me", { steam: STEAM_IDS.anna }).expect(200);
      await as("anna").put("/library/me", { optedOut: true }).expect(200);
      await as("anna").put("/library/me", { optedOut: false }).expect(200);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(steam.calls).toHaveLength(1);
  });

  it("Agent-Meldungen können einen Titel nicht auf die App-ID eines anderen Spiels umbiegen", async () => {
    const steam = fakeSteam({ [STEAM_IDS.anna]: [{ appid: 730, name: "Counter-Strike 2" }] });
    await start({ fetch: steam.fetchImpl });
    await linkSteam("anna");
    await as("ben").put("/agent/installed", { installed: [{ title: "Valorant", launcher: "steam", appId: "730" }] }).expect(200);
    const body = await ownership("carla", [{ title: "Valorant" }]);
    expect(body.items[0]).toMatchObject({ steamAppId: null, ownerCount: 1, owners: [{ name: "Ben" }] });
  });

  it("räumt die Bibliothek gelöschter Benutzer weg", async () => {
    await start({ secrets: {} });
    await as("anna").put("/agent/installed", { installed: [{ title: "Valheim", launcher: "steam" }] }).expect(200);
    mod!.db.prepare("UPDATE users SET deleted_at = ? WHERE username = 'anna'").run(new Date().toISOString());
    const { purgeDeletedUsers } = await import("../src/server/library");
    purgeDeletedUsers(mod!.db);
    expect(mod!.db.prepare("SELECT COUNT(*) AS n FROM presence_library_games").get()).toEqual({ n: 0 });
    expect(mod!.db.prepare("SELECT COUNT(*) AS n FROM presence_library_status").get()).toEqual({ n: 0 });
  });

  describe("Seite „Spiele“ (ctx.games.provide)", () => {
    const viewer = (username: string) => ({ id: mod!.userId(username), role: "user" });

    async function setup(settings?: Record<string, unknown>) {
      const steam = fakeSteam({
        [STEAM_IDS.anna]: [
          { appid: 730, name: "Counter-Strike 2" },
          { appid: 526870, name: "Satisfactory" },
          { appid: 892970, name: "Valheim" }
        ],
        [STEAM_IDS.ben]: [
          { appid: 730, name: "Counter-Strike 2" },
          { appid: 526870, name: "Satisfactory" }
        ],
        [STEAM_IDS.carla]: [{ appid: 892970, name: "Valheim" }]
      });
      await start({ fetch: steam.fetchImpl, settings });
      for (const name of ["anna", "ben", "carla"]) await linkSteam(name);
    }

    it("meldet Besitz bekannter Spiele und häufig besessene weitere Spiele", async () => {
      await setup();
      const result = (await mod!.games({ viewer: viewer("dora"), knownTitles: ["Counter-Strike® 2", "Tetris"] })) as {
        circleSize: number;
        games: Array<{ title: string; ownerCount: number; owners: string[] | null; steamAppId: string | null }>;
      };
      expect(result.circleSize).toBe(3);
      // Tetris besitzt niemand: fehlt. Valheim (2) und Satisfactory (2) kommen dazu, CS2 nicht doppelt.
      expect(result.games).toEqual([
        { title: "Counter-Strike® 2", steamAppId: "730", ownerCount: 2, owners: ["Anna", "Ben"] },
        expect.objectContaining({ title: "Satisfactory", ownerCount: 2, owners: ["Anna", "Ben"] }),
        expect.objectContaining({ title: "Valheim", ownerCount: 2, owners: ["Anna", "Carla"] })
      ]);
    });

    it("zählt im Event nur Teilnehmer, achtet auf Schwelle und Namen-Einstellung", async () => {
      await setup({ gamesMinOwners: 2, showOwnerNames: false });
      mod!.addEvent({ id: "lan", name: "LAN" });
      mod!.join("anna", "lan");
      mod!.join("carla", "lan");
      const result = (await mod!.games({ mainEventId: "lan", viewer: viewer("dora"), knownTitles: [] })) as {
        circleSize: number;
        games: Array<{ title: string; ownerCount: number; owners: string[] | null }>;
      };
      expect(result.circleSize).toBe(2);
      expect(result.games).toEqual([expect.objectContaining({ title: "Valheim", ownerCount: 2, owners: null })]);
      expect(JSON.stringify(result)).not.toContain("Anna");
    });

    it("nimmt weitere Spiele nur aus Steam-Daten, nicht aus Agent-Meldungen", async () => {
      await setup();
      for (const name of ["anna", "ben"]) {
        mod!.db
          .prepare(
            "INSERT INTO presence_library_games (user_id, source, launcher, app_id, title, title_norm) VALUES (?, 'installed', 'other', '', 'Fake Spam', 'fakespam')"
          )
          .run(mod!.userId(name));
      }
      const result = (await mod!.games({ viewer: viewer("dora"), knownTitles: [] })) as { games: Array<{ title: string }> };
      expect(result.games.map((game) => game.title)).not.toContain("Fake Spam");
      // Steht das Spiel im Katalog, zählt der Agent als Besitz.
      const known = (await mod!.games({ viewer: viewer("dora"), knownTitles: ["Fake Spam"] })) as {
        games: Array<{ title: string; ownerCount: number }>;
      };
      expect(known.games).toContainEqual(expect.objectContaining({ title: "Fake Spam", ownerCount: 2 }));
    });

    it("0 schaltet weitere Spiele ab, private Events bleiben unsichtbar", async () => {
      await setup({ gamesMinOwners: 0 });
      expect(((await mod!.games({ viewer: viewer("dora"), knownTitles: [] })) as { games: unknown[] }).games).toEqual([]);
      mod!.addEvent({ id: "geheim", name: "Privat", visibility: "private" });
      mod!.join("anna", "geheim");
      expect(await mod!.games({ mainEventId: "geheim", viewer: viewer("dora"), knownTitles: ["Valheim"] })).toBeNull();
    });
  });
});
