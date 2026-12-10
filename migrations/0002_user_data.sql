CREATE TABLE IF NOT EXISTS play_events (
  id TEXT NOT NULL,
  user_sub TEXT NOT NULL,
  song_key TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL DEFAULT 'playback-event',
  seconds_played REAL NOT NULL DEFAULT 0,
  duration_seconds REAL NOT NULL DEFAULT 0,
  skip_reason TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  context_json TEXT,
  source_surface TEXT NOT NULL DEFAULT 'player',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_sub, id)
);

CREATE INDEX IF NOT EXISTS idx_play_events_user_created_at
  ON play_events(user_sub, created_at DESC);

CREATE TABLE IF NOT EXISTS user_settings (
  user_sub TEXT PRIMARY KEY,
  taste_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
