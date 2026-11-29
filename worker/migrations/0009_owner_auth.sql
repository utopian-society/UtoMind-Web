CREATE TABLE owner_auth (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  kdf_format INTEGER NOT NULL,
  kdf_salt TEXT NOT NULL,
  login_salt TEXT NOT NULL,
  login_verifier TEXT NOT NULL,
  envelope TEXT NOT NULL
);

CREATE TABLE owner_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
