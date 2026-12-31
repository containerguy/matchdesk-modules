# matchdesk-modules

Offizielle Modul-Quelle für [Matchdesk](https://github.com/containerguy/Matchdesk) (Mitspielzentrale).
Hier liegen das Modul-SDK, die offiziellen Module und die Index-Datei `matchdesk-source.json`,
aus der Matchdesk unter **Admin › Module** Module anzeigt, installiert und Updates empfiehlt.

```
packages/module-sdk/   @matchdesk/module-sdk: Typen, Build-Werkzeug, Testhilfe, CLI
modules/<id>/          ein Ordner pro Modul (Beispiel: modules/hallo)
matchdesk-source.json  Index aller veröffentlichten Versionen mit Prüfsumme (wird von der Pipeline gepflegt)
```

## Schnellstart

```bash
npm ci
npm test            # alle Tests (SDK und Module)
npm run typecheck
npm run build       # baut alle Module nach dist/<id>-<version>.tgz (+ .sha256)
npm run matchdesk-module -- build modules/hallo
```

Node 22 oder neuer.

## Aufbau eines Moduls

```
modules/<id>/
  package.json        name, version (die Modulversion), Abhängigkeiten
  module.json         Manifest ohne version und matchdeskApi
  src/server.ts       export function register(ctx: ModuleContext) { ... }
  src/client.tsx      export default function (host) { return { Page, Admin }; }
  src/settings.ts     export const settings = z.object({ ... })   (optional)
  migrations/         0001_beschreibung.sql, 0002_... (nur Tabellen mit Präfix <id>_)
  uninstall.sql       entfernt alle <id>_-Tabellen (Pflicht, sobald es Tabellen gibt)
  i18n/de.json, en.json
  assets/             statische Dateien (optional)
  test/               Vitest-Tests mit createTestModule
```

Regeln, die Build und Kern prüfen:

- Modul-ID: `[a-z][a-z0-9]{1,31}`, keine Unterstriche. Tabellen heißen `<id>_…`, Rechte `<id>.…`.
- Der Server wird mit allen Abhängigkeiten zu einer Datei `server.mjs` gebündelt, nur `node:*` bleibt extern.
  Native Addons (`.node`) sind nicht erlaubt; für die Datenbank nimmt das Modul `ctx.db`.
- Der Client bekommt React vom Kern (`react`, `react/jsx-runtime`, `react-dom` werden ersetzt).
  `react-dom/client` ist verboten, Module rendern nicht selbst.
- Einstellungen stehen entweder in `src/settings.ts` (zod, wird zum JSON-Schema) oder als JSON-Schema in
  `module.json`, nicht beides. Matchdesk baut daraus das Formular unter Admin › Module.
- Geheimnisse (`secrets` im Manifest) liest das Modul mit `ctx.env(name)`; nicht angemeldete Namen werfen einen Fehler.
- Ein Modul hat höchstens einen Menüpunkt, und der braucht `permission` (aus `permissions`) und `icon`.
  Weitere Ansichten liegen als Unterpfade auf der Modulseite.
- Ein Modul mit `channels` hat keinen Menüpunkt; Persönliches gehört in den Profilbereich (`profile`).
- Wer `secrets` oder Einstellungen hat, setzt `adminPage: true`, auch ohne eigenes `Admin`-Bauteil.

### Rechte

Module melden ihre Rechte im Manifest an, vergeben werden sie im Kern (pro Benutzer, global oder pro Event):

```json
"permissions": [
  { "key": "hallo.view", "label": { "de": "Pinnwand ansehen", "en": "View board" }, "defaultRoles": ["user"] },
  { "key": "hallo.post", "label": { "de": "Notizen anheften", "en": "Pin notes" }, "defaultRoles": ["organizer"], "scopable": true }
]
```

`defaultRoles` nennt die niedrigste Rolle, höhere Rollen erben das Recht; Admins dürfen immer alles.
Im Server prüft das Modul mit `ctx.can(user, "hallo.post", { mainEventId })`.

### Server-Kontext `ctx`

`router` (Express, gemountet unter `/api/m/<id>`), `currentUser(req)`, `requireWrite(req, res)`,
`rawBody(req)` (roher JSON-Body als `Buffer` für Webhook-Signaturen; ab dem Matchdesk-Kern nach 0.21.0, vorher
fehlt die Funktion, also vor Gebrauch prüfen), `can`,
`settings.get()`, `env`, `db`, `audit`, `push.toUsers`, `notifications.registerChannel`, `realtime.broadcast`,
`http.fetch`, `schedule`,
`on` (Kern-Ereignisse) und `onStop`. Die Typen stehen in `packages/module-sdk/src/index.ts`.
CSRF für schreibende Anfragen prüft der Kern vor dem Modul.

### Benachrichtigungskanäle

Module wie SMS oder Telegram bringen einen eigenen Kanal mit. Benutzer schalten ihn im Profil ein (Opt-in),
der Kern ruft `send` für Rundnachrichten und Erinnerungen auf und meldet den Kanal beim Ausschalten ab.

Name und Kennung stehen im Manifest, damit der Kern sie schon beim Installieren kennt:

```json
"channels": [{ "id": "sms", "label": { "de": "SMS", "en": "Text message" } }]
```

Das Verhalten liefert der Server-Teil nach. Ein Kanal, der nicht im Manifest steht, lässt das Modul nicht starten.

```ts
ctx.notifications.registerChannel({
  id: "sms",                                   // wie im Manifest, beginnt mit der Modul-ID
  label: { de: "SMS", en: "Text message" },    // nur für Kerne bis 0.25.0
  isAvailable: (user) => Boolean(user.phoneNumber),
  unavailableHint: { de: "Telefonnummer im Profil fehlt", en: "Phone number missing" },
  send: async (user, message) => {
    // message: subject, body, eventName, path, url, unsubscribeUrl – schon in der Sprache des Empfängers
  }
});
```

In Tests stellt `mod.notify("sms", "anna", { subject: "Pizza" })` wie der Kern zu.

### Testen

```ts
import { createTestModule } from "@matchdesk/module-sdk/testing";
import path from "node:path";
import request from "supertest";
import { register } from "../src/server";

const mod = await createTestModule({ moduleDir: path.resolve(import.meta.dirname, ".."), register });
await request(mod.app).get("/api/m/hallo/notes").set("x-test-user", "anna").expect(200);
mod.grant("anna", "hallo.post", "event-1");
await mod.stop();
```

Die Testhilfe baut SQLite im Speicher mit den Kerntabellen `users`, `main_events`, `game_events`, spielt die
Migrationen des Moduls ein und zeichnet Push, Realtime und Audit auf (`mod.pushes`, `mod.broadcasts`, `mod.audits`).

## Wohin gehört meine Oberfläche?

Diese Übersicht wächst mit HCI-120 (dort folgen `Page`, `Admin`, `Profile` und `Notice`). Hier nur der neue
Slot `EventNotice`.

| Slot | Manifest | Wo | Export aus `client.mjs` |
| --- | --- | --- | --- |
| `EventNotice` | `eventNotice: true` | Hinweiszeile in jeder Event-Karte unter „Events" (auch bei beendeten Events) | `EventNotice` |
| `GameNotice` | `gameNotice: true` | Hinweiszeile zu einem Spiel: in jeder aktiven Runde unter „Runden“ und dort, wo ein Modul `host.GameNotices` einbettet (ab Matchdesk-Kern nach 0.24) | `GameNotice` |
| `Kiosk` | `kiosk: true` | Eigene Tafel im Kiosk unter den Runden (öffentlich, ohne Anmeldung) | `Kiosk` |

`EventNotice` bekommt `{ user, mainEventId, myParticipation, permissions }` (Typ `ModuleEventNoticeProps` in
`packages/module-sdk/src/index.ts`). Der Kern rendert den Slot für jede sichtbare Karte neu mit der
`mainEventId` dieser Karte; ändert sich die Teilnahme des Benutzers an einem Event, rendert nur der
betroffene Slot neu, ohne dass die Seite neu lädt. Stürzt die Komponente ab, bleibt die Karte unverändert
stehen: der Fehler geht nur in die Konsole, es erscheint kein roter Fehlerblock (anders als bei `Page`).

`GameNotice` bekommt `{ user, gameTitle, mainEventId, gameEventId, joinedCount, permissions }` (Typ
`ModuleGameNoticeProps`). `gameEventId` und `joinedCount` sind `null`, wenn der Slot nicht in einer Runde steht.
Ein Modul bettet die Hinweise der anderen Module über `host.GameNotices` ein, z. B. `polls` bei jeder
Spiel-Option: `{host.GameNotices ? <host.GameNotices gameTitle="Valheim" mainEventId={id} /> : null}`. Ältere
Kerne haben `host.GameNotices` nicht, also vorher prüfen. Das Modul `presence` zeigt dort „Wer hat das Spiel?“.

### Kiosk-Tafel

Der Kiosk läuft ohne Anmeldung, `host.api` hat dort keine Sitzung. Deshalb liefert der Server die Daten:
`ctx.kiosk.provide((scope) => daten)`. Der Kern ruft die Funktion bei jeder Kiosk-Abfrage (alle 30 Sekunden)
mit `{ mainEventIds, includeUnassigned, locale }` auf: nur Events, die der Kiosk zeigen darf (das gewählte
Event oder alle laufenden öffentlichen). Das Ergebnis (JSON, höchstens 256 KB, Antwort binnen 2 Sekunden,
`null` = nichts zeigen) bekommt `Kiosk` als `data`, dazu `mainEvent`. Nur Daten der übergebenen Events und
nichts Vertrauliches liefern, keine Konto-IDs. Kerne bis 0.24.0 haben `ctx.kiosk` nicht: `ctx.kiosk?.provide(…)`.
In Tests: `await mod.kiosk({ mainEventIds: ["lan"] })`.

### Beitrag zur Seite „Spiele“

Der Bereich „Zusammen am PC spielen“ auf der Seite „Spiele“ zeigt Spiele aus Spielkatalog, Gameservern und
Runden. Module ergänzen ihn serverseitig mit `ctx.games?.provide((scope) => ergebnis)`. Der Kern ruft die
Funktion bei jedem Aufruf der Seite mit `{ mainEventId, viewer: { id, role }, knownTitles, locale }` auf
(`mainEventId` darf der Betrachter sehen, null = ohne Event; `knownTitles` zeigt der Kern schon). Ergebnis:
`{ circleSize?, games: [{ title, steamAppId?, ownerCount, owners? }] }` oder `null` (JSON, höchstens 256 KB,
300 Spiele, Antwort binnen 2 Sekunden; Fehlerhaftes lässt der Kern weg). Spiele, die der Kern nicht kennt,
erscheinen nur mit `ownerCount` > 0. `owners` (Anzeigenamen) nur liefern, wenn der Betrachter sie sehen darf.
Kerne bis 0.25.0 haben `ctx.games` nicht. In Tests: `await mod.games({ viewer: { id, role: "user" } })`.

### Menüpunkte unter „Spiele“

Ein Menüeintrag im Manifest erscheint standardmäßig unter „Mitmachen“. Mit `"section": "games"` landet er
stattdessen unter dem Hauptmenüpunkt **Spiele** (`#games`, ab der nächsten Matchdesk-Version). Der Kern zeigt dort eine
Kachel je Eintrag (Text aus `description`). Gibt es nur einen Eintrag, rendert er die Seite des Moduls direkt,
ohne Rahmenkarte (volle Breite, für eingebettete Spiele).

```json
"menu": [{ "path": "", "section": "games", "label": { "de": "Spiele", "en": "Games" },
           "description": { "de": "…", "en": "…" }, "permission": "arena.play" }]
```

## Modul `arena`: Spiele in Matchdesk

`modules/arena` bindet Spiele mit eigenem Server ein, zuerst Billard (Repo `matchdesk-billiard`). Ablauf:
Hauptmenü „Spiele“ → Spieleauswahl → Lobby des Spiels → „Tisch öffnen“ (`#games/arena/billiard/table`).
Dort fordert man einen Mitspieler heraus, dann spielen beide im selben Tab, das Spiel steckt als iframe in
Matchdesk (`#games/arena/billiard/match/<id>`). Oder man startet eine Partie gegen den Computer
(`#games/arena/billiard/computer/<easy|medium|hard>`): Sie läuft ganz im Browser
(`<billiardPath>?embed=1&solo=<stufe>&name=<name>`) und wird nicht in Matchdesk gezählt.

- Der Spielserver liegt unter derselben Adresse wie Matchdesk, im Reverse Proxy unter
  `/game-servers/billiard/` (Einstellung `billiardPath`). So greift die Sicherheitsrichtlinie von Matchdesk
  nicht ein, und es braucht keine Änderung daran.
- Matchdesk-Server → Spielserver: `POST <billiardApiUrl>/api/integrations/v1/tables` mit Bearer-Schlüssel
  (Secret `BILLIARD_API_KEY`). Der Spielserver reserviert einen Tisch und gibt je Platz einen Link zurück.
- Spielserver → Matchdesk: signierte Ereignisse an `<callbackBaseUrl>/api/m/arena/webhook/billiard`
  (HMAC-SHA256 über `<timestamp>.<body>`, Secret `BILLIARD_WEBHOOK_SECRET`). Zusätzlich fragt das Modul
  offene Partien jede Minute ab, falls ein Ereignis verloren geht.
- Ein weiteres Spiel ist ein Eintrag in `modules/arena/src/games.ts` plus Einstellungen und Secrets; der
  Spielserver spricht dieselbe Schnittstelle.

## E2E-Test (Pflicht-Check)

`e2e/games.spec.ts` prüft die Anbindung von Anfang bis Ende mit echten Servern: Matchdesk mit dem frisch
gebauten `arena`, der Billard-Server unter `/game-servers/billiard` und davor ein kleiner Proxy in der Rolle
des Nginx Proxy Manager. Zwei Spieler gehen über Hauptmenü und Spieleauswahl an den Tisch, einer setzt die
weiße Kugel und stößt, der Stoß muss beim anderen ankommen, dann gibt einer auf und das Ergebnis muss in
Matchdesk stehen. Lokal:

```bash
# Nachbar-Repos daneben auschecken (oder MATCHDESK_DIR / BILLIARD_DIR setzen)
(cd ../Matchdesk && npm ci && npx vite build)
(cd ../matchdesk-billiard && npm ci && npm run build)
npx playwright install chromium
npm run e2e
```

In GitHub läuft er als Workflow „E2E Spiele“ bei jedem PR. Damit er verbindlich ist, unter
Settings › Branches › Branch protection den Check „E2E Spiele (Menü, Auswahl, Billard spielen, Ergebnis)“
als erforderlich eintragen.

## Oberfläche: gemeinsame Bausteine

Matchdesk zeigt jede Modulseite unter dem Seitenkopf in einer eigenen Karte (`.page-card`). Der Seitenkopf
nennt schon den Menüpunkt, also braucht die Seite keine eigene Hauptüberschrift. Damit Module wie der Rest
der App aussehen, nutzen sie diese Klassen des Kerns. Eigene Klassen sind nur für Layout gedacht, das es
hier noch nicht gibt.

| Baustein | Markup |
| --- | --- |
| Hauptaktion / Nebenaktion / Gefahr | `<button>`, `<button className="secondary">`, `<button className="secondary danger">` |
| Link als Knopf | `<a className="button-link">` oder `<a className="button-link secondary">` |
| Knöpfe nebeneinander | `<div className="action-row">` |
| Leerzustand | `<p className="muted empty-state">` |
| Aufklappbarer Abschnitt | `<details><summary>Titel</summary>…</details>` (in der Karte automatisch gestaltet) |
| Liste mit Zeilen | `<ul className="device-list">` mit `<li className="device-row">`: links `<div>` mit `<p className="item-title">` (Name, `<span className="item-meta">`, Badges) und `<p className="item-sub">`, rechts `<div className="device-actions">` |
| Status | `<span className="badge">`, dazu `badge--ok`, `badge--warn` oder `badge--danger` |
| Formular | `<form className="admin-form">`, kurze Formulare mit `admin-form inline-form` |
| Hinweis / Fehler | `<p className="notice">`, `<p className="error">`, Hilfetext `<p className="muted">` |

## Veröffentlichen

1. Version in `modules/<id>/package.json` erhöhen und auf `main` mergen (CI baut und testet jeden PR).
2. Tag `<id>-v<version>` pushen, z. B. `git tag hallo-v1.0.0 && git push origin hallo-v1.0.0`.
3. Die Pipeline `.github/workflows/release.yml` baut das Paket, prüft die Version gegen den Tag, legt ein
   GitHub-Release mit `.tgz` und `.sha256` an und trägt die Version mit Prüfsumme in `matchdesk-source.json`
   auf `main` ein.

Eine veröffentlichte Version wird nie überschrieben: `index-add` lehnt dieselbe Version mit anderer Prüfsumme ab.
Matchdesk zeigt neue Versionen als Update-Empfehlung, eingespielt wird per Knopf.

## Eigene Modul-Quellen

Jedes Git-Repo mit einer `matchdesk-source.json` im Wurzelverzeichnis kann in Matchdesk als Quelle eingetragen
werden. Am einfachsten forkt man dieses Repo oder übernimmt SDK und Pipeline. Pakete müssen über HTTPS erreichbar
sein; für private Repos nennt man in Matchdesk den Namen einer Umgebungsvariablen `MATCHDESK_SOURCE_TOKEN_…`,
deren Token nur an den Host der Quelle geschickt wird. Drittquellen zeigt Matchdesk mit deutlicher Warnung an.

## Lizenz

GPL-3.0, wie Matchdesk.
