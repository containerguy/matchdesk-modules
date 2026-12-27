-- Ein Plan je Event: Raumplan-Bild (Base64, damit Export und Backup als Text gehen), freie Platzwahl
-- und das Geheimnis im Eingangs-QR-Code.
CREATE TABLE IF NOT EXISTS seats_plans (
  main_event_id TEXT PRIMARY KEY REFERENCES main_events (id) ON DELETE CASCADE,
  image_type TEXT,
  image_data TEXT,
  image_updated_at TEXT,
  self_select INTEGER NOT NULL DEFAULT 1,
  checkin_token TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS seats_plans_token ON seats_plans (checkin_token) WHERE checkin_token IS NOT NULL;

-- Plätze mit Lage auf dem Bild (x, y von 0 bis 1). Ein Benutzer hat je Event höchstens einen Platz.
CREATE TABLE IF NOT EXISTS seats_seats (
  id TEXT PRIMARY KEY,
  main_event_id TEXT NOT NULL REFERENCES main_events (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  assigned_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS seats_seats_event ON seats_seats (main_event_id);
CREATE UNIQUE INDEX IF NOT EXISTS seats_seats_label ON seats_seats (main_event_id, label);
CREATE UNIQUE INDEX IF NOT EXISTS seats_seats_user ON seats_seats (main_event_id, user_id) WHERE user_id IS NOT NULL;

-- Check-in je Event und Person; method: qr (Eingangs-QR) oder manual (durch die Orga).
CREATE TABLE IF NOT EXISTS seats_checkins (
  main_event_id TEXT NOT NULL REFERENCES main_events (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  checked_in_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  checked_in_at TEXT NOT NULL,
  PRIMARY KEY (main_event_id, user_id)
);
