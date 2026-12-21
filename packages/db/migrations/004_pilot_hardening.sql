-- 004_pilot_hardening: security and robustness fixes before the testnet pilot (pilot PR 1).
-- One file for the whole PR; each part says which fix it belongs to.

-- S2. Signing tickets are bound to the console session that issued them, so logging out (or the
-- session expiring) kills every ticket it handed out. NULL only in the browser demo, which has no
-- real sessions. A ticket allows one write (a signature or a rejection): used_at records it.
-- Reads of the round keep working until the ticket expires.
ALTER TABLE signing_tickets ADD COLUMN session_hash text REFERENCES sessions(token_hash);
ALTER TABLE signing_tickets ADD COLUMN used_at timestamptz;

-- S3. When a signing round last changed state (set by the kernel's clock on every transition). The
-- worker uses it to find rounds left in threshold_met by an interrupted submission: a crash or
-- restart between "enough signatures" and "sent to the network".
ALTER TABLE signing_rounds ADD COLUMN state_changed_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX signing_rounds_in_flight ON signing_rounds (state, state_changed_at) WHERE state IN ('open', 'threshold_met', 'submitted');

-- S3. What is known about each submission attempt:
--   pending      a provider accepted it; the worker polls the hash
--   unknown      the submit call failed or was interrupted: it may or may not have reached the
--                network, so the worker resolves it by the (deterministic) transaction hash
--   rejected     refused before reaching the ledger (no fee, no sequence used)
--   success, failed   applied on the ledger (failed still burns the fee and sequence)
--   not_applied  never applied, and its time limit has passed, so it never can be
--   not_found    never seen by hash, and another transaction used its sequence number
ALTER TABLE submissions ADD CONSTRAINT submissions_status_check
  CHECK (status IN ('pending', 'unknown', 'rejected', 'success', 'failed', 'not_applied', 'not_found'));

-- S5. A stable reference for each vault setup in the audit log, so the token hash stays out of it.
ALTER TABLE vault_setups ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE vault_setups ADD CONSTRAINT vault_setups_id_key UNIQUE (id);

-- S3. When the worker last polled a submitted round by its hash. The worker takes the least
-- recently checked rounds first, so rounds that stay undecided for a long time (an unknown outcome
-- waits for the transaction's time limit) cannot keep newer ones from being polled before the
-- network forgets their hashes. Bookkeeping only; not a state change.
ALTER TABLE signing_rounds ADD COLUMN last_checked_at timestamptz;
CREATE INDEX signing_rounds_to_check ON signing_rounds (last_checked_at NULLS FIRST, created_at) WHERE state = 'submitted';
