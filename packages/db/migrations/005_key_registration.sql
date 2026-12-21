-- 005_key_registration: production signing-key registration (pilot PR 2, ADR 023).
-- An approver asks the console for a one-time registration link (fresh sign-in needed), opens the
-- signing page with it, and the key proves itself by signing the v2 registration message.

-- One-time registration links. Only the SHA-256 of the token is stored. A link lasts 15 minutes,
-- works once, and only while the console session that asked for it is live (logout kills it).
-- nonce: 16 random bytes as hex, signed inside the registration message.
-- public_key: the key that used the link.
CREATE TABLE key_registration_tickets (
  token_hash    text PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(id),
  org_id        uuid NOT NULL REFERENCES orgs(id),
  session_hash  text NOT NULL REFERENCES sessions(token_hash),
  nonce         text NOT NULL CHECK (nonce ~ '^[0-9a-f]{32}$'),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  public_key    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- The per-person limit (5 links an hour) counts recent rows.
CREATE INDEX key_registration_tickets_person_recent ON key_registration_tickets (person_id, created_at);

-- How each key was registered, kept for the console and for re-checking later:
--   registered_via     'registration_link' (production) or 'development' (dev route, local and browser demos)
--   created_at         when it was registered (the service clock)
--   message, proof     the exact text the key signed and its SEP-53 signature (NULL for older rows
--                      and for the testnet demo's unproven shortcut)
--   declared_hardware  the person SAID the key is on a hardware device, and nobody verified it
--                      (D1, PILOT_ALLOW_DECLARED_HARDWARE). Stored as hardware_other. It counts as
--                      hardware for the policy checker only while that switch is on.
ALTER TABLE signing_keys ADD COLUMN registered_via text NOT NULL DEFAULT 'development' CHECK (registered_via IN ('development', 'registration_link'));
ALTER TABLE signing_keys ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
UPDATE signing_keys SET created_at = verified_at;
ALTER TABLE signing_keys ADD COLUMN message text;
ALTER TABLE signing_keys ADD COLUMN proof text;
ALTER TABLE signing_keys ADD COLUMN declared_hardware boolean NOT NULL DEFAULT false;
ALTER TABLE signing_keys ADD CONSTRAINT signing_keys_declared_is_hardware_other CHECK (NOT declared_hardware OR device_class = 'hardware_other');
-- The 5-keys-per-person limit and the members list read keys by person.
CREATE INDEX signing_keys_person ON signing_keys (person_id);
