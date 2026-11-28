-- NULL means the default policy (all levels enabled).
ALTER TABLE webhook_configs ADD COLUMN push_policy TEXT CHECK (json_valid(push_policy) OR push_policy IS NULL);
ALTER TABLE push_preferences DROP COLUMN levels;
