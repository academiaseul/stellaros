-- 007_webhooks: signed webhooks (developer API, roadmap phase 1).
-- An organisation registers https addresses; the server tells them what happened to its payments.
-- Events are read from the audit log, which already holds every state change (invariant 6), so a
-- webhook can never report something the log does not hold.

-- The signing secret of an endpoint is not stored: it is derived from the server's
-- WEBHOOK_SIGNING_KEY and the endpoint's id, and shown once, when the endpoint is created.
--   events      NULL = every event type; otherwise only these
--   cursor_seq  audit records of the organisation up to this sequence number have been looked at
--   url         the full address while live; only its origin (https://host) once deleted, because
--               the path or query of an address can hold a token
CREATE TABLE webhook_endpoints (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES orgs(id),
  created_by  uuid NOT NULL REFERENCES persons(id),
  url         text NOT NULL CHECK (length(url) BETWEEN 10 AND 2000),
  events      text[],
  cursor_seq  integer NOT NULL,
  created_at  timestamptz NOT NULL,
  deleted_at  timestamptz,
  deleted_by  uuid REFERENCES persons(id)
);
CREATE INDEX webhook_endpoints_org ON webhook_endpoints (org_id, created_at);

-- One row per event per endpoint. `body` is the exact text that is signed and sent, so every
-- attempt sends the same bytes. `audit_seq` is NULL only for a test event.
--   status           pending → delivered | failed (after the last attempt) | cancelled (its endpoint was deleted)
--   next_attempt_at  also the lease: a worker moves it forward before it sends
--   finished_at      when it was delivered, given up on or cancelled; finished rows are deleted
--                    30 days after this
--   last_error       a short code (timeout, http_500, blocked_address, …): never a response body
CREATE TABLE webhook_deliveries (
  id               uuid PRIMARY KEY,
  endpoint_id      uuid NOT NULL REFERENCES webhook_endpoints(id),
  org_id           uuid NOT NULL REFERENCES orgs(id),
  audit_seq        integer,
  event_id         text NOT NULL,
  event_type       text NOT NULL,
  body             text NOT NULL,
  status           text NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'cancelled')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL,
  last_status      integer,
  last_error       text,
  created_at       timestamptz NOT NULL,
  delivered_at     timestamptz,
  finished_at      timestamptz,
  UNIQUE (endpoint_id, audit_seq)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_finished ON webhook_deliveries (finished_at) WHERE status <> 'pending';
CREATE INDEX webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, created_at);
