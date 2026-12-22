-- 006_api_keys: API keys for systems (developer API, roadmap phase 1).
-- A key lets a program propose payments and read, for one organisation. It never signs (invariant 3):
-- only the routes that opt in accept a key, and no signing or signer-changing route does.
-- A key acts for the owner or admin who created it and stops working when that person loses the role.

-- Only the SHA-256 of the key is stored; the key itself is shown once, when it is created.
--   prefix      the first characters after "sos_test_", shown in lists and in the audit log
--   scopes      what the key may do: 'propose' (create payment proposals), 'read' (proposals, vaults, audit)
--   wallet_ids  NULL = every vault of the organisation; otherwise only these vaults
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES orgs(id),
  created_by    uuid NOT NULL REFERENCES persons(id),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  prefix        text NOT NULL UNIQUE CHECK (prefix ~ '^[0-9a-f]{8}$'),
  key_hash      text NOT NULL UNIQUE,
  scopes        text[] NOT NULL CHECK (cardinality(scopes) >= 1 AND scopes <@ ARRAY['propose', 'read']),
  wallet_ids    uuid[],
  created_at    timestamptz NOT NULL,
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES persons(id)
);
CREATE INDEX api_keys_org ON api_keys (org_id, created_at);

-- Which key created a proposal (NULL: a person in the console).
ALTER TABLE proposals ADD COLUMN api_key_id uuid REFERENCES api_keys(id);
