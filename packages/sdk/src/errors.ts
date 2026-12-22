/** Every error this client throws on purpose is one of these. None of them ever holds the API key. */
export class StellarOSError extends Error {
  override name = 'StellarOSError';
}

/** The server answered with an error: `{ "error": { "code", "message" } }`. Codes are listed in docs/API.md. */
export class StellarOSApiError extends StellarOSError {
  override name = 'StellarOSApiError';
  constructor(
    /** HTTP status. */
    readonly status: number,
    /** The server's error code, e.g. `VAULT_READ_ONLY`; `UNEXPECTED_RESPONSE` when the answer was not the API's JSON. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** No answer: the network failed, or the time limit passed. `timeout` tells the two apart. */
export class StellarOSConnectionError extends StellarOSError {
  override name = 'StellarOSConnectionError';
  constructor(
    message: string,
    readonly timeout: boolean,
  ) {
    super(message);
  }
}

/** `payments.waitUntilFinal` gave up waiting. The payment is NOT cancelled: it may still go through. */
export class StellarOSWaitTimeoutError extends StellarOSError {
  override name = 'StellarOSWaitTimeoutError';
  constructor(
    readonly proposalId: string,
    /** The state last seen. */
    readonly lastState: string,
  ) {
    super(`proposal ${proposalId} was still ${lastState} when the wait ended; it has not been cancelled`);
  }
}

/** A webhook request that must not be trusted: a bad or missing signature, an old timestamp, or a body that is not an event. */
export class StellarOSWebhookError extends StellarOSError {
  override name = 'StellarOSWebhookError';
}
