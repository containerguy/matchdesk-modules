-- „Wer hat das Spiel?“: Spielebibliotheken (Steam Web API und vom Agenten gemeldete installierte
-- Spiele). Nur App-ID, Titel und Launcher; keine Spielzeiten, keine Ordner.

-- Stand je Benutzer. opted_out_at: Abgleich im Profil ausgeschaltet (dann gibt es keine Zeilen in
-- presence_library_games und es wird nichts gelesen).
CREATE TABLE IF NOT EXISTS presence_library_status (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  steam_status TEXT CHECK (steam_status IN ('ok', 'private', 'error')),
  steam_account_id TEXT,
  steam_game_count INTEGER,
  steam_fetched_at TEXT,
  steam_error TEXT,
  installed_count INTEGER,
  installed_reported_at TEXT,
  opted_out_at TEXT
);

CREATE TABLE IF NOT EXISTS presence_library_games (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('steam', 'installed')),
  launcher TEXT NOT NULL,
  app_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  title_norm TEXT NOT NULL,
  PRIMARY KEY (user_id, source, launcher, app_id, title_norm)
);

CREATE INDEX IF NOT EXISTS presence_library_games_title ON presence_library_games(title_norm);
CREATE INDEX IF NOT EXISTS presence_library_games_app ON presence_library_games(launcher, app_id);
