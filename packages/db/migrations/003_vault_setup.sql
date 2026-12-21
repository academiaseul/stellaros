-- 003_vault_setup: create a new vault from the console (architecture §7.2).
-- A setup ticket carries the compiled signer plan to the signing origin, where a throwaway account
-- key is generated in memory, signs the single setup transaction once, and is discarded.

CREATE TABLE vault_setups (
  token_hash      text PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES orgs(id),
  person_id       uuid NOT NULL REFERENCES persons(id),
  purpose         text NOT NULL CHECK (purpose IN ('reserve', 'operating', 'ramp_gateway')),
  plan            jsonb NOT NULL,          -- compiled signers, weights, thresholds, tier, summary
  new_account     text,                    -- public key generated on the signing origin
  tx_xdr          text,                    -- unsigned setup transaction built by the server
  tx_hash         text,
  wallet_id       uuid REFERENCES wallets(id),
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
