import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createReliableLink, REL_ACK, REL_FRAME } from '../lib/reliable-link.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-durable-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'store.json')
  const disk = () => JSON.parse(readFileSync(file, 'utf8'))
  return { dir, file, disk }
}

test('async fleet enqueues share durable storage before any frame leaves', async t => {
  const { file, disk } = fixture(t)
  let writes = 0
  const sent = []
  const link = createReliableLink({ self: 'hub', file, ready: () => true,
    send(peer, type, data) {
      assert.ok(disk().out[data.rid], 'enqueue must be on disk before send')
      sent.push([peer, type, data.rid])
      return true
    } })
  link.post('offline', 'test/sentinel', { toJSON() { writes++; return {} } }, { rid: 'sentinel' })
  sent.length = 0
  writes = 0
  const promises = Array.from({ length: 128 }, (_, i) => link.postAsync(`node${i % 16}`, 'work/handoff', { i }, { rid: `r${i}` }))
  assert.equal(sent.length, 0)
  link.peerReady('node0')
  link.tick()
  assert.equal(sent.filter(([, , rid]) => rid !== 'sentinel').length, 0)
  await Promise.all(promises)
  assert.equal(sent.filter(([, , rid]) => rid !== 'sentinel').length, 128)
  assert.ok(writes <= 3, `128 enqueues used ${writes} checkpoints`)
  assert.equal(Object.keys(disk().out).length, 129)
  t.diagnostic(`128 enqueues checkpoint count ${writes}`)
  link.flush()
})

test('parallel receipts share a checkpoint and ACK only after durable recording', async t => {
  const { file, disk } = fixture(t)
  let writes = 0, handled = 0, acked = 0
  const link = createReliableLink({ self: 'hub', file, ready: () => false,
    deliver() { handled++ }, send(peer, type, data) {
      assert.equal(type, REL_ACK)
      assert.ok(Object.hasOwn(disk().seen, '\0' + JSON.stringify([peer, data.rid])))
      acked++
      return true
    } })
  link.post('offline', 'test/sentinel', { toJSON() { writes++; return {} } }, { rid: 'sentinel' })
  writes = 0
  const frames = Array.from({ length: 128 }, (_, i) => ({ rid: `in${i}`, type: 'work/result', data: {} }))
  const results = frames.map(frame => link.receive('node', REL_FRAME, frame))
  await Promise.resolve()
  assert.equal(acked, 0)
  assert.equal(await link.receive('node', REL_FRAME, frames[0]), 'in-flight')
  await Promise.all(results)
  assert.equal(handled, 128)
  assert.equal(acked, 128)
  assert.equal(writes, 1)
  assert.equal(await link.receive('node', REL_FRAME, frames[0]), 'duplicate')
  assert.equal(handled, 128)
})

test('failed batched admissions send nothing and can reuse the same ids', async t => {
  const { dir } = fixture(t)
  const blocked = join(dir, 'blocked')
  const link = createReliableLink({ self: 'hub', file: join(blocked, 'store.json'), ready: () => true,
    send() { assert.fail('uncommitted frame sent') } })
  writeFileSync(blocked, '')
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => link.postAsync('offline', 'work/handoff', {}, { rid: `r${i}` })))
  assert.ok(results.every(result => result.status === 'rejected'))
  assert.deepEqual(link.pending(), [])
  renameSync(blocked, join(dir, 'unblocked'))
  const rid = await link.postAsync('offline', 'work/handoff', {}, { rid: 'r0' })
  assert.equal(rid, 'r0')
})

test('flush commits pending asynchronous sends and duplicate enqueues send only once', async t => {
  const { file, disk } = fixture(t)
  let sends = 0
  const link = createReliableLink({ self: 'hub', file, ready: () => true, send() { sends++; return true } })
  const a = link.postAsync('node', 'work/handoff', {}, { rid: 'same' })
  const b = link.postAsync('node', 'work/handoff', {}, { rid: 'same' })
  link.flush()
  assert.ok(disk().out.same)
  assert.deepEqual(await Promise.all([a, b]), ['same', 'same'])
  assert.equal(sends, 1)
})

test('synchronous API remains durable alongside a pending batch', async t => {
  const { file, disk } = fixture(t)
  const link = createReliableLink({ self: 'hub', file, ready: () => false, send() {} })
  const pending = link.postAsync('node', 'work/handoff', {}, { rid: 'pending' })
  assert.equal(link.post('node', 'work/handoff', {}, { rid: 'pending' }), 'pending')
  assert.ok(disk().out.pending)
  await pending
  link.flush()
})

