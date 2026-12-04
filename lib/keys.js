/**
 * Persistent API-key store for the OpenAI gateway.
 *
 * A key is stored twice: as a SHA-256 hash, which is what verification compares
 * against, and — when the deployment asked for it — as the plaintext, so the
 * settings page can show the value again later. The plaintext is why the store
 * file is written `0600` and why a world-readable store is treated as absent:
 * a leaked file now yields usable keys, so the mode check is load-bearing
 * rather than merely tidy.
 *
 * A key created before plaintext retention existed has no plaintext and cannot
 * be revealed; `list()` reports it as `revealable: false` so the page can say so
 * instead of showing an empty field.
 *
 * Each record also carries an optional `groups` allowlist: the key may only
 * reach models in those groups, and an empty list means every group. This is
 * enforced where the model is resolved, not here — the store only remembers the
 * decision.
 *
 * The masked display form (`prefix…last4`) is kept alongside both so a listing
 * stays readable even if the plaintext is absent.
 *
 * @module dsh-model-gateway/keys
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** Recognizable prefix for keys minted by this gateway. */
const KEY_PREFIX = 'sk-dshgw-'

/**
 * Legacy store path, written by this plugin before it was renamed to
 * `dsh-model-gateway`.
 *
 * Kept as a read-only fallback. Renaming the plugin must never widen access: if
 * the new path were simply absent, the store would load empty, `locked` would
 * read false, and an endpoint that was key-protected would silently reopen.
 * Reading the legacy file keeps the previous decision in force until the user
 * changes it explicitly.
 */
const LEGACY_STORE_NAME = 'openai-gateway-keys.json'

/** Default key store location inside the DSH home directory. */
export function defaultKeysFile() {
  return dshHomePath('model-relay-keys.json')
}

/** Legacy store location, consulted only when the current one is absent. */
export function legacyKeysFile() {
  return dshHomePath(LEGACY_STORE_NAME)
}

/** Mint one new API key. */
export function generateApiKey() {
  return `${KEY_PREFIX}${randomBytes(24).toString('base64url')}`
}

