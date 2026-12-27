-- Turniere: K.-o. (ko), Jeder gegen jeden (groups, eine Gruppe) oder Gruppen mit K.-o.-Phase (groups_ko).
-- status: signup (Anmeldung, Teams bilden) -> running -> finished.
CREATE TABLE IF NOT EXISTS tournaments_tournaments (
  id TEXT PRIMARY KEY,
  main_event_id TEXT REFERENCES main_events (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  game_title TEXT,
  description TEXT,
  format TEXT NOT NULL CHECK (format IN ('ko', 'groups', 'groups_ko')),
  team_size INTEGER NOT NULL DEFAULT 1 CHECK (team_size BETWEEN 1 AND 16),
  group_count INTEGER NOT NULL DEFAULT 1 CHECK (group_count BETWEEN 1 AND 16),
  advance_per_group INTEGER NOT NULL DEFAULT 2 CHECK (advance_per_group BETWEEN 1 AND 8),
  max_entries INTEGER NOT NULL DEFAULT 64 CHECK (max_entries BETWEEN 2 AND 256),
  status TEXT NOT NULL DEFAULT 'signup' CHECK (status IN ('signup', 'running', 'finished')),
  winner_entry_id TEXT,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS tournaments_tournaments_event ON tournaments_tournaments (main_event_id, status);

-- Anmeldungen (vor dem Start); daraus werden Einzel-Einträge oder Teams.
CREATE TABLE IF NOT EXISTS tournaments_signups (
  tournament_id TEXT NOT NULL REFERENCES tournaments_tournaments (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tournament_id, user_id)
);

-- Teilnehmer im Turnier: ein Spieler oder ein Team. name nur bei Teams (Einzel: Name des Spielers).
CREATE TABLE IF NOT EXISTS tournaments_entries (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments_tournaments (id) ON DELETE CASCADE,
  name TEXT,
  seed INTEGER NOT NULL,
  group_no INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tournaments_entries_tournament ON tournaments_entries (tournament_id);

CREATE TABLE IF NOT EXISTS tournaments_members (
  entry_id TEXT NOT NULL REFERENCES tournaments_entries (id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL REFERENCES tournaments_tournaments (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (tournament_id, user_id)
);

CREATE INDEX IF NOT EXISTS tournaments_members_entry ON tournaments_members (entry_id);

-- status: waiting (Gegner fehlt noch), ready, reported (eine Seite hat gemeldet), disputed
-- (Meldungen widersprechen sich, Orga entscheidet), done, bye (Freilos).
CREATE TABLE IF NOT EXISTS tournaments_matches (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments_tournaments (id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('group', 'ko')),
  group_no INTEGER,
  round_no INTEGER NOT NULL,
  position INTEGER NOT NULL,
  entry_a TEXT REFERENCES tournaments_entries (id) ON DELETE SET NULL,
  entry_b TEXT REFERENCES tournaments_entries (id) ON DELETE SET NULL,
  score_a INTEGER,
  score_b INTEGER,
  winner_entry_id TEXT REFERENCES tournaments_entries (id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'reported', 'disputed', 'done', 'bye')),
  reported_by_entry TEXT REFERENCES tournaments_entries (id) ON DELETE SET NULL,
  report_a INTEGER,
  report_b INTEGER,
  counter_a INTEGER,
  counter_b INTEGER,
  reported_at TEXT,
  decided_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tournament_id, stage, group_no, round_no, position)
);

CREATE INDEX IF NOT EXISTS tournaments_matches_tournament ON tournaments_matches (tournament_id, stage, round_no);

-- Sieger je Runde (game_events des Kerns).
CREATE TABLE IF NOT EXISTS tournaments_round_results (
  game_event_id TEXT PRIMARY KEY REFERENCES game_events (id) ON DELETE CASCADE,
  main_event_id TEXT REFERENCES main_events (id) ON DELETE CASCADE,
  note TEXT,
  recorded_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tournaments_round_results_event ON tournaments_round_results (main_event_id);

CREATE TABLE IF NOT EXISTS tournaments_round_winners (
  game_event_id TEXT NOT NULL REFERENCES tournaments_round_results (game_event_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (game_event_id, user_id)
);

-- Feedback nach Eventende, anonym: user_id nur gegen doppelte Abgabe, wird nie ausgegeben.
CREATE TABLE IF NOT EXISTS tournaments_feedback (
  id TEXT PRIMARY KEY,
  main_event_id TEXT NOT NULL REFERENCES main_events (id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (main_event_id, user_id)
);
