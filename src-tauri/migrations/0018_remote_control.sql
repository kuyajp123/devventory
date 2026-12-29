-- Phones allowed to request a shutdown. The laptop trusts only this table.
-- A removed phone stays until the Worker has been told, but is never trusted.
CREATE TABLE remote_control_phones (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  paired_at INTEGER NOT NULL DEFAULT (unixepoch()),
  removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
);
-- Request IDs that were already used, so each one works once even after a restart.
CREATE TABLE remote_control_requests (
  id TEXT PRIMARY KEY,
  used_at INTEGER NOT NULL DEFAULT (unixepoch())
);
