# Sitzplan & Check-in

Raumplan pro Event mit Plätzen darauf, freie Platzwahl und Check-in per QR-Code am Eingang.
Menüpunkt „Sitzplan“ unter „Mitmachen“, oben das Event auswählen.

## Ablauf

- **Raumplan**: Die Orga lädt ein Bild hoch (PNG, JPG oder WebP). Der Browser verkleinert es auf höchstens
  2400 px und speichert es neu; dabei fallen Metadaten wie der Aufnahmeort von Handyfotos weg. Ohne Bild gibt
  es eine leere Rasterfläche.
- **Plätze setzen**: „Plätze bearbeiten“, dann auf eine Stelle tippen. Plätze heißen 1, 2, 3 … und lassen
  sich umbenennen (z. B. A1), verschieben, sperren und löschen.
- **Platz wählen**: Wer im Event zugesagt hat, tippt einen freien (grünen) Platz an und nimmt ihn. Jeder hat
  höchstens einen Platz; umsetzen gibt den alten frei. Wer absagt, verliert seinen Platz. Die Orga kann die
  freie Wahl abschalten und Plätze selbst vergeben oder räumen.
- **Check-in**: Unter dem Plan steht der Eingangs-QR-Code zum Ausdrucken. Wer ihn mit dem Handy scannt und
  angemeldet ist, checkt mit „Jetzt einchecken“ ein, sobald das Event läuft (oder ab 12 Stunden vor dem
  geplanten Beginn). Nicht angemeldete Gäste melden sich an und landen danach
  wieder beim Check-in (ab Matchdesk mit Rücksprung nach der Anmeldung). Die Orga sieht alle Zugesagten mit
  Platz und Check-in-Zeit und checkt auch von Hand ein. „Neuen Code erzeugen“ macht alte Ausdrucke ungültig.
- **Event-Karte**: zeigt „Dein Platz: A3 · Du bist eingecheckt“ oder „Sitzplatz wählen“.

Nach dem Eventende ist alles nur noch lesbar.

## Rechte

- `seats.view`: Sitzplan sehen, Platz wählen, einchecken (Vorgabe: alle Benutzer)
- `seats.manage`: Raumplan und Plätze pflegen, Teilnehmer einchecken, QR-Code erneuern (Vorgabe: ab
  Organisator, auch pro Event vergebbar)

Private Events sehen wie im Kern nur Eingeladene und wer Events verwalten darf. Ein QR-Code eines privaten
Events verrät Nicht-Eingeladenen nichts.

## Sicherheit

- Der QR-Code enthält ein zufälliges Geheimnis (32 Byte) im Hash der Adresse; es geht so nie in Server-Logs.
  Die App schickt es nur per POST. Einchecken geht nur angemeldet und mit Zusage.
- Bilder werden an den ersten Bytes erkannt (nur PNG, JPEG, WebP, kein SVG), höchstens 700 KB, und mit
  `X-Content-Type-Options: nosniff` und `Content-Security-Policy: default-src 'none'; sandbox` ausgeliefert.
- Daten: `seats_plans` (Bild als Base64, damit Export und Backup als Text gehen), `seats_seats`, `seats_checkins`.
