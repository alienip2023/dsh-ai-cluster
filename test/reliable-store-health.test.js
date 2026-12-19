import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createReliableLink, REL_FRAME } from '../lib/reliable-link.js'

test('a malformed outbox is preserved, and no new work is accepted or acknowledged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-outbox-health-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'outbox.json')
  writeFileSync(file, '{invalid')
  const link = createReliableLink({ file, self: 'hub', send: () => assert.fail('sent'), ready: () => true,
    deliver: () => assert.fail('delivered with an unavailable receipt store') })
  assert.throws(() => link.post('worker', 'work/request', {}), /store unavailable/)
  assert.equal(await link.receive('worker', REL_FRAME, { rid: 'request', type: 'work/result' }), 'failed')
  assert.equal(readFileSync(file, 'utf8'), '{invalid')
  assert.equal(link.metrics().storeAvailable, false)
})

test('outbox reports pending count and oldest age without listing payloads', () => {
  let time = 10
  const link = createReliableLink({ self: 'hub', send: () => false, ready: () => false, deliver() {}, now: () => time })
  link.post('worker', 'work/request', { text: 'fixture' })
  time = 45
  assert.deepEqual(link.metrics(), { storeAvailable: true, pending: 1, oldestPendingMs: 35, writeFailures: 0 })
})

test('fleet ACKs share a checkpoint without delaying durable sends or receipts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-fleet-ack-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'outbox.json')
  const disk = () => JSON.parse(readFileSync(file, 'utf8'))
  let writes = 0
  const sent = new Set()
  const link = createReliableLink({ self: 'hub', file, ready: () => true,
    send(peer, type, frame) { sent.add(frame.rid); return true }, deliver() {} })
  // A sentinel serialized with each checkpoint counts actual writes without mocking fs.
  link.post('offline', 'test/msg', { toJSON() { writes++; return {} } }, { rid: 'keep' })
  for (let i = 0; i < 64; i++) link.post(`n${i % 16}`, 'test/msg', {}, { rid: `id-${i}` })
  assert.equal(sent.size, 65) // including the sentinel whose ACK arrives separately
  writes = 0
  const acks = Array.from({ length: 64 }, (_, i) => link.receive(`n${i % 16}`, 'rel/ack', { rid: `id-${i}` }))
  await Promise.all(acks)
  t.diagnostic(`64 ACKs: ${writes} outbox checkpoints`)
  assert.equal(writes, 1)
  assert.deepEqual(Object.keys(disk().out), ['keep'])
  await link.receive('other', 'rel/ack', { rid: 'keep' })
  assert.equal(writes, 1)
  const ack = link.receive('offline', 'rel/ack', { rid: 'keep' })
  link.post('new', 'test/msg', {}, { rid: 'new' })
  assert.deepEqual(Object.keys(disk().out), ['new'])
  await ack
  const last = link.receive('new', 'rel/ack', { rid: 'new' })
  link.flush()
  assert.deepEqual(disk().out, {})
  await last
})

test('restart before ACK cleanup can only replay the same durable receipt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-ack-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'out.json')
  const receipts = join(dir, 'receipts.json')
  let frame, count = 0
  const sender = file => createReliableLink({ self: 'hub', file, ready: () => true,
    send: (_, type, data) => { frame = data; return true } })
  const receiver = () => createReliableLink({ self: 'node', file: receipts, deliver: () => { count++ }, send: () => true })
  const hub = sender(out)
  const rid = hub.post('node', 'test/message', {})
  assert.equal(await receiver().receive('hub', REL_FRAME, frame), 'delivered')
  const cleanup = hub.receive('node', 'rel/ack', { rid })
  const snapshot = join(dir, 'restart.json')
  writeFileSync(snapshot, readFileSync(out))
  await cleanup
  frame = undefined
  const restarted = sender(snapshot)
  restarted.peerReady('node')
  assert.equal(frame.rid, rid)
  assert.equal(await receiver().receive('hub', REL_FRAME, frame), 'duplicate')
  assert.equal(count, 1)
  await restarted.receive('node', 'rel/ack', { rid })
  assert.deepEqual(sender(snapshot).pending(), [])
})
