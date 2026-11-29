-- Pre-existing rows have no index; include their envelopes as search candidates.
ALTER TABLE notes ADD COLUMN search_index TEXT
    CHECK (search_index IS NULL OR (length(search_index) = 4096 AND search_index NOT GLOB '*[^0-9a-f]*'));
