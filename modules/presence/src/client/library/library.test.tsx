/* @vitest-environment jsdom */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { requestJson } from "../api/request";
import { I18nProvider } from "../test-support";
import { GameOwners } from "./GameOwners";
import { LibrarySection } from "./LibrarySection";
import { clearOwnershipCache } from "./ownership-loader";

vi.mock("../api/request", () => ({ requestJson: vi.fn() }));
const requestJsonMock = vi.mocked(requestJson);

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider locale="de">{node}</I18nProvider>);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  requestJsonMock.mockReset();
  clearOwnershipCache();
});

describe("GameOwners", () => {
  it("fragt mehrere Runden gesammelt ab und zeigt Besitzer, Fehlende und Installierte", async () => {
    requestJsonMock.mockResolvedValue({
      showNames: true,
      items: [
        {
          title: "Counter-Strike 2",
          scope: "round",
          steamAppId: "730",
          ownerCount: 2,
          installedCount: 1,
          missingCount: 1,
          unknownCount: 1,
          owners: [
            { name: "Anna", installed: true, owned: true, me: false },
            { name: "René", installed: false, owned: true, me: true }
          ],
          missing: [{ name: "Ben", me: false }]
        },
        { title: "Tetris", scope: "all", steamAppId: null, ownerCount: 0, installedCount: 0, missingCount: 0, unknownCount: 0, owners: [], missing: [] }
      ]
    });
    const view = await render(
      <>
        <GameOwners userId="u1" gameTitle="Counter-Strike 2" mainEventId="lan" gameEventId="r1" joinedCount={4} />
        <GameOwners userId="u1" gameTitle="Tetris" mainEventId={null} gameEventId={null} joinedCount={null} />
      </>
    );
    expect(requestJsonMock).toHaveBeenCalledTimes(1);
    expect(requestJsonMock).toHaveBeenCalledWith("/api/m/presence/ownership", {
      method: "POST",
      body: JSON.stringify({
        items: [
          { title: "Counter-Strike 2", mainEventId: "lan", gameEventId: "r1" },
          { title: "Tetris", mainEventId: null, gameEventId: null }
        ]
      })
    });
    const lines = Array.from(view.querySelectorAll('[data-testid="presence-owners"]')).map((el) => el.textContent);
    expect(lines).toEqual([
      "2 von 4 in der Runde haben das Spiel: Anna, du · fehlt: Ben · davon 1 installiert · 1 ohne Bibliothek"
    ]);
  });

  it("zeigt nur die Anzahl, wenn Namen ausgeschaltet sind, und kürzt lange Listen", async () => {
    requestJsonMock.mockResolvedValue({
      showNames: false,
      items: [{ title: "Valheim", scope: "all", steamAppId: "892970", ownerCount: 7, installedCount: 0, missingCount: 0, unknownCount: 0 }]
    });
    const view = await render(<GameOwners userId="u1" gameTitle="Valheim" mainEventId={null} gameEventId={null} joinedCount={null} />);
    expect(view.textContent).toBe("7 haben das Spiel");
  });

  it("bleibt still, wenn die Abfrage scheitert", async () => {
    requestJsonMock.mockRejectedValue(new Error("modul_inaktiv"));
    const view = await render(<GameOwners userId="u1" gameTitle="Valheim" mainEventId={null} gameEventId={null} joinedCount={null} />);
    expect(view.textContent).toBe("");
  });
});

describe("LibrarySection", () => {
  const base = {
    optedOut: false,
    apiConfigured: true,
    steamLinked: true,
    steam: { status: "private", gameCount: null, fetchedAt: "2026-12-27T19:00:00Z", error: null },
    installed: { count: null, reportedAt: null }
  };

  it("erklärt ein privates Steam-Profil und kann den Abgleich ausschalten", async () => {
    requestJsonMock.mockResolvedValueOnce(base);
    const view = await render(<LibrarySection />);
    expect(view.textContent).toContain("Spieldetails");
    expect(view.querySelector('a[href="https://steamcommunity.com/my/edit/settings"]')).not.toBeNull();

    requestJsonMock.mockResolvedValueOnce({ ...base, optedOut: true, steam: { status: null, gameCount: null, fetchedAt: null, error: null } });
    const off = Array.from(view.querySelectorAll("button")).find((el) => el.textContent === "Abgleich ausschalten")!;
    await act(async () => off.click());
    expect(requestJsonMock).toHaveBeenLastCalledWith("/api/m/presence/library/me", { method: "PUT", body: JSON.stringify({ optedOut: true }) });
    expect(view.textContent).toContain("Der Abgleich ist ausgeschaltet");
    expect(view.textContent).toContain("Abgleich wieder einschalten");
  });

  it("sagt, wenn der Admin den Steam-Schlüssel noch nicht hinterlegt hat", async () => {
    requestJsonMock.mockResolvedValueOnce({ ...base, apiConfigured: false });
    const view = await render(<LibrarySection />);
    expect(view.textContent).toContain("Steam-Web-API-Schlüssel");
    expect(Array.from(view.querySelectorAll("button")).some((el) => el.textContent === "Jetzt neu lesen")).toBe(false);
  });

  it("übersetzt Fehlercodes beim Neu-Lesen", async () => {
    requestJsonMock.mockResolvedValueOnce({ ...base, steam: { status: "ok", gameCount: 12, fetchedAt: "2026-12-27T19:00:00Z", error: null } });
    const view = await render(<LibrarySection />);
    expect(view.textContent).toContain("12 Spiele");
    requestJsonMock.mockRejectedValueOnce(new Error("zu_viele_versuche"));
    const refresh = Array.from(view.querySelectorAll("button")).find((el) => el.textContent === "Jetzt neu lesen")!;
    await act(async () => refresh.click());
    expect(view.textContent).toContain("Bitte zwei Minuten warten");
  });
});
