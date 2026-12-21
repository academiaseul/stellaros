-- 001_init: core schema for the Year-1 kernel (architecture §5.2).
-- Conventions: uuid ids, timestamptz, money as numeric(20,0) stroops (int64 range), never float.

CREATE TABLE orgs (
  id            uuid PRIMARY KEY,
  name          text NOT NULL,
  network       text NOT NULL CHECK (network IN ('mainnet', 'testnet', 'local')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE persons (
  id            uuid PRIMARY KEY,
  display_name  text NOT NULL,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id        uuid NOT NULL REFERENCES orgs(id),
  person_id     uuid NOT NULL REFERENCES persons(id),
  role          text NOT NULL CHECK (role IN ('owner', 'admin', 'approver', 'preparer', 'viewer', 'developer')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, person_id)
);

-- Public halves of approvers' keys. Registration proves possession (SEP-53 message signature);
-- it grants no on-chain power by itself.
CREATE TABLE signing_keys (
  public_key    text PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(id),
  device_class  text NOT NULL CHECK (device_class IN ('ledger', 'hardware_other', 'external_wallet', 'in_app')),
  -- Optional override of the signer role derived from membership (e.g. the org's cold backup key).
  signer_role   text CHECK (signer_role IN ('owner', 'admin', 'approver', 'cold_backup')),
  label         text,
  verified_at   timestamptz NOT NULL
);

CREATE TABLE wallets (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES orgs(id),
  kind              text NOT NULL CHECK (kind IN ('vault_g', 'policy_c')),
  purpose           text NOT NULL CHECK (purpose IN ('reserve', 'operating', 'ramp_gateway', 'policy')),
  address           text NOT NULL,
  status            text NOT NULL CHECK (status IN ('active', 'read_only', 'detached')),
  observed          jsonb NOT NULL,          -- last cross-checked chain state (signers, thresholds, sequence, ledger)
  checker_report    jsonb NOT NULL,          -- policy checker result on the observed state
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, address)
);

CREATE TABLE sequence_lanes (
  wallet_id     uuid PRIMARY KEY REFERENCES wallets(id),
  base_seq      numeric(20,0) NOT NULL,
  high_water    integer NOT NULL DEFAULT 0,
  max_open      integer NOT NULL DEFAULT 1   -- 1 until SPIKE-3/7 verify devices handle preconditions
);

CREATE TABLE proposals (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES orgs(id),
  wallet_id         uuid NOT NULL REFERENCES wallets(id),
  intent_type       text NOT NULL,
  origin            text NOT NULL CHECK (origin IN ('ui', 'api', 'csv', 'ai')),
  ai_drafted        boolean NOT NULL DEFAULT false,
  created_by        uuid NOT NULL REFERENCES persons(id),
  idempotency_key   text NOT NULL,
  state             text NOT NULL,
  current_rev       integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);

CREATE TABLE proposal_revisions (
  proposal_id       uuid NOT NULL REFERENCES proposals(id),
  rev               integer NOT NULL,
  intent            jsonb NOT NULL,
  explanation       jsonb,
  explanation_hash  text,
  -- The exact context the Explainer was given, so the signing origin can recompute the same hash.
  explain_context   jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id, rev)
);

CREATE TABLE signing_rounds (
  id                uuid PRIMARY KEY,
  proposal_id       uuid NOT NULL REFERENCES proposals(id),
  rev               integer NOT NULL,
  tx_xdr            text NOT NULL,          -- unsigned envelope approvers sign
  tx_hash           text NOT NULL,
  slot              integer NOT NULL,
  seq               numeric(20,0) NOT NULL,
  min_seq           numeric(20,0) NOT NULL,
  required          text NOT NULL CHECK (required IN ('low', 'medium', 'high')),
  max_time          timestamptz NOT NULL,
  state             text NOT NULL CHECK (state IN ('open', 'threshold_met', 'submitted', 'confirmed', 'failed', 'stale', 'expired', 'cancelled', 'rejected')),
  signed_xdr        text,                   -- set only by the assembler
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX signing_rounds_open ON signing_rounds (proposal_id) WHERE state = 'open';

CREATE TABLE signatures (
  round_id          uuid NOT NULL REFERENCES signing_rounds(id),
  public_key        text NOT NULL,
  signature         text NOT NULL,          -- base64, verified against tx_hash before insert
  person_id         uuid REFERENCES persons(id),
  collected_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (round_id, public_key)
);

CREATE TABLE submissions (
  id                uuid PRIMARY KEY,
  round_id          uuid NOT NULL REFERENCES signing_rounds(id),
  tx_hash           text NOT NULL,
  status            text NOT NULL,
  code              text,
  ledger            integer,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Append-only, hash-chained per org (architecture §14.2).
CREATE TABLE audit_records (
  org_id            uuid NOT NULL REFERENCES orgs(id),
  seq               integer NOT NULL,
  prev_hash         text NOT NULL,
  hash              text NOT NULL,
  event_type        text NOT NULL,
  subject_ref       text NOT NULL,
  actor             text NOT NULL,
  payload           jsonb NOT NULL,
  at                timestamptz NOT NULL,
  PRIMARY KEY (org_id, seq)
);

CREATE FUNCTION audit_records_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_records is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_records_no_update BEFORE UPDATE OR DELETE ON audit_records
  FOR EACH ROW EXECUTE FUNCTION audit_records_immutable();
