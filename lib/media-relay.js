/**
 * Upstream relay for the two `media` routes: image generation and video
 * generation.
 *
 * ## Why this is a separate file, and why it talks HTTP directly
 *
 * Every other route in this gateway answers through `ctx.llm.stream(...)`. That
 * indirection is deliberate — see the module header of `index.js` — and it works
 * because `dsh-llm` has a first-class concept for a chat completion. It has no
 * such concept for "generate an image": a registered provider's adapter is a
 * text-in/stream-out interface, so an image or video endpoint is simply not
 * reachable through it, no matter which provider route a caller names.
 *
 * Those endpoints are, however, reachable over plain HTTP, because the provider
 * profiles that back them are ordinary OpenAI-shaped endpoints. So this module
 * does the one thing `index.js` otherwise never does: it reads a provider's
 * endpoint and credential and makes an HTTP call itself.
 *
 * ## Credential ownership, which is the part that must not be broken
 *
 * Reading a credential is not the same as owning one. This module never caches
 * a key, never refreshes one, and never writes one back: every call resolves
 * the reference through the host's `credentials` service — the same service the
 * provider adapter itself reads — and drops the value when the call returns. A
 * rotating credential therefore keeps exactly one owner, and a key revoked in
 * Settings stops working here on the next request rather than at the next
 * restart.
 *
 * ## Per-provider isolation
 *
 * The upstream groups are credential-isolated: a model id addressed with
 * another group's key fails with `model_not_found`, which reads like a missing
 * model and is really a wrong key. So the endpoint and the credential are
 * resolved *from the same provider entry* and never mixed — there is no
 * "default" key to fall back to, because a wrong key is worse than a clear
 * error.
 */

import { GatewayError } from './gateway-error.js'

/** Default path suffix for image generation, appended to a provider base URL. */
const IMAGES_PATH = '/images/generations'
/** Default path suffix for video generation (submit and poll). */
const VIDEO_PATH = '/video/generations'

/**
 * How long one upstream call may take.
 *
 * Image and video generation are slow by nature — an image is tens of seconds,
 * a video submit can be a minute — and the poll is deliberately quick because
 * it only reads a task row. A single ceiling would either cut a legitimate
 * image off or let a dead poll hang for minutes.
 */
const IMAGE_TIMEOUT_MS = 180_000
const VIDEO_SUBMIT_TIMEOUT_MS = 180_000
const VIDEO_POLL_TIMEOUT_MS = 30_000

/**
 * Upstream status spellings that mean "still working".
 *
 * Compared case-insensitively and after trimming, because the upstream reports
 * `NOT_START` and `IN_PROGRESS` today but the spelling is not a contract this
 * gateway can enforce.
 */
const PENDING_STATUSES = new Set(['not_start', 'in_progress', 'queued', 'processing', 'pending', 'running', 'submitted'])

/** Upstream conditional success/terminal spellings. */
const SUCCESS_STATUSES = new Set(['success', 'succeeded', 'succeed', 'completed', 'finished', 'done', 'ok'])
const FAILURE_STATUSES = new Set(['failure', 'failed', 'fail', 'error', 'cancelled', 'canceled', 'expired'])

/**
 * Fallback namespace/path for a provider profile.
 *
 * A custom route added through the Models settings page is a `llm-pi-ai`
 * provider profile shaped `providers.<route>.{baseURL, apiKeyEnv, headers}`.
 * These two constants are only the fallback: the directory entry itself
 * reports where its profile lives (`settingsNs` + `settingsPath`), and that
 * report wins — it is what keeps this module working if the owning adapter
 * moves its layout, and it is the same pair the Models page joins against.
 */
const PROVIDER_SETTINGS_NS = 'llm-pi-ai'
const PROVIDER_SETTINGS_PATH = ['providers']

/**
 * Resolve where one provider route lives and how it authenticates.
 *
 * Precedence per field, most specific first:
 *  1. the provider's own profile (`baseURL`, `apiKeyEnv`, `headers`), which is
 *     what a user editing the Models page actually changed;
 *  2. the directory entry the adapter declared (`defaultBaseURL`,
 *     `baseURLEnv`, `nativeAuth.env`), which covers routes with no stored
 *     profile at all.
 *
 * The credential reference is kept as a *reference* string here — this function
 * never resolves the secret, so it stays usable for diagnostics.
 *
 * @param profile - the provider's profile object, or undefined.
 * @param entry - the provider's directory entry, or undefined.
 * @returns `{ baseURL, apiKeyRef, headers }`, each possibly undefined.
 */
