CREATE TABLE muse_api_calls (
  id integer PRIMARY KEY AUTOINCREMENT,
  endpoint text NOT NULL DEFAULT '',
  status integer NOT NULL DEFAULT 0,
  created_at integer NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER) * 1000)
);
