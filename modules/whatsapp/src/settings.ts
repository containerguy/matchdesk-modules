import { z } from "zod";

export const settings = z.object({
  phoneNumberId: z
    .string()
    .regex(/^\d{0,32}$/)
    .default("")
    .describe("Phone-Number-ID des Absenders aus dem App-Dashboard von Meta (nur Ziffern, nicht die Telefonnummer)"),
  businessNumber: z
    .string()
    .regex(/^(\+[1-9]\d{6,14})?$/)
    .default("")
    .describe("WhatsApp-Nummer von Matchdesk für den Link zum Verknüpfen, international ohne Leerzeichen (z. B. +491711234567)"),
  apiVersion: z
    .string()
    .regex(/^v\d{1,3}\.\d{1,2}$/)
    .default("v27.0")
    .describe("Version der Graph-API von Meta"),
  templateName: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/)
    .default("matchdesk_event_info")
    .describe("Name der von Meta freigegebenen Vorlage"),
  templateLanguages: z
    .string()
    .regex(/^[a-z]{2,3}(_[A-Z]{2})?(\s*,\s*[a-z]{2,3}(_[A-Z]{2})?)*$/)
    .default("de,en")
    .describe("Sprachen, in denen die Vorlage freigegeben ist, mit Komma getrennt (z. B. de,en)"),
  dailyLimit: z.number().int().min(1).max(5000).default(200).describe("Höchstens so viele Nachrichten pro Tag (Schutz vor Kosten)"),
  includeLink: z.boolean().default(true).describe("Link zur App mitschicken, wenn MATCHDESK_PUBLIC_URL gesetzt ist")
});

export type WhatsappSettings = z.infer<typeof settings>;
