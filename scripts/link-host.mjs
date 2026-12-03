/**
 * Link the running DSH installation's `@deepseek-ai/*` packages into
 * `./node_modules`, so the test suites exercise the real host surfaces.
 *
 * The plugin has no runtime dependencies of its own, and the repository does
 * not commit `node_modules`. Tests still import `@deepseek-ai/dsh-llm`,
 * `@deepseek-ai/cordis` and `@deepseek-ai/schemastery`, because the whole
 * point of `adapter-real.test.mjs` and `host-compat.test.mjs` is that DSH's
 * own validators — not a mock — decide whether a value is acceptable.
 *
 * A junction (Windows) or symlink (POSIX) is used instead of a copy: the
 * package's own dependencies then resolve from its real location inside the
 * installation, and the tests always run against the exact version the user
 * has installed. Re-run this after a DSH upgrade; stale links are replaced.
 *
 * Usage:
 *   node scripts/link-host.mjs [DSH_INSTALL_DIR]
 *   DSH_INSTALL_DIR=/path/to/dsh node scripts/link-host.mjs
 *
 * With no argument the script probes the usual desktop install locations.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Packages the suites or `lib/` import directly, plus the peers they need. */
const NEEDED = [
  'cordis',
  'schemastery',
  'dsh-llm',
  'dsh-home-paths',
  'dsh-host-webserver',
  'dsh-client-locale',
  'dsh-client-ui-settings',
  'dsh-attachment',
]

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Candidate installation roots, in probe order. */
function candidates() {
  const explicit = process.argv[2] ?? process.env.DSH_INSTALL_DIR
  if (explicit !== undefined && explicit !== '') return [resolve(explicit)]
  const local = process.env.LOCALAPPDATA
  return [
    // Windows desktop install.
    ...(local === undefined ? [] : [join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh')]),
    // macOS desktop install.
    '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh',
    // A source checkout or a Linux install placed by hand.
    join(homedir(), '.dsh', 'runtimes', 'dsh'),
  ]
}

const root = candidates().find((path) => existsSync(join(path, 'package.json')))
if (root === undefined) {
  console.error('link-host: could not find a DSH installation.')
  console.error('Pass one explicitly: node scripts/link-host.mjs <dsh-install-dir>')
  console.error('The directory is the one holding DSH\'s own package.json and node_modules/@deepseek-ai.')
  process.exit(1)
}

const hostPackages = join(root, 'node_modules', '@deepseek-ai')
const destination = join(repo, 'node_modules', '@deepseek-ai')
mkdirSync(destination, { recursive: true })

let linked = 0
let missing = 0
for (const name of NEEDED) {
  const from = join(hostPackages, name)
  if (!existsSync(from)) {
    console.warn(`link-host: ${name} is not installed in ${root} — skipped`)
    missing += 1
    continue
  }
  const to = join(destination, name)
  // Remove a stale link first: a DSH upgrade can move the installation, and a
  // dangling junction would make the failure look like a missing dependency.
  rmSync(to, { recursive: true, force: true })
  symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir')
  linked += 1
}

// Report the version actually linked: the suites are only meaningful against
// the host they are meant to match.
const version = (() => {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
})()

console.log(`link-host: ${linked} package(s) linked from dsh ${version ?? 'unknown'} at ${root}`)
if (missing > 0) console.log(`link-host: ${missing} package(s) unavailable; suites that import them will fail`)
