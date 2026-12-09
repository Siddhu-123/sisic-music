CREATE TABLE IF NOT EXISTS user_playlists (
  user_sub TEXT PRIMARY KEY,
  playlists_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
