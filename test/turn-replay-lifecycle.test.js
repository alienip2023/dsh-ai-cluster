import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTurnReplay } from '../lib/node/turn-replay.js'

test('active turns survive age and capacity pressure; retention starts at completion', async () => {
  let time = 0
  const replay = createTurnReplay({ ttlMs: 100, maxEntries: 1, now: () => time })
  const hold = Promise.withResolvers()
  const replies = []
  const send = (...result) => replies.push(result)
  const first = replay.run('active', () => hold.promise, send)
  time = 200
  const retry = replay.run('active', () => assert.fail('an active turn was replayed'), send)
  assert.equal(await replay.run('new', () => assert.fail('capacity must not evict an active turn'), send), false)
  hold.resolve(['result', { ok: true }])
  await Promise.all([first, retry])
  time = 299
  await replay.run('active', () => assert.fail('retention started before completion'), send)
  assert.equal(replies.length, 3)
})
