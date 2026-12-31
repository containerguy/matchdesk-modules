import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestModule, type TestModule } from "@matchdesk/module-sdk/testing";
import { register } from "../src/server";
import { settings } from "../src/settings";

const moduleDir = path.resolve(import.meta.dirname, "..");
const SECRETS = { WHATSAPP_ACCESS_TOKEN: "token-geheim", WHATSAPP_APP_SECRET: "secret-geheim", WHATSAPP_VERIFY_TOKEN: "verify-geheim" };
const CONFIGURED = { phoneNumberId: "106540352242922", businessNumber: "+491711234567" };
let module: TestModule | undefined;

async function start(options: { settings?: Record<string, unknown>; secrets?: Record<string, string>; withoutRawBody?: boolean } = {}) {
  const warnings: string[] = [];
  module = await createTestModule({
    moduleDir,
    register: (ctx) => {
      ctx.log.warn = (...args) => void warnings.push(args.join(" "));
      return register(ctx);
    },
    ...options
  });
  return { mod: module, warnings };
}

afterEach(async () => {
  await module?.stop();
  module = undefined;
  vi.useRealTimers();
});

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

describe("Einstellungen", () => {
  it("haben die Vorgaben aus dem Bauplan", () => {
    expect(settings.parse({})).toEqual({
      phoneNumberId: "",
      businessNumber: "",
      apiVersion: "v27.0",
      templateName: "matchdesk_event_info",
      templateLanguages: "de,en",
      dailyLimit: 200,
      includeLink: true
    });
  });

  it("nehmen nur gültige Werte an", () => {
    const valid = (values: Record<string, unknown>) => settings.safeParse(values).success;
    expect(valid({ ...CONFIGURED, apiVersion: "v28.0", templateLanguages: "de, en_US" })).toBe(true);
    expect(valid({ businessNumber: "0171 1234567" })).toBe(false);
    expect(valid({ phoneNumberId: "+491711234567" })).toBe(false);
    // Version und Vorlagenname landen in URL und Payload.
    expect(valid({ apiVersion: "v27.0/../me" })).toBe(false);
    expect(valid({ templateName: "Event Info" })).toBe(false);
    expect(valid({ templateLanguages: "" })).toBe(false);
    expect(valid({ dailyLimit: 0 })).toBe(false);
  });
});

