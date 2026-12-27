import { z } from "zod";

export const settings = z.object({
  showOwnerNames: z
    .boolean()
    .default(true)
    .describe("„Wer hat das Spiel?“: Namen der Besitzer zeigen (aus: nur die Anzahl)"),
  steamAliases: z
    .string()
    .max(4000)
    .default("")
    .describe("Steam-App-IDs für Spieltitel, die bei Steam anders heißen, z. B. „CS2=730; AoE2=813780“")
});

export type PresenceSettings = z.infer<typeof settings>;
