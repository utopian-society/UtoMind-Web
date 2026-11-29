-- Only opaque, salted destination commitments are stored outside the encrypted settings.
-- Rows from 0004 have no relay consent.
ALTER TABLE ai_settings ADD COLUMN consent_destination TEXT CHECK (length(consent_destination) = 64);
ALTER TABLE ai_settings ADD COLUMN consent_scope INTEGER CHECK (
    (consent_scope IS NULL AND consent_destination IS NULL)
    OR (consent_scope IS NOT NULL AND consent_destination IS NOT NULL AND consent_scope > 0)
);

CREATE TABLE ai_relay_draft (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    base_version INTEGER NOT NULL CHECK (base_version BETWEEN 0 AND 9007199254740991),
    destination TEXT NOT NULL CHECK (length(destination) = 64),
    scope INTEGER NOT NULL CHECK (scope > 0)
) STRICT;
