CREATE TABLE ai_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    envelope TEXT NOT NULL CHECK (json_valid(envelope))
) STRICT;
