/**
 * Tests for the image/video relay helpers.
 *
 * `lib/media-relay.js` carries the whole translation layer between the
 * gateway's OpenAI-shaped surface and the providers' own spellings, so the
 * cases here are about two things only: a provider answer that arrives in one
 * shape must leave in the documented one, and a provider answer that carries
 * nothing usable must not be passed off as a result.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  IMAGES_PATH,
  IMAGE_TIMEOUT_MS,
  VIDEO_PATH,
  VIDEO_POLL_TIMEOUT_MS,
  VIDEO_SUBMIT_TIMEOUT_MS,
  isPending,
  joinURL,
  nonEmpty,
  normalizeImage,
  normalizeVideoStatus,
  normalizeVideoTask,
  upstreamMessage,
} from '../lib/media-relay.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

let failures = 0
const test = async (label, fn) => {
  try {
    await fn()
    console.log(`ok   - ${label}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL - ${label}`)
    console.log(`       ${error.message}`)
  }
}

/* --------------------------------- paths --------------------------------- */

await test('the image and video paths are the OpenAI spellings', () => {
  assert.equal(IMAGES_PATH, '/images/generations')
  assert.equal(VIDEO_PATH, '/video/generations')
})

await test('both paths are registered on the router', () => {
  assert.ok(source.includes('IMAGES_PATH'), 'index.js should import IMAGES_PATH')
  assert.ok(source.includes('VIDEO_PATH'), 'index.js should import VIDEO_PATH')
})

await test('the video poll path carries its own :id route', () => {
  // The poll route is what makes a submitted video reachable; without it the
  // submit route returns a task id nothing can ever read back.
  assert.ok(source.includes('videoPollPrefix'), 'index.js should derive a poll prefix')
  assert.match(source, /GET \$\{videoPath\}\/<task_id>/, 'the 404 hint should name the poll route')
})

await test('the timeouts stay ordered: poll < submit', () => {
  // A poll that outlives its submit budget would hold a request open past the
  // point the submit had already given up.
  assert.ok(IMAGE_TIMEOUT_MS > 0)
  assert.ok(VIDEO_SUBMIT_TIMEOUT_MS > 0)
  assert.ok(VIDEO_POLL_TIMEOUT_MS > 0)
  assert.ok(VIDEO_POLL_TIMEOUT_MS < VIDEO_SUBMIT_TIMEOUT_MS)
})

/* --------------------------------- joinURL -------------------------------- */

await test('joinURL appends the suffix to an already-normalised base', () => {
  assert.equal(joinURL('https://api.example.com/v1', '/images/generations'),
    'https://api.example.com/v1/images/generations')
})

await test('the base is stripped of trailing slashes before it reaches joinURL', () => {
  // `joinURL` is plain concatenation by design (the suffix is the gateway's own
  // constant, so a caller cannot redirect the upstream). That only produces one
  // slash because `upstreamOf` normalises the provider base first — this guard
  // keeps the two halves of that contract from drifting apart.
  const relay = readFileSync(join(here, '..', 'lib', 'media-relay.js'), 'utf8')
  assert.ok(relay.includes("baseURL.replace(/\\/+$/, '')"),
    'upstreamOf must strip trailing slashes from the provider base')
})

await test('joinURL keeps a base that has no path', () => {
  assert.equal(joinURL('https://api.example.com', '/videos'), 'https://api.example.com/videos')
})

await test('joinURL keeps a nested base path intact', () => {
  assert.equal(joinURL('https://gw.example.com/openai/v1', '/x'),
    'https://gw.example.com/openai/v1/x')
})

/* ------------------------------- normalizeImage ---------------------------- */

await test('normalizeImage accepts `url` and keeps the other fields', () => {
  const out = normalizeImage({ url: 'https://cdn/x.png', revised_prompt: 'p' })
  assert.equal(out.url, 'https://cdn/x.png')
  assert.equal(out.revised_prompt, 'p')
})

await test('normalizeImage falls back to `download_url`', () => {
  assert.equal(normalizeImage({ download_url: 'https://cdn/y.png' }).url, 'https://cdn/y.png')
})

await test('normalizeImage falls back to `video_url`', () => {
  // Some providers answer an image request from a video endpoint.
  assert.equal(normalizeImage({ video_url: 'https://cdn/z.mp4' }).url, 'https://cdn/z.mp4')
})

await test('normalizeImage prefers `url` over the fallbacks', () => {
  const out = normalizeImage({ url: 'a', download_url: 'b', video_url: 'c' })
  assert.equal(out.url, 'a')
})

await test('normalizeImage turns b64_json into a data URI', () => {
  const out = normalizeImage({ b64_json: 'QUJD', mime_type: 'image/webp' })
  assert.equal(out.url, 'data:image/webp;base64,QUJD')
})