function endpointOf(profile, entry) {
  const baseURL = nonEmpty(profile?.baseURL) ?? nonEmpty(entry?.defaultBaseURL)
  const apiKeyRef = nonEmpty(profile?.apiKeyEnv)
    ?? entry?.nativeAuth?.env?.find((name) => nonEmpty(name) !== undefined)
  const headers = profile?.headers !== undefined && typeof profile.headers === 'object' ? { ...profile.headers } : {}
  return { baseURL, apiKeyRef, headers }
}

/** Trim a value to a non-empty string, or undefined. */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Read one provider's profile out of the settings mirror.
 *
 * The mirror is `describe()`'s output: one descriptor per active profile entry,
 * keyed by `ns`, with the live merged `value` inside. Where the provider lives
 * inside that document is taken from the directory entry — declared routes
 * report `settingsNs` and `settingsPath` (pi-ai reports
 * `["providers", <route>]`) — falling back to the pi-ai layout only when nothing
 * more specific was declared.
 *
 * A missing settings service, a missing namespace, or a provider with no stored
 * profile all mean "no profile" rather than an error: a declared route may be
 * authenticated purely from its directory entry.
 *
 * @param settings - the host settings service, or undefined.
 * @param provider - the provider route id.
 * @param entry - that provider's directory entry, which locates the profile.
 * @returns the profile object, or undefined.
 */
function profileOf(settings, provider, entry) {
  if (settings === undefined || settings === null || typeof settings.describe !== 'function') return undefined
  const ns = nonEmpty(entry?.settingsNs) ?? PROVIDER_SETTINGS_NS
  // The declared path already ends at the route (`["providers", <route>]`), so
  // an empty path means "this section IS the profile object".
  const path = Array.isArray(entry?.settingsPath) ? entry.settingsPath : PROVIDER_SETTINGS_PATH
  let descriptors
  try {
    descriptors = settings.describe()
  } catch {
    return undefined
  }
  if (!Array.isArray(descriptors)) return undefined
  const descriptor = descriptors.find((candidate) => candidate?.ns === ns)
  const value = descriptor?.value
  if (value === undefined || value === null || typeof value !== 'object') return undefined
  let node = value
  for (const segment of path) {
    node = node?.[segment]
    if (node === undefined || node === null) return undefined
  }
  // A path that stops one level above the route still resolves, which keeps
  // this tolerant of an adapter that reports `["providers"]` and leaves the
  // route key to the caller.
  if (!Array.isArray(entry?.settingsPath) || entry.settingsPath.length === 0) {
    if (node?.[provider] !== undefined) node = node[provider]
  }
  return node !== undefined && node !== null && typeof node === 'object' ? node : undefined
}

/**
 * Resolve the secret for one credential reference.
 *
 * Mirrors the provider adapter's own lookup order — the `credentials` service
 * first, then the inherited environment — so a key that works for chat works
 * here too, including one exported rather than stored.
 *
 * @param ctx - the plugin context, for `get('credentials')`.
 * @param ref - the credential reference (e.g. `YYYY_I_API_KEY`).
 * @returns the secret.
 * @throws GatewayError 500 when the reference exists but resolves to nothing.
 */
async function resolveSecret(ctx, ref) {
  const credentials = ctx.get?.('credentials')
  if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
    const hit = await credentials.resolve(ref)
    const value = nonEmpty(hit?.value)
    if (value !== undefined) return value
  }
  const fromEnv = nonEmpty(process.env?.[ref])
  if (fromEnv !== undefined) return fromEnv
  throw new GatewayError(
    500,
    `the provider credential ${ref} is not set; store it from Settings -> Models or export it`,
    'api_error',
    'missing_credential',
  )
}

/**
 * One provider route, ready to be called.
 *
 * @param ctx - the plugin context.
 * @param provider - the provider route id a caller addressed.
 * @param entry - its directory entry, when the adapter declared one.
 * @param settings - the host settings service, when mounted.
 * @returns `{ baseURL, apiKeyRef, headers, secret }` with the secret resolved.
 */
