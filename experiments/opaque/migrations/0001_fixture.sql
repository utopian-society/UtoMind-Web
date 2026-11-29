CREATE TABLE fixture (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    record TEXT NOT NULL,
    sealed TEXT NOT NULL
);

CREATE TABLE pending_login (
    challenge TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX pending_login_expiry ON pending_login (expires_at);
