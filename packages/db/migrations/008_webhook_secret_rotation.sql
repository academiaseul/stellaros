-- 008_webhook_secret_rotation: replace the signing secret of a webhook address in place.
-- The secret is still never stored: it is derived from the server's WEBHOOK_SIGNING_KEY, the
-- endpoint's id and this version number. Version 1 is the secret the address was created with.
--   secret_version     which secret signs what is sent now
--   secret_rotated_at  when the secret was last replaced; NULL = still the first one
ALTER TABLE webhook_endpoints ADD COLUMN secret_version integer NOT NULL DEFAULT 1 CHECK (secret_version >= 1);
ALTER TABLE webhook_endpoints ADD COLUMN secret_rotated_at timestamptz;