test('offline admission and restart reject stale ACKs until the first transmission', async t => {
  const { file, disk } = fixture(t)
  let online = false
  const sent = []
  const create = () => createReliableLink({ self: 'hub', file, ready: () => online,
    send(peer, type, frame) { sent.push([peer, type, frame.rid]); return true }, deliver() {} })
  const first = create()
  const rid = await first.postAsync('worker', 'work/result', { id: 'task' })
  await first.receive('worker', REL_ACK, { rid })
  assert.equal(disk().out[rid].tries, 0)
  const restarted = create()
  await restarted.receive('worker', REL_ACK, { rid })
  online = true
  restarted.peerReady('worker')
  assert.deepEqual(sent, [['worker', REL_FRAME, rid]])
  await restarted.receive('worker', REL_ACK, { rid })
  assert.deepEqual(disk().out, {})
})

test('a stale ACK during admission cannot silently discard the pending work result', async t => {
  const { file, disk } = fixture(t)
  const sent = []
  const link = createReliableLink({ self: 'worker', file, ready: () => true,
    send(peer, type, frame) { sent.push([peer, type, frame.rid]); return true }, deliver() {} })
  const rid = 'result-retry'
  const admission = link.postAsync('hub', 'work/result', { id: 'work' }, { rid })
  await link.receive('hub', REL_ACK, { rid })
  assert.equal(await admission, rid)
  assert.deepEqual(sent, [['hub', REL_FRAME, rid]])
  assert.equal(disk().out[rid].type, 'work/result')
  await link.receive('hub', REL_ACK, { rid })
  assert.deepEqual(disk().out, {})
})

test('authenticated origins do not share receipts, even across a restart or hub fallback', async t => {
  const { file } = fixture(t)
  const received = []
  const open = () => createReliableLink({ self: 'target', file, ready: () => false, deliver: m => received.push(m.from), send: () => true })
  const link = open()
  const frame = { rid: 'same', type: 'work/result', from: 'a' }
  assert.deepEqual(await Promise.all(['a', 'b'].map(id => link.receive(id, REL_FRAME, frame))), ['delivered', 'delivered'])
  assert.equal(await open().receive('hub', REL_FRAME, frame), 'duplicate')
  assert.deepEqual(received, ['a', 'b'])
  assert.throws(() => link.post('a', 'work/result', {}, { rid: '' }), /invalid rid/)
  const pending = link.postAsync('a', 'work/result', {}, { rid: 'outgoing' })
  await assert.rejects(link.postAsync('b', 'work/result', {}, { rid: 'outgoing' }), /another route/)
  await pending
})

test('large receipt checkpoints survive rollback, retry, trim and restart at the same count', async t => {
  const { file, disk } = fixture(t)
  const seen = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => ['legacy-' + i, i]))
  writeFileSync(file, JSON.stringify({ out: {}, seen }))
  let deliveries = 0
  let now = 2000
  const open = () => createReliableLink({ self: 'hub', file, now: () => now, seenMax: 1024,
    ready: () => true, send: () => true, deliver() { deliveries++ } })
  const link = open()
  const post = () => link.post('n', 'work/task', { value: '中文' })
  const rid = post()
  await link.receive('n', REL_ACK, { rid })
  assert.deepEqual(disk(), { out: {}, seen })

  // Block replacement of the checkpoint after the tail has been encoded.
  renameSync(file, file + '.old')
  mkdirSync(file)
  const frame = { rid: '带"引号', type: 'work/result' }
  assert.equal(await link.receive('n', REL_FRAME, frame), 'failed')
  rmSync(file, { recursive: true })
  renameSync(file + '.old', file)
  post()
  assert.deepEqual(disk().seen, seen, 'failed receipt must not leak into the next unrelated write')
  link.tick()
  link.tick()
  const saved = disk()
  assert.equal(Object.keys(saved.seen).length, 1024)
  assert.equal(saved.seen['legacy-0'], undefined)
  assert.equal(saved.seen['\0' + JSON.stringify(['n', frame.rid])], now)
  assert.equal(await open().receive('n', REL_FRAME, frame), 'duplicate')
  assert.equal(deliveries, 1)
  now += 8 * 86400_000
  link.tick()
  assert.deepEqual(disk().seen, {})
})
