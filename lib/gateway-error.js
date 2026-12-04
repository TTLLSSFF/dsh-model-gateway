/**
 * The HTTP-shaped failure both halves of the gateway throw.
 *
 * It lives in its own module because two modules need the SAME class: `apply()`
 * decides the wire status with `instanceof GatewayError`, so an error raised by
 * the media relay under a different class identity would be reported as a
 * generic 500 "internal error" instead of the status it actually carries.
 * Re-declaring the class in each file would do exactly that.
 */

/** An HTTP-shaped failure carrying the status the gateway should answer with. */
export class GatewayError extends Error {
  constructor(status, message, type = 'invalid_request_error', code, providerRetryAfterMs) {
    super(message)
    this.status = status
    this.type = type
    this.code = code
    /**
     * A detached provider-neutral failure snapshot.
     *
     * This is not decoration: `dsh-llm` normalizes anything an adapter throws
     * through `normalizeLlmFailure`, which trusts a code ONLY from a
     * `HarnessError` and otherwise reports `UNKNOWN`. A plain `Error` subclass
     * therefore loses its code at that boundary — and the code is exactly what
     * `dsh-llm-retry` matches against `retryableCodes`.
     *
     * Carrying an own `failure` data property is how a foreign adapter
     * preserves a code across that boundary, and the snapshot must be
     * consistent: `normalizeLlmFailure` uses it only when `failure.code` equals
     * the error's own `code`. Without this, a group whose every member was rate
     * limited reaches the agent loop as `UNKNOWN` and is silently never retried.
     *
     * `providerRetryAfterMs` rides along because it is the upstream's own
     * "come back in N ms" — `dsh-llm-retry` prefers it over its local backoff
     * (dsh-llm-retry:168-172), so dropping it makes the harness hammer a
     * provider that just asked for quiet. It is only attached when it is a
     * positive finite number: `failureSnapshot` rejects the WHOLE snapshot —
     * code included — if any single field is malformed, so a bad value here
     * would silently cost us retryability too.
     */
    if (typeof code === 'string' && code !== '' && typeof message === 'string' && message !== '') {
      const usable = Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0
      this.failure = { message, code, status, ...(usable ? { providerRetryAfterMs } : {}) }
      // Also exposed directly, because the `/v1` handler reads the hint off the
      // thrown error to set a `Retry-After` header, while DSH reads it from the
      // `failure` snapshot above. Same fact, two consumers, two shapes.
      if (usable) this.providerRetryAfterMs = providerRetryAfterMs
    }
  }
}
