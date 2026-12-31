import { describe, expect, it } from "vitest";
import { moduleManifestSchema } from "../src/manifest";

/** Dieselben Fälle wie im Kern (Matchdesk, src/server/modules/modules.test.ts). */
const entry = { path: "", label: "Demo", icon: "M4 4h16v16H4z", permission: "demo.view" };
const channels = [{ id: "demo", label: "Demo" }];

function messagesOf(extra: Record<string, unknown>) {
  const result = moduleManifestSchema.safeParse({
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    matchdeskApi: 1,
    permissions: [{ key: "demo.view", label: "Sehen" }],
    settings: { type: "object", properties: {} },
    menu: [entry],
    adminPage: true,
    ...extra
  });
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("Modulregeln M2 bis M7 im Manifest", () => {
  it("nimmt ein Manifest an, das alle Regeln einhält", () => {
    expect(messagesOf({})).toEqual([]);
    expect(messagesOf({ menu: [], channels })).toEqual([]);
    expect(messagesOf({ settings: undefined, adminPage: false })).toEqual([]);
  });

  it.each([
    ["M2", { menu: [entry, { ...entry, path: "zwei" }] }, "menu: Ein Modul darf höchstens einen Menüeintrag haben."],
    ["M3", { menu: [{ ...entry, permission: undefined }] }, "menu.0.permission: Menüpunkt braucht ein Recht aus `permissions`."],
    ["M4", { menu: [{ ...entry, icon: undefined }] }, "menu.0.icon: Menüpunkt braucht ein Icon."],
    ["M5", { channels }, "channels: Ein Modul mit Benachrichtigungskanal gehört ins Profil, nicht ins Menü."],
    ["M6", { settings: undefined, secrets: ["DEMO_TOKEN"], adminPage: false }, "adminPage: Zugangsdaten brauchen eine Admin-Seite."],
    ["M7", { adminPage: false }, "adminPage: Einstellungen brauchen eine Admin-Seite."]
  ])("%s", (_rule, extra, message) => {
    expect(messagesOf(extra)).toEqual([message]);
  });

  it.each([
    ["fremde Kennung", [{ id: "sms", label: "SMS" }]],
    ["doppelte Kennung", [...channels, ...channels]]
  ])("lehnt Kanäle ab: %s", (_name, list) => {
    expect(messagesOf({ menu: [], channels: list })).toHaveLength(1);
  });
});
