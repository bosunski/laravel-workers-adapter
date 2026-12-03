CREATE TABLE IF NOT EXISTS laravel_worker_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL,
    user_id TEXT,
    last_activity INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS laravel_worker_sessions_activity
    ON laravel_worker_sessions (last_activity);

CREATE INDEX IF NOT EXISTS laravel_worker_sessions_user
    ON laravel_worker_sessions (user_id);
