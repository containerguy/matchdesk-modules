import { z } from "zod";

export const settings = z.object({
  resultMode: z
    .enum(["confirm", "direct", "organizer"])
    .default("confirm")
    .describe(
      "Ergebnisse: confirm = Spieler melden, Gegner bestätigt (Standard); direct = Meldung gilt sofort; organizer = nur die Orga trägt ein"
    ),
  notifyMatches: z.boolean().default(true).describe("Spieler per Push benachrichtigen, wenn ihr Match ansteht oder ein Ergebnis zu bestätigen ist"),
  kioskRecentHours: z.number().int().min(0).max(48).default(3).describe("Beendete Turniere so viele Stunden im Kiosk weiter zeigen")
});

export type TournamentSettings = z.infer<typeof settings>;
