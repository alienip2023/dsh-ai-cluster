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
