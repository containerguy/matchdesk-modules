# WhatsApp

Schickt Event-Infos per WhatsApp über die offizielle
[WhatsApp Business Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api/overview) von Meta.

> **Im Aufbau.** Version 0.1.0 ist das Gerüst: Einstellungen, Zugangsdaten, Tabellen und Einrichtungsstand.
> Versand, Webhook und Verknüpfung im Profil folgen. Bis dahin nicht als Release veröffentlichen.

Voraussetzung: Matchdesk 0.22.0 oder neuer. Ältere Kerne geben den rohen Request-Body nicht weiter
(`ctx.rawBody`), damit lässt sich die Signatur der Meta-Webhooks nicht prüfen. Das Modul warnt dann beim
Start; Verknüpfung und Zustellstatus gehen nicht, der Versand schon.

## Rechte

- `whatsapp.receive`: Profilbereich sehen und Event-Infos bekommen (Vorgabe: alle Benutzer)
- `whatsapp.manage`: Admin-Seite mit Einrichtungsstand (nur Admins)

## Einstellungen

- **Phone-Number-ID** (`phoneNumberId`) des Absenders aus dem App-Dashboard von Meta
- **WhatsApp-Nummer von Matchdesk** (`businessNumber`), international ohne Leerzeichen, z. B. `+491711234567`
- **Graph-API-Version** (`apiVersion`, Vorgabe `v27.0`)
- **Vorlage** (`templateName`, Vorgabe `matchdesk_event_info`) und ihre **Sprachen** (`templateLanguages`, Vorgabe `de,en`)
- **Tageslimit** (`dailyLimit`, Vorgabe 200) als Kostenschutz
- **Link mitschicken** (`includeLink`) zur App, wenn `MATCHDESK_PUBLIC_URL` gesetzt ist

## Zugangsdaten

Unter Admin › Module › WhatsApp › **Zugangsdaten** eintragen (verschlüsselt gespeichert) oder als
Umgebungsvariable mit dem Präfix `MATCHDESK_` setzen (hat Vorrang, braucht einen Neustart):

- `WHATSAPP_ACCESS_TOKEN`: dauerhaftes Token des System Users
- `WHATSAPP_APP_SECRET`: App Secret, prüft die Signatur der Webhooks
- `WHATSAPP_VERIFY_TOKEN`: selbst gewählte Zufallszeichenkette für die Bestätigung des Webhooks

## Gespeicherte Daten

- Verknüpfung: Matchdesk-Konto, WhatsApp-Nummer, Zeitpunkt der Einwilligung und Version des Textes. Sie wird
  mit dem Konto gelöscht.
- Protokoll: Zeitpunkt, Empfänger-Konto, Event, Ergebnis und Nachrichten-ID von Meta, ohne Nummer und Text,
  90 Tage lang.
- IDs verarbeiteter Webhook-Updates, 7 Tage lang.
