/* @vitest-environment jsdom */
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import type { ModuleClientHost } from "@matchdesk/module-sdk";
import createModule from "./client";
import deCatalog from "../i18n/de.json";
import manifest from "../module.json";

const CATALOG = deCatalog as Record<string, string>;
const requested: string[] = [];
const host: ModuleClientHost = {
  id: "tournaments",
  version: "1.1.0",
  matchdeskApi: 1,
  React,
  locale: "de",
  t: (key) => CATALOG[key] ?? key,
  api: (path: string) => {
    requested.push(path);
    return new Promise<never>(() => undefined);
  },
  onRealtime: () => () => undefined
};
const user = { id: "u1", username: "anna", displayName: null, role: "user" as const };

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  requested.length = 0;
});

async function open(subPath: string) {
  const Page = createModule(host).Page!;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Page path="" subPath={subPath} user={user} permissions={["tournaments.view"]} />);
  });
  return container;
}

const tabs = (element: HTMLElement) =>
  [...element.querySelectorAll<HTMLAnchorElement>(".tab-strip a")].map((link) => [
    link.textContent,
    link.getAttribute("href"),
    link.getAttribute("aria-current")
  ]);

describe("Turniere: ein Menüpunkt, zwei Ansichten", () => {
  it("führt vom Menüpunkt über Reiter zu den Ergebnissen", async () => {
    expect(manifest.menu.map((entry) => entry.path)).toEqual([""]);
    expect(tabs(await open(""))).toEqual([
      ["Turniere", "#mitmachen/tournaments", "page"],
      ["Ergebnisse", "#mitmachen/tournaments/rueckblick", null]
    ]);
  });

  it("öffnet bestehende Links auf den Rückblick eines Events weiter", async () => {
    const element = await open("rueckblick/event-1");
    expect(tabs(element)[1]?.[2]).toBe("page");
    expect(requested).toContain("/events/event-1/review");
  });

  it("zeigt in einem Turnier keine Reiter, dort führt „Alle Turniere“ zurück", async () => {
    expect(tabs(await open("t/t1"))).toEqual([]);
  });
});
