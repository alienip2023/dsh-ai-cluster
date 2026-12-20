import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../../lib/index.js'
import { clusterMode } from '../../src/plugin/cluster-mode.js'
import { makeCtx } from './_plugin-ctx.js'

function host(t) {
  const ctx = makeCtx()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = ctx.stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    ctx.cleanup()
  })
  const routes = new Map()
  ctx.webServer = { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } }
  const call = async (path, body, remoteAddress = '127.0.0.1') => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
      { method: body ? 'POST' : 'GET', headers: {}, socket: { remoteAddress } })
    const result = {}
    await routes.get('/api/remote-agent/setup/' + path)(req, {
      writeHead(code) { result.code = code },
      end(data) { result.body = JSON.parse(data) },
    })
    return result
  }
  return { ctx, routes, call, file: join(ctx.stateDir, 'cluster-mode.json') }
}

test('fresh auto starts setup only; a local choice is shared and requires a restart', async t => {
  const { ctx, routes, call, file } = host(t)
  const plugin = apply(ctx, { role: 'auto', stateDir: ctx.stateDir })
  assert.equal(plugin.hub, undefined)
  assert.equal(plugin.worker, undefined)
  assert.equal(ctx.services.size, 0)
  assert.ok([...routes.keys()].every(key => key.startsWith('/api/remote-agent/setup/')))
  const other = clusterMode(ctx, () => false)
  assert.deepEqual((await call('state')).body.clusterMode, { firstRun: true, active: 'standalone', selected: 'standalone' })
  assert.equal((await call('apply', { clusterMode: 'alliance' }, '192.0.2.10')).code, 403)
  assert.equal((await call('apply', { clusterMode: 'auto' })).code, 400)
  assert.equal((await call('apply', { role: 'hub' })).code, 409)
  assert.equal((await call('apply', { clusterMode: 'alliance' })).code, 200)
  assert.deepEqual(other.view(), { firstRun: false, active: 'standalone', selected: 'alliance' })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mode: 'alliance' })
  assert.equal(clusterMode({}, () => false).standalone, false)
  plugin.dispose()
  assert.equal(routes.size, 0)
})

test('standalone overrides old worker settings without erasing them; invalid files fail closed', async t => {
  const { ctx, call, file } = host(t)
  const instance = join(ctx.stateDir, 'instance.json')
  const existing = JSON.stringify({ role: 'worker', hubUrl: 'ws://127.0.0.1:1', discoveryEnabled: true })
  writeFileSync(instance, existing)
  writeFileSync(file, '{"mode":"standalone"}')
  const plugin = apply(ctx, { role: 'auto', stateDir: ctx.stateDir })
  assert.equal(plugin.worker, undefined)
  assert.equal((await call('state')).body.clusterMode.firstRun, false)
  assert.equal(readFileSync(instance, 'utf8'), existing)
  plugin.dispose()
  writeFileSync(file, '{')
  assert.equal(clusterMode({}, () => true).standalone, true)
})

test('legacy role activates an earlier consumer once, without a poll', t => {
  const { ctx } = host(t)
  ctx.webServer.registerUpgrade = () => () => {}
  ctx.tools = { register: () => () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  const early = clusterMode(ctx, () => false)
  let starts = 0
  early.onLegacy(() => { starts++ })
  const plugin = apply(ctx, { role: 'hub', listenPort: 0, stateDir: ctx.stateDir, audit: false })
  assert.equal(early.standalone, false)
  assert.equal(early.view().firstRun, false)
  assert.equal(starts, 1)
  return plugin.dispose()
})
