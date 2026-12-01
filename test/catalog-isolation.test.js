import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { probeAvailableModels } from '../lib/node/model-catalog.js'
import { bindRosterReport } from '../lib/roster-report.js'

test('a provider without a response does not hide a healthy model catalog', async () => {
  const llm = {
    listProviders: () => [{ id: 'slow' }, { id: 'healthy' }],
    listModels: id => id === 'slow' ? new Promise(() => {}) : [{ id: 'ready' }],
  }
  const ctx = { get: key => key === 'llm' ? llm : undefined }
  const probe = await Promise.race([probeAvailableModels(ctx, { providerTimeoutMs: 30 }), sleep(180, null)])
  assert.deepEqual(probe?.result?.models.map(({ id }) => id), ['ready'])
})

test('a new connection republishes the last roster immediately', () => {
  const sent = []
  const report = bindRosterReport(undefined, { nodeId: 'w', now: () => 10, send: (_type, data) => { sent.push(data); return true } })
  report({ bots: [{ id: 'a', name: 'A' }] })
  report({ bots: [{ id: 'a', name: 'A' }] })
  assert.equal(sent.length, 1)
  assert.equal(report.republish?.(), true)
  assert.deepEqual(sent[0], sent[1])
})
