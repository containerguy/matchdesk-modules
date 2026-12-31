import type { ModuleContext } from "@matchdesk/module-sdk";
import type { WhatsappSettings } from "./settings";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_DAYS = 90;
const SEEN_DAYS = 7;

const SETTING_KEYS = ["phoneNumberId", "businessNumber"] as const;
const SECRET_KEYS = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"] as const;

export function register(ctx: ModuleContext) {
  const settings = () => ctx.settings.get() as WhatsappSettings;
  /** Namen der fehlenden Einstellungen und Zugangsdaten, nie deren Werte. */
  const missing = () => [...SETTING_KEYS.filter((key) => !settings()[key]), ...SECRET_KEYS.filter((key) => !ctx.env(key))];
  // Ohne rohen Body lässt sich die Signatur der Meta-Webhooks nicht prüfen (Kerne bis 0.21.0).
  const webhookSupported = typeof ctx.rawBody === "function";

  ctx.router.get("/admin/status", (request, response) => {
    const user = ctx.currentUser(request);
    if (!user) return void response.status(401).json({ error: "nicht_angemeldet" });
    if (!ctx.can(user, "whatsapp.manage")) return void response.status(403).json({ error: "recht_fehlt" });
    const open = missing();
    response.json({ configured: open.length === 0, missing: open, webhookSupported });
  });

  const cleanup = () => {
    const now = Date.now();
    ctx.db.prepare("DELETE FROM whatsapp_log WHERE created_at < ?").run(new Date(now - LOG_DAYS * DAY_MS).toISOString());
    ctx.db.prepare("DELETE FROM whatsapp_webhook_seen WHERE seen_at < ?").run(new Date(now - SEEN_DAYS * DAY_MS).toISOString());
    ctx.db.prepare("DELETE FROM whatsapp_link_codes WHERE expires_at < ?").run(new Date(now).toISOString());
  };
  cleanup();
  ctx.schedule(6 * 60 * 60 * 1000, cleanup);

  if (!webhookSupported) {
    ctx.log.warn("WhatsApp-Modul: Dieser Matchdesk-Kern kennt ctx.rawBody nicht (ab 0.22.0). Verknüpfung und Zustellstatus gehen nicht, der Versand schon.");
  }
  const open = missing();
  if (open.length > 0) {
    ctx.log.warn(`WhatsApp-Modul noch nicht eingerichtet, es fehlt: ${open.join(", ")} (Admin › Module › WhatsApp)`);
  }
}
