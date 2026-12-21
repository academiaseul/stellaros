# SPIKE-4: Non-extractable WebCrypto Ed25519 approver keys — RESULT: CONFIRMED in Chromium (other browsers pending)

**Date:** 2026-10-10 · **Where:** the signing origin (`apps/signer`) on `http://127.0.0.1:8789`, against the demo API with a fake chain.
**Browser:** the Chromium-based browser pane in the Claude desktop app. Safari, Firefox and mobile browsers are not yet tested.

| Check | Result |
|---|---|
| `crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign','verify'])` is supported | yes |
| Stored in IndexedDB on the signing origin, read back after a reload | yes; the stored key reports `extractable: false`, algorithm `Ed25519` |
| `exportKey('pkcs8', privateKey)` refused | yes, so the page's own code cannot read the private key |
| SEP-53 key-registration proof made with WebCrypto (SHA-256 of `"Stellar Signed Message:\n" + message`, then Ed25519) verifies on the server | yes (`201 Created`) |
| Signature over the transaction hash verifies with Stellar's Ed25519 verification and counts toward the vault threshold | yes: weight 2 of 4, then submitted and confirmed after a second approver |
| The signing origin re-decodes the XDR and its explanation hash matches the server's | yes. Unit tests also show it **stops** on a swapped transaction, wrong hash, wrong network or tampered context |

## Still open

- **Other browsers:** run the same flow in Safari (macOS and iOS), Firefox and Android Chrome before relying on in-app keys there. Keep the fallback ready: pasting a signature from another wallet already works.
- **Storage loss:** clearing site data deletes the key. It is an approver key with limited weight (checker rule C3), so losing it never locks a vault; the person registers a new key and an admin rotates the signer.
- **Real testnet:** this run used the fake chain, which uses the same Ed25519 verification as the network. A browser-key signature on testnet is part of the next design-partner rehearsal.
