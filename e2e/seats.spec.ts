import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { devices, expect, type Page, test } from "@playwright/test";
import { buildModule } from "../packages/module-sdk/src/build";
import { freePort } from "./support/proxy";

/**
 * Sitzplan & Check-in von Anfang bis Ende gegen einen echten Matchdesk-Kern (MATCHDESK_DIR):
 * Raumplan hochladen → Plätze setzen → Eingangs-QR → Teilnehmerin checkt am Handy per Link ein →
 * wählt ihren Platz → Orga sieht den Check-in, Event-Karte zeigt den Platz.
 * Mit SCREENSHOT_DIR werden Bildschirmfotos für die Abnahme abgelegt.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const MATCHDESK_DIR = path.resolve(process.env.MATCHDESK_DIR ?? path.join(repoRoot, "../Matchdesk"));
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR;

let tempDir: string;
let matchdeskServer: http.Server;
let closeMatchdesk: () => Promise<void>;
let baseUrl: string;
const originalCwd = process.cwd();

async function shot(page: Page, name: string) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

async function login(page: Page, username: string) {
  await page.goto(`${baseUrl}/#login`);
  await page.getByLabel("Username oder E-Mail").fill(username);
  await page.getByRole("button", { name: "Code senden" }).click();
  await expect(page.getByText("Code wurde per E-Mail versendet.")).toBeVisible();
  await page.getByLabel("Einmalcode").fill("123456");
  const deviceName = page.getByLabel("Gerätename");
  if (await deviceName.isVisible()) await deviceName.fill("Browser");
  await page.getByRole("button", { name: "Einloggen" }).click();
  await page.goto(`${baseUrl}/#login/konto`);
  await expect(page.getByRole("region", { name: "Aktuelle Anmeldung" })).toContainText(username);
}

/** API-Aufruf aus der angemeldeten Seite heraus (mit CSRF-Token wie die App selbst). */
async function api<T>(page: Page, method: string, url: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, url, body }) => {
      const csrf = (await (await fetch("/api/auth/csrf", { credentials: "include" })).json()) as { token: string };
      const response = await fetch(url, {
        method,
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Matchdesk-CSRF": csrf.token },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
      return (text ? JSON.parse(text) : undefined) as T;
    },
    { method, url, body }
  ) as Promise<T>;
}

