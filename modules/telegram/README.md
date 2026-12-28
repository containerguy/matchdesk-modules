# Telegram

Schickt Rundnachrichten und Erinnerungen zu Events über einen eigenen Telegram-Bot. Die Bot-API ist kostenlos.
Matchdesk fragt den Bot alle paar Sekunden nach neuen Nachrichten (Polling), braucht also keine öffentliche
Webhook-Adresse.

## Einrichten

1. In Telegram mit [@BotFather](https://t.me/BotFather) `/newbot` schreiben, Namen und Benutzernamen wählen
   (z. B. `MeineLanBot`). BotFather antwortet mit einem Token.
2. Modul unter Admin › Module installieren und einschalten.
3. Unter Admin › Module › Telegram › **Zugangsdaten** den Token bei `TELEGRAM_BOT_TOKEN` eintragen. Er wird
   verschlüsselt gespeichert, das Modul startet sofort neu und zeigt darunter den Bot-Namen. Alternativ die
   Umgebungsvariable `MATCHDESK_TELEGRAM_BOT_TOKEN` setzen (hat Vorrang, braucht einen Neustart; vor
   Matchdesk 0.21 der einzige Weg).
4. Selbst im Profil im Bereich **Telegram** auf „Telegram verknüpfen“ klicken, in Telegram „Starten“ tippen und
   unter Admin › Module › Telegram die Testnachricht schicken.

Nach dem Klick zeigt Matchdesk drei Wege: „In Telegram öffnen“ (braucht die Telegram-App auf dem Gerät,
sonst passiert bei „Start Bot“ auf t.me nichts), einen QR-Code zum Scannen mit dem Handy und den Befehl
`/start …` zum Kopieren, den man dem Bot auch in Telegram Web schicken kann.

Benutzer verknüpfen ihr Konto genauso und schalten Telegram dann im Profil unter Benachrichtigungen ein.
Der Link gilt 15 Minuten und nur einmal. `/stop` im Bot-Chat oder „Verknüpfung lösen“ in Matchdesk trennt
wieder. Blockiert jemand den Bot, merkt Matchdesk das beim nächsten Versand und schickt nichts mehr, bis
neu verknüpft wird.

Ein Bot-Token gehört zu genau einer Matchdesk-Installation: Laufen zwei mit demselben Token oder ist für
den Bot ein Webhook gesetzt, meldet die Admin-Seite einen Fehler von Telegram.

## Rechte

- `telegram.receive`: Profilbereich sehen, verknüpfen und Event-Infos bekommen (Vorgabe: alle Benutzer)
- `telegram.manage`: Admin-Seite mit Stand und Testnachricht (nur Admins)

## Einstellungen

- **Link anhängen** zur App, wenn `MATCHDESK_PUBLIC_URL` gesetzt ist
- **Abfrage alle … Sekunden** (Vorgabe 3)

Gespeichert werden nur Matchdesk-Konto, Telegram-Chat-ID, Telegram-Benutzername und Zeitpunkte.
