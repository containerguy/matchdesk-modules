# Turniere & Ergebnisse (`tournaments`)

- **Turniere** je Event oder ohne Event: K.-o.-System (Freilose für die besten Setzplätze), Jeder gegen jeden
  (Sieg 3, Unentschieden 1) oder Gruppen mit K.-o.-Phase (über Kreuz gesetzt). Einzelspieler oder Teams
  (Größe je Turnier); Teams lost die Orga zufällig aus oder stellt sie per Hand zusammen.
- **Ergebnisse** (Einstellung `resultMode`): `confirm` (Standard) – ein Spieler meldet, die Gegenseite bestätigt
  oder meldet dasselbe; widersprechen sich die Meldungen, ist das Match strittig und die Orga entscheidet.
  `direct` – Meldung gilt sofort. `organizer` – nur die Orga trägt ein. Die Orga korrigiert jederzeit, im K.-o.
  solange das Folgematch nicht gespielt ist, in Gruppen bis zur K.-o.-Phase.
- **Sieger je Runde**: Orga oder wer die Runde angelegt hat, wählt Sieger aus den Mitspielern.
- **Rückblick** je Event: Teilnehmer, Runden, Mitspieler, meistgespielte Spiele, Rundensieger, Turniersieger.
- **Feedback** nach Eventende für alle, die dabei waren: 1–5 Sterne und optional Text, anonym. Die Orga sieht
  Durchschnitt, Verteilung und Texte gemischt ohne Namen; die Konto-ID dient nur gegen doppelte Abgabe.
- **Kiosk**: laufende (und kürzlich beendete) Turniere mit Baum bzw. Tabellen und die letzten Rundensieger
  (braucht einen Kern mit Kiosk-Tafeln für Module, nach 0.24.0).
- **Event-Karte**: Hinweis auf das eigene offene Match, auf Feedback oder den Rückblick.

Rechte: `tournaments.view` (alle), `tournaments.play` (alle, pro Event), `tournaments.manage` (ab Orga, pro Event).
Gelöschte Konten erscheinen ohne Namen; offene Anmeldungen, Rundensiege und die Verknüpfung zum Feedback
werden beim Löschen entfernt.
