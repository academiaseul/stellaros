-- 002_auth: email magic-link login, sessions and per-round signing tickets (ADR 019).
-- Only SHA-256 hashes of tokens are stored; the raw token exists only in the email / cookie / URL fragment.

CREATE UNIQUE INDEX persons_email_unique ON persons (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE login_tokens (
  token_hash    text PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(id),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_tokens_person_recent ON login_tokens (person_id, created_at);

CREATE TABLE sessions (
  token_hash    text PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  last_auth_at  timestamptz NOT NULL,          -- for step-up checks (fresh login within N minutes)
  revoked_at    timestamptz
);

-- A signing ticket lets the separate signing origin act for ONE person on ONE round, briefly.
CREATE TABLE signing_tickets (
  token_hash    text PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(id),
  round_id      uuid NOT NULL REFERENCES signing_rounds(id),
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
