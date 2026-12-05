-- A pinned script is listed with its description in the system prompt of its
-- persona. The agent pins and unpins scripts with script_manage. NULL means
-- not pinned. Only an approved script can be pinned; the service checks that.

ALTER TABLE scripts ADD COLUMN pinned_at INTEGER;