/** Ein einfacher Raumplan als PNG, im Browser gezeichnet. */
async function drawFloorPlan(page: Page, file: string) {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 700;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fdfaf3";
    ctx.fillRect(0, 0, 1200, 700);
    ctx.strokeStyle = "#333";
    ctx.lineWidth = 8;
    ctx.strokeRect(20, 20, 1160, 660);
    ctx.fillStyle = "#c8b38a";
    for (const [x, y] of [
      [150, 150],
      [150, 420],
      [650, 150],
      [650, 420]
    ]) {
      ctx.fillRect(x, y, 400, 110);
    }
    ctx.fillStyle = "#333";
    ctx.font = "bold 32px sans-serif";
    ctx.fillText("Eingang", 1030, 670);
    ctx.fillText("Bühne", 540, 60);
    return canvas.toDataURL("image/png");
  });
  fs.writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(MATCHDESK_DIR, "dist/index.html"))) throw new Error(`MATCHDESK_DIR: ${MATCHDESK_DIR}/dist fehlt. Erst bauen.`);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matchdesk-seats-e2e-"));
  const built = await buildModule(path.join(repoRoot, "modules/seats"), { outDir: path.join(tempDir, "packages") });
  const port = await freePort();
  Object.assign(process.env, {
    MATCHDESK_DB_PATH: path.join(tempDir, "matchdesk.sqlite"),
    MATCHDESK_MODULES_DIR: path.join(tempDir, "modules"),
    MATCHDESK_ADMIN_PHONE: "+491701234567",
    MATCHDESK_ADMIN_USERNAME: "hauptadmin",
    MATCHDESK_ADMIN_EMAIL: "hauptadmin@example.test",
    MATCHDESK_MAIL_MODE: "console",
    MATCHDESK_DEV_LOGIN_CODE: "123456"
  });
  delete process.env.MATCHDESK_STORAGE_BACKEND;
  delete process.env.MATCHDESK_VAPID_PUBLIC_KEY;
  delete process.env.MATCHDESK_VAPID_PRIVATE_KEY;
  process.chdir(MATCHDESK_DIR);
  const { bootstrapAdmin } = (await import(path.join(MATCHDESK_DIR, "src/server/db/bootstrap-admin.ts"))) as { bootstrapAdmin: () => Promise<unknown> };
  const { createMatchdeskApp } = (await import(path.join(MATCHDESK_DIR, "src/server/app.ts"))) as {
    createMatchdeskApp: () => Promise<{
      app: { listen: (port: number, host: string) => http.Server };
      modules: { installBundled: (buffer: Buffer, input: { settings: Record<string, unknown> }) => Promise<boolean> };
      close: () => Promise<void>;
    }>;
  };
  await bootstrapAdmin();
  const started = await createMatchdeskApp();
  closeMatchdesk = started.close;
  await started.modules.installBundled(fs.readFileSync(built.file), { settings: {} });
  matchdeskServer = started.app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => matchdeskServer.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  if (matchdeskServer) {
    const closed = new Promise<void>((resolve) => matchdeskServer.close(() => resolve()));
    matchdeskServer.closeAllConnections();
    await closed;
  }
  await closeMatchdesk?.();
  process.chdir(originalCwd);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Sitzplan anlegen, per Eingangs-QR einchecken und Platz wählen", async ({ browser, page }) => {
  await login(page, "hauptadmin");
  await api(page, "POST", "/api/admin/users", { username: "anna", email: "anna@example.test", role: "user" }).catch(async () => {
    // Ältere Kerne: Benutzer über die Oberfläche anlegen.
    await page.goto(`${baseUrl}/#admin`);
    const adminPanel = page.getByLabel("Adminbereich");
    await adminPanel.getByLabel("Username").fill("anna");
    await adminPanel.getByLabel("E-Mail").fill("anna@example.test");
    await adminPanel.getByRole("button", { name: "User anlegen" }).click();
  });
  const created = await api<{ mainEvent?: { id: string }; event?: { id: string }; id?: string }>(page, "POST", "/api/main-events", { name: "LAN Winter" });
  const eventId = created.mainEvent?.id ?? created.event?.id ?? created.id;
  if (!eventId) throw new Error(`Event-ID fehlt: ${JSON.stringify(created)}`);
  await api(page, "POST", `/api/main-events/${eventId}/start`, {});
  await api(page, "POST", `/api/main-events/${eventId}/participation`, { status: "joined" });

  // Orga: Raumplan hochladen und Plätze setzen.
  await page.goto(`${baseUrl}/#mitmachen/seats`);
  await expect(page.getByText("Check-in-QR-Code für den Eingang")).toBeVisible();
  const planFile = path.join(tempDir, "raumplan.png");
  await drawFloorPlan(page, planFile);
  await page.getByLabel("Raumplan hochladen (PNG, JPG, WebP)").setInputFiles(planFile);
  await expect(page.getByRole("img", { name: "Raumplan LAN Winter" })).toBeVisible();
  await page.getByRole("button", { name: "Plätze bearbeiten" }).click();
  const area = page.getByTestId("seats-area");
  const box = (await area.boundingBox())!;
  const seatButtons = page.locator('button[aria-label^="Platz "]');
  let placed = 0;
  for (const [fx, fy] of [
    [0.2, 0.18],
    [0.3, 0.18],
    [0.4, 0.18],
    [0.6, 0.18],
    [0.7, 0.18],
    [0.2, 0.75],
    [0.3, 0.75]
  ]) {
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    placed += 1;
    await expect(seatButtons).toHaveCount(placed);
  }
  await page.getByRole("button", { name: "Fertig" }).click();
  // Orga nimmt selbst Platz 1.
  await page.locator('button[aria-label^="Platz 1 "]').click();
  await page.getByRole("button", { name: "Diesen Platz nehmen" }).click();
  await expect(page.getByText("Dein Platz: 1", { exact: false }).first()).toBeVisible();
  await expect(page.locator('svg[aria-label="QR-Code zum Einchecken"]')).toBeVisible();
  await shot(page, "desktop-orga-plan");

  const { token } = await api<{ token: string }>(page, "GET", `/api/m/seats/events/${eventId}/checkin-token`);

  // Teilnehmerin am Handy: sagt zu, scannt den QR-Code (= öffnet den Link) und checkt ein.
  const phone = await browser.newContext({ ...devices["Pixel 7"], locale: "de-DE" });
  const anna = await phone.newPage();
  await login(anna, "anna");
  await api(anna, "POST", `/api/main-events/${eventId}/participation`, { status: "joined" });
  await anna.goto(`${baseUrl}/#mitmachen/seats/checkin/${token}`);
  await expect(anna.getByText("LAN Winter", { exact: true })).toBeVisible();
  await shot(anna, "handy-checkin-vorher");
  await anna.getByRole("button", { name: "Jetzt einchecken" }).click();
  await expect(anna.getByText("Du bist eingecheckt. Viel Spaß!")).toBeVisible();
  await shot(anna, "handy-checkin-fertig");

  // Platz wählen: Platz 1 ist belegt, Platz 3 frei.
  await anna.getByRole("link", { name: "Jetzt einen Platz wählen" }).click();
  await expect(anna.getByText("Tippe auf einen freien (grünen) Platz.", { exact: false })).toBeVisible();
  await anna.locator('button[aria-label^="Platz 3 "]').click();
  await anna.getByRole("button", { name: "Diesen Platz nehmen" }).click();
  await expect(anna.getByText("Dein Platz: 3", { exact: false }).first()).toBeVisible();
  await shot(anna, "handy-platz-gewaehlt");

  // Event-Karte zeigt Platz und Check-in.
  await anna.goto(`${baseUrl}/#main-events`);
  await expect(anna.getByRole("link", { name: "Dein Platz: 3 · Du bist eingecheckt" })).toBeVisible();
  await shot(anna, "handy-event-karte");

  // Orga sieht den Check-in in der Liste und auf dem Plan.
  await page.reload();
  await expect(page.getByText("Teilnehmer (1 von 2 eingecheckt)")).toBeVisible();
  await expect(page.getByText(/per QR eingecheckt/)).toBeVisible();
  await expect(page.locator('button[aria-label="Platz 3 · anna · eingecheckt"]')).toBeVisible();
  await shot(page, "desktop-orga-checkin");
  await phone.close();

  // Gast ohne Anmeldung scannt den Code: nach dem Login landet er wieder beim Check-in.
  // Das kann erst ein Kern mit Rücksprung nach der Anmeldung (Matchdesk#96); ältere Kerne prüfen wir hier nicht.
  if (!fs.existsSync(path.join(MATCHDESK_DIR, "src/client/navigation/return-after-login.ts"))) return;
  const guestContext = await browser.newContext({ ...devices["Pixel 7"], locale: "de-DE" });
  const guest = await guestContext.newPage();
  await guest.goto(`${baseUrl}/#mitmachen/seats/checkin/${token}`);
  await guest.locator("a.text-link", { hasText: "Zum Login" }).click();
  await guest.getByLabel("Username oder E-Mail").fill("hauptadmin");
  await guest.getByRole("button", { name: "Code senden" }).click();
  await guest.getByLabel("Einmalcode").fill("123456");
  const deviceName = guest.getByLabel("Gerätename");
  if (await deviceName.isVisible()) await deviceName.fill("Handy");
  await guest.getByRole("button", { name: "Einloggen" }).click();
  await expect(guest).toHaveURL(new RegExp(`#mitmachen/seats/checkin/${token}$`));
  await guest.getByRole("button", { name: "Jetzt einchecken" }).click();
  await expect(guest.getByText("Du bist eingecheckt. Viel Spaß!")).toBeVisible();
  await guestContext.close();
});