await test('normalizeImage guesses the media type from `format`', () => {
  assert.equal(normalizeImage({ b64_json: 'QQ==', format: 'png' }).url, 'data:image/png;base64,QQ==')
  assert.equal(normalizeImage({ b64_json: 'QQ==', format: 'gif' }).url, 'data:image/gif;base64,QQ==')
})

await test('normalizeImage defaults an unknown format to jpeg', () => {
  assert.equal(normalizeImage({ b64_json: 'QQ==', format: 'avif' }).url, 'data:image/jpeg;base64,QQ==')
  assert.equal(normalizeImage({ b64_json: 'QQ==' }).url, 'data:image/jpeg;base64,QQ==')
})

await test('normalizeImage rejects an item with nothing usable', () => {
  assert.equal(normalizeImage({}), undefined)
  assert.equal(normalizeImage({ url: '', b64_json: '   ' }), undefined)
})

await test('normalizeImage rejects a non-object', () => {
  assert.equal(normalizeImage(null), undefined)
  assert.equal(normalizeImage('https://cdn/x.png'), undefined)
})

/* ------------------------------ normalizeVideoTask ------------------------ */

await test('normalizeVideoTask reads a flat task payload', () => {
  const out = normalizeVideoTask({ task_id: 't-1', status: 'succeeded' })
  assert.equal(out.task_id, 't-1')
  assert.equal(out.status, 'success')
})

await test('normalizeVideoTask reads a wrapped task payload', () => {
  // new-api style: the task rides inside `data`.
  const out = normalizeVideoTask({ data: { id: 't-2', status: 'processing' } })
  assert.equal(out.task_id, 't-2')
  assert.equal(out.status, 'in_progress')
})

await test('normalizeVideoTask leaves task_id undefined when the reply carries none', () => {
  // The normaliser reports; the route is what refuses. Keeping the decision in
  // one place is what lets the video submit answer with the upstream's own
  // message instead of a bare 400.
  const out = normalizeVideoTask({ status: 'queued' })
  assert.equal(out.task_id, undefined)
})

await test('the video submit route rejects a reply with no task id', () => {
  assert.ok(source.includes('upstream_no_task'), 'the submit route must refuse a reply with no task')
})

/* ----------------------------- normalizeVideoStatus ----------------------- */

await test('normalizeVideoStatus folds the success spellings', () => {
  for (const raw of ['success', 'SUCCESS', 'succeeded', 'succeed', 'completed', 'finished', 'done', 'ok']) {
    assert.equal(normalizeVideoStatus(raw), 'success', raw)
  }
})

await test('normalizeVideoStatus folds the failure spellings', () => {
  for (const raw of ['fail', 'failed', 'error', 'failure', 'cancelled', 'canceled', 'expired']) {
    assert.equal(normalizeVideoStatus(raw), 'failure', raw)
  }
})

await test('normalizeVideoStatus folds the pending spellings', () => {
  for (const raw of ['queued', 'running', 'processing', 'pending', 'submitted', 'not_start', 'in progress', 'in_progress']) {
    assert.equal(normalizeVideoStatus(raw), 'in_progress', raw)
  }
})

await test('a spelling outside the sets is passed through, never guessed terminal', () => {
  // A wrong terminal verdict would finish a task that is still running, so an
  // unrecognised status must survive as itself.
  assert.equal(normalizeVideoStatus('complete'), 'complete')
  assert.equal(normalizeVideoStatus('queueing'), 'queueing')
  assert.equal(normalizeVideoStatus('  Weird Status '), 'weird_status')
})

await test('isPending covers in_progress and not_start only', () => {
  assert.equal(isPending('in_progress'), true)
  assert.equal(isPending('not_start'), true)
  assert.equal(isPending('success'), false)
  assert.equal(isPending('failure'), false)
})

/* ------------------------------- small helpers ---------------------------- */

await test('nonEmpty trims and rejects blanks', () => {
  assert.equal(nonEmpty('  x  '), 'x')
  assert.equal(nonEmpty('   '), undefined)
  assert.equal(nonEmpty(undefined), undefined)
  assert.equal(nonEmpty(42), undefined)
})

await test('upstreamMessage digs a message out of the usual envelopes', () => {
  assert.equal(upstreamMessage({ error: { message: 'boom' } }), 'boom')
  assert.equal(upstreamMessage({ message: 'plain' }), 'plain')
  assert.equal(upstreamMessage({ error: 'string-error' }), 'string-error')
})

/* -------------------------------------------------------------------------- */

console.log(`\n${failures === 0 ? 'all media-relay cases passed' : failures + ' failed'}`)
process.exit(failures === 0 ? 0 : 1)
