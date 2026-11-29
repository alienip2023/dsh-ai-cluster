import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { apply } from '../../lib/index.js'
import { makeCtx } from './_plugin-ctx.js'

test('host cleanup drains the hub ledger and repeated cleanup joins the same write', { timeout: 10_000 }, async (t) => {
  const ctx = makeCtx()
  let registrations = 0
  const register = () => {
    registrations++
    return () => { registrations-- }
  }
  ctx.webServer = { register, registerUpgrade: register }
  ctx.tools = { register }
  const handles = apply(ctx, {
    role: 'hub', stateDir: ctx.stateDir, listenPort: 0, discoveryEnabled: false,
    audit: { enabled: false }, systemPrompt: false,
  })
  const ledger = handles.hub.registry.assignmentLedger
  const { promise: atRename, resolve: beginRename } = Promise.withResolvers()
  const { promise: canRename, resolve: release } = Promise.withResolvers()
  t.after(async () => {
    release()
    await handles.dispose()
    await ledger.flush()
    ctx.cleanup()
  })

  const file = path.join(ctx.stateDir, 'assignment-ledger.json')
  ledger.record({ taskId: 'old', nodeId: 'worker', status: 'completed' })
  await ledger.flush()
  const rename = fs.promises.rename
  let checkpoints = 0
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === file) {
      checkpoints++
      beginRename()
      await canRename
    }
    return rename(from, to)
  })
  ledger.record({ taskId: 'last', nodeId: 'worker', status: 'completed' })
  await atRename

  // Cordis collects disposers from an iterable returned by a plugin's apply.
  assert.equal(typeof handles[Symbol.iterator], 'function')
  const [hostDispose, extra] = [...handles]
  assert.equal(extra, undefined)
  const firstDisposal = hostDispose()
  assert.equal(handles.dispose(), firstDisposal)
  assert.equal(registrations, 0)
  let finished = false
  void Promise.resolve(firstDisposal).then(() => { finished = true })
  await setImmediate()
  assert.equal(finished, false)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(row => row.taskId), ['old'])
  release()
  await firstDisposal
  assert.equal(checkpoints, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(row => row.taskId), ['old', 'last'])
})