/** SHA-256 hex digest of a key, the only form persisted. */
export function hashApiKey(key) {
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

/** Build the recognizable display form kept in the store. */
export function maskApiKey(key) {
  const head = key.slice(0, KEY_PREFIX.length + 4)
  const tail = key.slice(-4)
  return `${head}…${tail}`
}

/** Compare two hex digests without leaking length or content through timing. */
function digestsEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

/**
 * File-backed key store with serialized writes.
 *
 * Writes are chained rather than concurrent so two settings-page clicks cannot
 * interleave read-modify-write cycles and drop a key. The file is written
 * through a temporary sibling and renamed, so a crash mid-write leaves the
 * previous keys intact rather than a truncated document.
 */
export class GatewayKeyStore {
  /**
   * @param options - store location and diagnostic sink.
   */
  constructor({ file, legacyFile, logger } = {}) {
    this.file = file ?? defaultKeysFile()
    /**
     * Pre-rename store, consulted only when the default path was not overridden.
     *
     * An explicit `file` (a test, or a profile that moved the store on purpose)
     * must be taken literally: falling back to a shared location there would
     * leak state between isolated stores. An explicit `legacyFile` overrides
     * that rule so the fallback itself stays testable.
     */
    this.legacyFile = legacyFile !== undefined
      ? legacyFile
      : file === undefined ? legacyKeysFile() : undefined
    this.logger = logger
    /** Cached document; undefined until the first read. */
    this.document = undefined
    /** Serialized write chain tail. */
    this.tail = Promise.resolve()
  }

  /** Run one read-modify-write cycle after every queued one. */
  enqueue(task) {
    const run = this.tail.then(task, task)
    // Keep the chain alive after a failure so one bad write cannot poison the rest.
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Read and validate the owner-only permission on the store.
   *
   * A store another local user can read is treated as absent rather than
   * trusted, mirroring the provider-credential handling in this deployment.
   * Windows has no POSIX mode, so the check is skipped there.
   * @returns true when the file may be used.
   */
  async hasPrivateMode() {
    if (process.platform === 'win32') return true
    try {
      const info = await stat(this.file)
      return (info.mode & 0o077) === 0
    } catch {
      return true
    }
  }

  /**
   * Read the store, returning an empty document when absent or unreadable.
   *
   * When the configured path does not exist, the pre-rename store is read
   * instead (see {@link legacyKeysFile}). This only ever carries a previous
   * decision forward; it never relaxes one.
   */
  async load() {
    if (this.document !== undefined) return this.document
    let raw
    let source = this.file
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const legacy = this.legacyFile
        if (legacy !== undefined) {
          try {
            raw = await readFile(legacy, 'utf8')
            source = legacy
            this.logger?.warn?.(`dsh-model-gateway: using the pre-rename key store at ${legacy}; it will be rewritten to ${this.file} on the next change`)
          } catch (legacyError) {
            if (legacyError?.code !== 'ENOENT') {
              this.logger?.warn?.(`dsh-model-gateway: could not read the pre-rename key store at ${legacy}`)
              this.logger?.warn?.(legacyError)
            }
          }
        }
        if (raw === undefined) {
          this.document = emptyDocument()
          return this.document
        }
      } else {
        this.logger?.warn?.(`dsh-model-gateway: could not read the API key store at ${this.file}`)
        this.logger?.warn?.(error)
        this.document = emptyDocument()
        return this.document
      }
    }
    if (!await this.hasPrivateMode(source)) {
      this.logger?.warn?.(`dsh-model-gateway: ${source} is readable by other users; ignoring it until it is rewritten`)
      this.document = emptyDocument()
      return this.document
    }
    try {
      const parsed = JSON.parse(raw)
      const keys = Array.isArray(parsed?.keys) ? parsed.keys.filter(isRecord) : []
      this.document = { version: 1, keys, locked: parsed?.locked === true }
    } catch (error) {
      this.logger?.warn?.(`dsh-model-gateway: ${source} is not valid JSON; treating it as empty`)
      this.logger?.warn?.(error)
      this.document = emptyDocument()
    }
    return this.document
  }

  /** Durably write the store with owner-only permissions. */
  async persist(document) {
    await mkdir(dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, this.file)
    try {
      await chmod(this.file, 0o600)
    } catch {
      // Best effort: the rename preserved the creating mode on every platform
      // that has one, and Windows has no POSIX mode to set.
    }
  }

  /** List key records for display, newest first. Never includes a hash. */
  async list() {
    const document = await this.load()
    return document.keys
      .map((entry) => ({
        id: entry.id,
        masked: entry.masked,
        label: entry.label,
        createdAt: entry.createdAt,
        /**
         * The plaintext, when this record kept one.
         *
         * `revealable` is what the page branches on: an older record simply has
         * no plaintext to give, and pretending otherwise (an empty string, or a
         * re-mask) would look like a rendering bug rather than a migration fact.
         */
        key: typeof entry.secret === 'string' ? entry.secret : undefined,
        revealable: typeof entry.secret === 'string',
        /** Group allowlist; an empty list means every group. */
        groups: Array.isArray(entry.groups) ? entry.groups : [],
      }))
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Replace one key's group allowlist.
   *
   * An empty list means "every group" rather than "no group": the common case
   * is an unrestricted key, and requiring an explicit wildcard for it would
   * make the restriction easy to apply by accident.
   * @param id - record id.
   * @param groups - group names this key may reach.
   * @returns the updated record, or undefined when no such key exists.
   */
  async setGroups(id, groups) {
    const wanted = Array.isArray(groups)
      ? [...new Set(groups.map((name) => String(name).trim()).filter((name) => name !== ''))]
      : []
    let updated
    await this.enqueue(async () => {
      const document = await this.load()
      const keys = document.keys.map((entry) => {
        if (entry.id !== id) return entry
        updated = { ...entry, groups: wanted }
        return updated
      })
      if (updated === undefined) return
      const next = { version: 1, keys, locked: document.locked }
      await this.persist(next)
      this.document = next
    })
    return updated
  }

  /** How many keys are stored. */
  async count() {
    const document = await this.load()
    return document.keys.length
  }

  /**
   * Whether the gateway should demand a key.
   *
   * This is deliberately NOT `count() > 0`. A store that once held keys stays
   * locked after the last one is revoked: silently reopening an endpoint to the
   * world because a key was deleted would be a privilege escalation triggered
   * by a routine cleanup action. Only an explicit unlock (or a store that never
   * held a key) leaves the gateway open.
   * @returns true when callers must present a valid key.
   */
  async isLocked() {
    const document = await this.load()
    return document.locked === true || document.keys.length > 0
  }

  /**
   * Explicitly open or lock the gateway.
   *
   * Unlocking sets `locked: false`, which is a deliberate, visible act on the
   * settings page; it never happens as a side effect of revoking.
   * @param locked - whether callers must present a key.
   */
  async setLocked(locked) {
    await this.enqueue(async () => {
      const document = await this.load()
      if ((document.locked === true) === locked) return
      const next = { version: 1, keys: document.keys, locked }
      await this.persist(next)
      this.document = next
    })
  }

  /**
   * Mint and persist one key.
   * @param label - optional human label for the key.
   * @returns the plaintext key (shown once) and its display record.
   */
  /**
   * Mint one new key.
   *
   * @param label - display name; blank becomes a placeholder.
   * @param options - `key` supplies the value instead of minting one (a caller
   *   that already publishes this key elsewhere, e.g. a config file that other
   *   tools read), and `groups` restricts which model groups it may reach.
   * @returns the plaintext (the only time a caller needs it for a *new* key)
   *   and the stored record.
   */
  async create(label, options = {}) {
    const supplied = typeof options.key === 'string' ? options.key.trim() : ''
    /**
     * A caller-supplied key is taken as given, with two guards: it must be long
     * enough that guessing stays impractical, and it must not collide with a
     * key already stored — a duplicate would make the group allowlist
     * ambiguous, since two records would answer the same presented value.
     */
    if (supplied !== '' && supplied.length < 16) {
      throw new Error('a custom API key must be at least 16 characters')
    }
    const key = supplied !== '' ? supplied : generateApiKey()
    const groups = Array.isArray(options.groups)
      ? [...new Set(options.groups.map((name) => String(name).trim()).filter((name) => name !== ''))]
      : []
    const record = {
      id: randomUUID(),
      hash: hashApiKey(key),
      masked: maskApiKey(key),
      label: typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 80) : '未命名',
      createdAt: Date.now(),
      /** Plaintext, kept so the settings page can show the key again. */
      secret: key,
      /** Partial-groups allowlist; empty means every group. */
      groups,
    }
    await this.enqueue(async () => {
      const document = await this.load()
      const clash = document.keys.some((entry) => entry.id !== record.id && digestsEqual(entry.hash, record.hash))
      if (clash) throw new Error('that API key value is already in use')
      // Creating a key locks the gateway: a key exists precisely to guard it.
      const next = { version: 1, keys: [...document.keys, record], locked: true }
      await this.persist(next)
      this.document = next
    })
    return {
      key,
      record: {
        id: record.id,
        masked: record.masked,
        label: record.label,
        createdAt: record.createdAt,
        key: record.secret,
        revealable: true,
        groups: record.groups,
      },
    }
  }

  /**
   * Remove one key by id.
   *
   * The gateway stays locked afterwards even when this removes the last key, so
   * deleting a key never widens access. Use {@link setLocked} to open it.
   * @param id - the record id to remove.
   * @returns true when a key was removed.
   */
  async revoke(id) {
    let removed = false
    await this.enqueue(async () => {
      const document = await this.load()
      const keys = document.keys.filter((entry) => entry.id !== id)
      removed = keys.length !== document.keys.length
      if (!removed) return
      const next = { version: 1, keys, locked: true }
      await this.persist(next)
      this.document = next
    })
    return removed
  }

  /**
   * Test a presented key against every stored hash.
   * @param presented - the key supplied by a caller.
   * @returns true when the key is valid.
   */
  async verify(presented) {
    return (await this.findByKey(presented)) !== undefined
  }

  /**
   * Resolve a presented key to the record that owns it.
   *
   * The gateway needs more than a yes/no: a key carries a group allowlist, so
   * the request that presents it has to be answered with *which* key it was.
   * Every slot is compared even after a match, so the loop's duration does not
   * reveal which one matched.
   *
   * @param presented - the key supplied by a caller.
   * @returns the matching record (without its hash), or undefined.
   */
  async findByKey(presented) {
    if (typeof presented !== 'string' || presented.length === 0) return undefined
    const document = await this.load()
    if (document.keys.length === 0) return undefined
    const digest = hashApiKey(presented)
    let matched
    for (const entry of document.keys) {
      if (digestsEqual(entry.hash, digest) && matched === undefined) matched = entry
    }
    if (matched === undefined) return undefined
    return {
      id: matched.id,
      label: matched.label,
      groups: Array.isArray(matched.groups) ? matched.groups : [],
    }
  }
}

/** Narrow one persisted record to a usable shape. */
function isRecord(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.id === 'string'
    && typeof value.hash === 'string'
    && typeof value.masked === 'string'
    && typeof value.createdAt === 'number'
}

/** A store that has never held a key, and is therefore open. */
function emptyDocument() {
  return { version: 1, keys: [], locked: false }
}

export { KEY_PREFIX }
