/* @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import type { ModuleClientHost } from "@matchdesk/module-sdk";
import { createTestModule, type TestModule } from "@matchdesk/module-sdk/testing";
import createModule, { checkinUrl, relativePosition } from "./client";
import { register } from "./server";

const moduleDir = path.resolve(import.meta.dirname, "..");
const TEXT = JSON.parse(fs.readFileSync(path.join(moduleDir, "i18n", "de.json"), "utf8")) as Record<string, string>;

let mod: TestModule | undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root && container) {
    act(() => root!.unmount());
    container.remove();
  }
  root = undefined;
  container = undefined;
  await mod?.stop();
  mod = undefined;
});

/** Host, dessen api() echte Anfragen an das Testmodul schickt, angemeldet als `username`. */
function hostFor(module: TestModule, username: string): ModuleClientHost {
  return {
    id: "seats",
    version: "1.0.0",
    matchdeskApi: 1,
    React,
    locale: "de",
    t: (key, vars) => {
      let value = TEXT[key] ?? key;
      for (const [name, replacement] of Object.entries(vars ?? {})) value = value.replaceAll(`{${name}}`, String(replacement));
      return value;
    },
    api: async <T = unknown,>(url: string, init?: RequestInit): Promise<T> => {
      const method = (init?.method ?? "GET").toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
      let pending = request(module.app)[method](`/api/m/seats${url}`).set("x-test-user", username);
      if (init?.body) pending = pending.set("Content-Type", "application/json").send(String(init.body));
      const response = await pending;
      if (response.status >= 400) throw new Error(response.body?.error ?? "request_failed");
      return response.body as T;
    },
    onRealtime: () => () => undefined
  };
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`Zeitüberschreitung, Inhalt: ${container?.textContent}`);
}

async function render(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(element);
  });
  return container;
}

const button = (text: string) => {
  const found = [...(container?.querySelectorAll("button") ?? [])].find((element) => element.textContent?.includes(text));
  if (!found) throw new Error(`Knopf „${text}“ fehlt in: ${container?.textContent}`);
  return found;
};

async function setup() {
  mod = await createTestModule({ moduleDir, register });
  mod.addEvent({ id: "lan", name: "LAN Winter", status: "running" });
  mod.join("anna", "lan");
  return mod;
}

const anna = { id: "u-anna", username: "anna", role: "user" as const };

describe("Sitzplan-Oberfläche", () => {
  it("rechnet Klickpositionen relativ und baut den QR-Link mit Geheimnis im Hash", () => {
    expect(relativePosition(150, 75, { left: 100, top: 50, width: 200, height: 100 })).toEqual({ x: 0.25, y: 0.25 });
    expect(relativePosition(0, 999, { left: 100, top: 50, width: 200, height: 100 })).toEqual({ x: 0, y: 1 });
    expect(checkinUrl("abc", { origin: "https://lan.example", pathname: "/" })).toBe("https://lan.example/#mitmachen/seats/checkin/abc");
  });

  it("Teilnehmer wählt einen freien Platz auf dem Plan", async () => {
    const module = await setup();
    await request(module.app).post("/api/m/seats/events/lan/seats").set("x-test-user", "max").send({ x: 0.2, y: 0.3, label: "A1" }).expect(201);
    const { Page } = createModule(hostFor(module, "anna"));
    await render(<Page path="" subPath="" user={anna} permissions={["seats.view"]} />);
    await waitFor(() => Boolean(container?.textContent?.includes("Tippe auf einen freien")));
    const seat = container!.querySelector<HTMLButtonElement>('button[aria-label^="Platz A1"]');
    expect(seat?.style.left).toBe("20%");
    await act(async () => seat!.click());
    await act(async () => button("Diesen Platz nehmen").click());
    await waitFor(() => Boolean(container?.textContent?.includes("Dein Platz: A1")));
    // Keine Verwaltung für normale Teilnehmer.
    expect(container!.textContent).not.toContain("Check-in-QR-Code");
  });

  it("Check-in-Seite nach dem Scannen checkt mit einem Tipp ein", async () => {
    const module = await setup();
    const { token } = (await request(module.app).get("/api/m/seats/events/lan/checkin-token").set("x-test-user", "max").expect(200)).body;
    const { Page } = createModule(hostFor(module, "anna"));
    await render(<Page path="" subPath={`checkin/${token}`} user={anna} permissions={["seats.view"]} />);
    await waitFor(() => Boolean(container?.textContent?.includes("LAN Winter")));
    await act(async () => button("Jetzt einchecken").click());
    await waitFor(() => Boolean(container?.textContent?.includes("Du bist eingecheckt. Viel Spaß!")));
    const row = module.db.prepare("SELECT method FROM seats_checkins WHERE user_id = 'u-anna'").get();
    expect(row).toEqual({ method: "qr" });
  });

  it("ungültiger QR-Code zeigt einen verständlichen Hinweis", async () => {
    const module = await setup();
    const { Page } = createModule(hostFor(module, "anna"));
    await render(<Page path="" subPath={`checkin/${"x".repeat(43)}`} user={anna} permissions={["seats.view"]} />);
    await waitFor(() => Boolean(container?.textContent?.includes("nicht (mehr) gültig")));
  });

  it("Verwalter sieht QR-Code und Teilnehmerliste und checkt von Hand ein", async () => {
    const module = await setup();
    const { Page } = createModule(hostFor(module, "max"));
    await render(<Page path="" subPath="event/lan" user={{ id: "u-max", username: "max", role: "manager" }} permissions={["seats.view", "seats.manage"]} />);
    await waitFor(() => Boolean(container?.querySelector('svg[role="img"]')));
    expect(container!.textContent).toContain("Teilnehmer (0 von 1 eingecheckt)");
    await act(async () => button("Einchecken").click());
    await waitFor(() => Boolean(container?.textContent?.includes("Teilnehmer (1 von 1 eingecheckt)")));
  });

  it("Event-Karte zeigt den eigenen Platz", async () => {
    const module = await setup();
    const seat = (await request(module.app).post("/api/m/seats/events/lan/seats").set("x-test-user", "max").send({ x: 0.5, y: 0.5, label: "B2" }).expect(201))
      .body.seats[0];
    const { EventNotice } = createModule(hostFor(module, "anna"));
    if (!EventNotice) throw new Error("EventNotice fehlt");
    await render(<EventNotice user={anna} mainEventId="lan" myParticipation="joined" permissions={[]} />);
    await waitFor(() => Boolean(container?.textContent?.includes("Sitzplatz wählen")));
    await request(module.app).put("/api/m/seats/events/lan/my-seat").set("x-test-user", "anna").send({ seatId: seat.id }).expect(200);
    act(() => root!.unmount());
    root = createRoot(container!);
    await act(async () => root!.render(<EventNotice user={anna} mainEventId="lan" myParticipation="joined" permissions={[]} />));
    await waitFor(() => Boolean(container?.textContent?.includes("Dein Platz: B2")));
    expect(container!.querySelector("a")?.getAttribute("href")).toBe("#mitmachen/seats/event/lan");
  });
});