async function upstreamOf(ctx, provider, entry, settings) {
  const profile = profileOf(settings, provider, entry)
  const { baseURL, apiKeyRef, headers } = endpointOf(profile, entry)
  if (baseURL === undefined) {
    throw new GatewayError(
      500,
      `provider ${JSON.stringify(provider)} has no endpoint; set baseURL in Settings -> Models`,
      'api_error',
      'missing_endpoint',
    )
  }
  if (apiKeyRef === undefined) {
    throw new GatewayError(
      500,
      `provider ${JSON.stringify(provider)} has no credential reference; set an API key in Settings -> Models`,
      'api_error',
      'missing_credential',
    )
  }
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKeyRef, headers, secret: await resolveSecret(ctx, apiKeyRef) }
}

/**
 * Join a provider base URL with a gateway-side path suffix.
 *
 * The suffix is always ours (`/images/generations`), never caller-supplied, so
 * a caller cannot redirect the upstream call by sending a crafted model id.
 * @param baseURL - normalized provider endpoint.
 * @param suffix - the gateway's own path.
 */
function joinURL(baseURL, suffix) {
  return `${baseURL}${suffix}`
}

/**
 * Make one upstream JSON call and return the parsed body.
 *
 * Non-2xx is translated into a `GatewayError` that keeps the upstream's own
 * status and message: a caller debugging `model_not_found` needs to see that
 * the upstream said it, not a generic 502 from the gateway.
 *
 * @param url - absolute upstream URL.
 * @param init - fetch init, plus our own timeout and abort signal.
 * @returns the parsed JSON body.
 */
async function upstreamJson(url, { method = 'GET', headers = {}, body, signal, timeoutMs }) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetch(url, { method, headers, body, signal: composed })
  } catch (cause) {
    const timedOut = cause?.name === 'TimeoutError' || cause?.name === 'AbortError'
    throw new GatewayError(
      timedOut ? 504 : 502,
      timedOut ? `upstream did not answer within ${Math.round(timeoutMs / 1000)}s` : `upstream request failed: ${errorMessage(cause)}`,
      'upstream_error',
      timedOut ? 'upstream_timeout' : 'upstream_unreachable',
    )
  }
  const text = await response.text()
  let parsed
  try {
    parsed = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new GatewayError(
      502,
      `upstream returned non-JSON (HTTP ${response.status}): ${text.slice(0, 300)}`,
      'upstream_error',
      'upstream_not_json',
    )
  }
  if (!response.ok) {
    throw new GatewayError(
      response.status,
      upstreamMessage(parsed) ?? `upstream answered HTTP ${response.status}`,
      'upstream_error',
      upstreamCode(parsed) ?? `upstream_http_${response.status}`,
    )
  }
  return parsed
}

/** Pull the message out of either upstream error shape we have observed. */
function upstreamMessage(payload) {
  const direct = payload?.error?.message ?? payload?.message ?? payload?.msg
  if (typeof direct === 'string' && direct !== '') return direct
  if (typeof payload?.error === 'string' && payload.error !== '') return payload.error
  return undefined
}

