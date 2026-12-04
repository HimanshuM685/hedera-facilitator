/**
 * Error text that is safe to store and publish.
 *
 * Raw errors from the Hiero SDK and the mirror node are not. They can embed an
 * endpoint URL (which may carry an API key), a DER-encoded key, signature bytes,
 * or the whole base64 transaction the payer signed. Settlement failures end up
 * in the payment log, which is served publicly by /api/logs, so anything that
 * reaches `error_reason` has to go through here first.
 */

const URL_PATTERN = /\b(?:https?|wss?):\/\/\S+/gi;
/** Signatures, keys, transaction bytes in hex — with or without 0x. */
const HEX_BLOB_PATTERN = /(?:0x)?[0-9a-fA-F]{40,}/g;
/** Base64 runs long enough to be transaction bytes or a signature map. */
const BASE64_BLOB_PATTERN = /[A-Za-z0-9+/]{60,}={0,2}/g;

export function safeErrorMessage(error: unknown, maxLength = 300): string {
  const raw = error instanceof Error ? error.message : String(error);

  return raw
    .replace(URL_PATTERN, "<url>")
    // Deliberately aggressive: a redacted id in a log line costs nothing, a
    // published key or signed transaction does. Transaction ids (0.0.x@s.n)
    // and account ids are short and survive.
    .replace(HEX_BLOB_PATTERN, "<hex>")
    .replace(BASE64_BLOB_PATTERN, "<base64>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}