describe("Texte", () => {
  const read = (locale: string) => JSON.parse(fs.readFileSync(path.join(moduleDir, "i18n", `${locale}.json`), "utf8")) as Record<string, string>;

  it("gibt es vollständig auf Deutsch und Englisch, auch für jede fehlende Angabe", async () => {
    const de = read("de");
    expect(Object.keys(read("en")).sort()).toEqual(Object.keys(de).sort());

    const source = fs.readFileSync(path.join(moduleDir, "src", "client.tsx"), "utf8");
    for (const [, key] of source.matchAll(/\bt\("([^"]+)"/g)) expect(de).toHaveProperty([key]);

    const { mod } = await start();
    const { body } = await request(mod.app).get("/api/m/whatsapp/admin/status").set("x-test-user", "admin").expect(200);
    for (const key of body.missing) expect(de).toHaveProperty([`admin.missing.${key}`]);
  });
});

describe("Modul WhatsApp", () => {
  it("zeigt nur Admins, welche Angaben fehlen, und nie deren Werte", async () => {
    let { mod, warnings } = await start();
    await request(mod.app).get("/api/m/whatsapp/admin/status").expect(401);
    await request(mod.app).get("/api/m/whatsapp/admin/status").set("x-test-user", "anna").expect(403);
    const { body } = await request(mod.app).get("/api/m/whatsapp/admin/status").set("x-test-user", "admin").expect(200);
    expect(body).toEqual({ configured: false, missing: ["phoneNumberId", "businessNumber", ...Object.keys(SECRETS)], webhookSupported: true });
    expect(warnings).toEqual([expect.stringContaining("noch nicht eingerichtet")]);
    await mod.stop();

    ({ mod, warnings } = await start({ settings: CONFIGURED, secrets: SECRETS }));
    const ready = await request(mod.app).get("/api/m/whatsapp/admin/status").set("x-test-user", "admin").expect(200);
    expect(ready.body).toEqual({ configured: true, missing: [], webhookSupported: true });
    expect(ready.text).not.toMatch(/geheim|49171/);
    expect(warnings).toEqual([]);
  });

  it("warnt auf älteren Kernen ohne ctx.rawBody, startet aber", async () => {
    const { mod, warnings } = await start({ settings: CONFIGURED, secrets: SECRETS, withoutRawBody: true });
    expect(warnings).toEqual([expect.stringContaining("ctx.rawBody")]);
    const { body } = await request(mod.app).get("/api/m/whatsapp/admin/status").set("x-test-user", "admin").expect(200);
    expect(body).toEqual({ configured: true, missing: [], webhookSupported: false });
  });

  it("räumt altes Protokoll, alte Webhook-IDs und abgelaufene Codes weg", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { mod } = await start();
    const log = mod.db.prepare("INSERT INTO whatsapp_log (id, kind, status, created_at, updated_at) VALUES (?, 'event_info', 'sent', ?, ?)");
    log.run("alt", daysAgo(91), daysAgo(91));
    log.run("neu", daysAgo(89), daysAgo(89));
    const seen = mod.db.prepare("INSERT INTO whatsapp_webhook_seen (id, seen_at) VALUES (?, ?)");
    seen.run("alt", daysAgo(8));
    seen.run("neu", daysAgo(6));
    const code = mod.db.prepare("INSERT INTO whatsapp_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)");
    code.run("ALT", mod.userId("anna"), daysAgo(1));
    code.run("NEU", mod.userId("anna"), daysAgo(-1));

    vi.advanceTimersByTime(6 * 60 * 60 * 1000);
    expect(mod.db.prepare("SELECT id FROM whatsapp_log").pluck().all()).toEqual(["neu"]);
    expect(mod.db.prepare("SELECT id FROM whatsapp_webhook_seen").pluck().all()).toEqual(["neu"]);
    expect(mod.db.prepare("SELECT code FROM whatsapp_link_codes").pluck().all()).toEqual(["NEU"]);
  });

  it("löscht mit dem Konto auch Nummer und Codes, das Protokoll bleibt ohne Bezug", async () => {
    const { mod } = await start();
    const anna = mod.userId("anna");
    const now = daysAgo(0);
    const link = mod.db.prepare("INSERT INTO whatsapp_links (user_id, wa_id, consented_at, consent_text_version, created_at) VALUES (?, ?, ?, '1', ?)");
    link.run(anna, "491711234567", now, now);
    // Eine Nummer gehört höchstens einem Konto.
    expect(() => link.run(mod.userId("max"), "491711234567", now, now)).toThrow(/UNIQUE/);
    expect(mod.db.prepare("SELECT status FROM whatsapp_links").pluck().get()).toBe("active");
    mod.db.prepare("INSERT INTO whatsapp_link_codes (code, user_id, expires_at) VALUES ('ABCDEFGH', ?, ?)").run(anna, now);
    mod.db.prepare("INSERT INTO whatsapp_log (id, user_id, kind, status, created_at, updated_at) VALUES ('1', ?, 'event_info', 'sent', ?, ?)").run(anna, now, now);

    mod.db.prepare("DELETE FROM users WHERE id = ?").run(anna);
    expect(mod.db.prepare("SELECT COUNT(*) FROM whatsapp_links").pluck().get()).toBe(0);
    expect(mod.db.prepare("SELECT COUNT(*) FROM whatsapp_link_codes").pluck().get()).toBe(0);
    expect(mod.db.prepare("SELECT user_id FROM whatsapp_log").pluck().all()).toEqual([null]);
  });

  it("legt genau die Tabellen aus dem Manifest an und räumt sie beim Deinstallieren weg", async () => {
    const { mod } = await start();
    const tables = () => mod.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'whatsapp\\_%' ESCAPE '\\' ORDER BY name").pluck().all();
    expect(tables()).toEqual([...mod.manifest.tables].sort());
    mod.db.exec(fs.readFileSync(path.join(moduleDir, "uninstall.sql"), "utf8"));
    expect(tables()).toEqual([]);
  });
});