/** Pull a machine code out of an upstream error body. */
function upstreamCode(payload) {
  const code = payload?.error?.code ?? payload?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** Collapse an unknown thrown value into a message. */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Normalize one generated image into a single `url`.
 *
 * The upstream has been observed returning all three shapes for the same
 * endpoint — a hosted `url`, a `download_url` valid after the hosted one
 * expires, and inline `b64_json` — and which one appears is the upstream's
 * choice, not something a caller can select. So all three are accepted and
 * collapsed, in that order of durability: `url` first because it is what every
 * OpenAI client already understands, `download_url` next because it is the one
 * that outlives it, and `b64_json` last as a data URI so a caller that asked
 * for inline bytes still gets something fetchable.
 *
 * @param item - one entry of the upstream `data` array.
 * @returns an OpenAI-shaped image object, or undefined when it carries no image.
 */
function normalizeImage(item) {
  if (item === null || typeof item !== 'object') return undefined
  const url = nonEmpty(item.url) ?? nonEmpty(item.download_url) ?? nonEmpty(item.video_url)
  if (url !== undefined) {
    // Keep the upstream's other descriptive fields: they are additive for an
    // OpenAI client and losing `format`/`mime_type` would make the response
    // less useful than the upstream already made it.
    return { ...item, url }
  }
  const base64 = nonEmpty(item.b64_json) ?? nonEmpty(item.b64)
  if (base64 === undefined) return undefined
  const mediaType = nonEmpty(item.mime_type) ?? mimeForFormat(item.format)
  return { ...item, url: `data:${mediaType};base64,${base64}` }
}

/** Guess a media type from an upstream `format` field. */
function mimeForFormat(format) {
  switch (String(format ?? '').toLowerCase()) {
    case 'png': return 'image/png'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    default: return 'image/jpeg'
  }
}

/**
 * Normalize an upstream video task body into a flat, pollable shape.
 *
 * The upstream wraps the task in `{code, data: {...}}` and puts the interesting
 * fields one level down, while the submit reply puts `task_id` at the top. A
 * downstream client should not have to know that, so the status, progress, URL
 * and failure reason are lifted to the top level and the original body is kept
 * under `data` for anything this gateway does not model.
 *
 * The URL field is the other moving part: it has been seen as `url`,
 * `video_url`, and nested one level deeper as `data.data.url`, so all three are
 * checked rather than picking one.
 *
 * @param payload - the parsed upstream body.
 * @returns a flat object carrying at least `task_id` and `status`.
 */
function normalizeVideoTask(payload) {
  const inner = payload?.data !== undefined && payload.data !== null && typeof payload.data === 'object' ? payload.data : {}
  const rawStatus = nonEmpty(inner.status) ?? nonEmpty(payload?.status)
  const status = rawStatus === undefined ? undefined : normalizeVideoStatus(rawStatus)
  const taskId = nonEmpty(inner.task_id) ?? nonEmpty(payload?.task_id) ?? nonEmpty(inner.id) ?? nonEmpty(payload?.id)
  const url = nonEmpty(inner.result_url)
    ?? nonEmpty(inner.url)
    ?? nonEmpty(inner.video_url)
    ?? nonEmpty(inner?.data?.result_url)
    ?? nonEmpty(inner?.data?.url)
    ?? nonEmpty(inner?.data?.video_url)
    ?? nonEmpty(inner?.content?.video_url)
    ?? nonEmpty(payload?.result_url)
    ?? nonEmpty(payload?.url)
    ?? nonEmpty(payload?.video_url)
  const progress = inner.progress ?? payload?.progress
  const failReason = nonEmpty(inner.fail_reason) ?? nonEmpty(payload?.fail_reason)
  return {
    task_id: taskId,
    /**
     * Lowercased canonical status: `not_start`, `in_progress`, `success`,
     * `failure`. A downstream poller switches on this instead of matching the
     * upstream's own spelling, which differs between the submit reply
     * (`queued`) and the poll reply (`NOT_START`).
     */
    status,
    progress,
    url,
    fail_reason: failReason,
    // Kept verbatim so nothing the upstream said is lost.
    data: payload,
  }
}

/**
 * Fold an upstream status spelling onto the canonical set.
 *
 * Unknown spellings are passed through lowercased rather than guessed into
 * success or failure: a caller that sees an unexpected status can still act on
 * it, whereas a wrong terminal verdict would finish a task that is still
 * running.
 * @param raw - the upstream's own spelling.
 */
function normalizeVideoStatus(raw) {
  const normalized = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (SUCCESS_STATUSES.has(normalized)) return 'success'
  if (FAILURE_STATUSES.has(normalized)) return 'failure'
  if (PENDING_STATUSES.has(normalized)) return 'in_progress'
  return normalized
}

/** Whether a normalized status is still pending. */
function isPending(status) {
  return status === 'in_progress' || status === 'not_start'
}

export {
  IMAGES_PATH,
  VIDEO_PATH,
  IMAGE_TIMEOUT_MS,
  VIDEO_SUBMIT_TIMEOUT_MS,
  VIDEO_POLL_TIMEOUT_MS,
  PROVIDER_SETTINGS_NS,
  endpointOf,
  profileOf,
  resolveSecret,
  upstreamOf,
  joinURL,
  upstreamJson,
  normalizeImage,
  normalizeVideoTask,
  normalizeVideoStatus,
  isPending,
  upstreamMessage,
  nonEmpty,
}
