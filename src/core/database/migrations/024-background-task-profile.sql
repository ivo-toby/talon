-- Name of the persona profile or built-in profile a background task ran under.
-- NULL for a task spawned without a profile.

ALTER TABLE background_tasks ADD COLUMN profile_name TEXT;
