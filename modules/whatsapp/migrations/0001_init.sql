-- Verknüpfung Matchdesk-Konto ↔ WhatsApp-Nummer mit Einwilligung. Eine Nummer gehört höchstens einem Konto.
-- wa_id: Nummer im Format E.164 ohne „+“, wie Meta sie liefert. status: active | unreachable.
CREATE TABLE IF NOT EXISTS whatsapp_links (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  wa_id TEXT NOT NULL UNIQUE,
  consented_at TEXT NOT NULL,
  consent_text_version TEXT NOT NULL,
  last_inbound_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

-- Einmal-Codes für die Nachricht „MATCHDESK <code>“, gültig 15 Minuten.
CREATE TABLE IF NOT EXISTS whatsapp_link_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- Versandprotokoll ohne Nummer und Text, wird nach 90 Tagen gelöscht.
-- status: pending | sent | delivered | read | failed | skipped. wamid: Nachrichten-ID von Meta.
CREATE TABLE IF NOT EXISTS whatsapp_log (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  main_event_id TEXT REFERENCES main_events (id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  wamid TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS whatsapp_log_created ON whatsapp_log (created_at);
CREATE INDEX IF NOT EXISTS whatsapp_log_wamid ON whatsapp_log (wamid);

-- Schon verarbeitete Webhook-Updates (Meta wiederholt Zustellungen bis zu 7 Tage), wird nach 7 Tagen gelöscht.
CREATE TABLE IF NOT EXISTS whatsapp_webhook_seen (
  id TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS whatsapp_webhook_seen_at ON whatsapp_webhook_seen (seen_at);
