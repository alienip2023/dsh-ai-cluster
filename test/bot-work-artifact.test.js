import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { NodeRegistry } from '../lib/hub/node-registry.js'
import { generateIdentity } from '../lib/identity.js'
import { startListenServer } from '../lib/listen-server.js'
import { applyWorker } from '../lib/node/index.js'
import { NodeTransport, checkE2EGate } from '../lib/node/transport.js'
import { ERROR_CODE, HUB_TO_NODE, NODE_TO_HUB, decodeFrame } from '../lib/protocol.js'

const OP = 'botWorkArtifactRead'
const HOOK = 'remote-agent:bot-work-artifact'
const workerId = 'artifact-worker'
const artifactId = 'artifact_example'
const chunk = { bytes: 'aGVsbG8=', nextOffset: 12, size: 12, done: true }
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

test('the real worker FS transport calls the artifact hook with only its opaque ID and offset', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cluster-work-artifact-'))
  const registry = new NodeRegistry({ log() {}, identity: generateIdentity() })
  let hub
  let disposeWorker
  let transport
  const handleFrame = NodeTransport.prototype.handleFrame
  t.mock.method(NodeTransport.prototype, 'handleFrame', function (frame) {
    transport = this
    return handleFrame.call(this, frame)
  })
  t.after(async () => {
    disposeWorker?.()
    registry.dispose()
    await hub?.close()
    rmSync(root, { recursive: true, force: true })
  })
  hub = await startListenServer({ host: '127.0.0.1', port: 0, path: '/api/remote-agent/node', onUpgrade: conn => registry.attachDirect(conn) })
  const requests = []
  const services = new Map([[HOOK, async input => {
    requests.push(input)
    return chunk
  }]])
  const ctx = { logger: quiet, get: key => services.get(key), provide: (key, value) => services.set(key, value) }
  disposeWorker = applyWorker(ctx, {
    nodeId: workerId, transportMode: 'direct', hubUrl: 'ws://127.0.0.1:' + hub.port + '/api/remote-agent/node',
    stateDir: root, roots: [root], resourceIntervalMs: 0, reposIntervalMs: 0,
  })
  const deadline = Date.now() + 8_000
  while (!registry.e2eReady(workerId)) {
    assert.ok(Date.now() < deadline, 'worker did not finish the E2E handshake')
    await delay(10)
  }
  const read = (input) => registry.fsRequest(workerId, OP, input, { timeoutMs: 2_000 })
  assert.deepEqual(await read({ artifactId, offset: 7, path: 'ignored', op: 'unknown' }), chunk)
  assert.deepEqual(requests, [{ artifactId, offset: 7 }])
  for (const input of [
    { offset: 0 },
    { artifactId: '', offset: 0 },
    { artifactId: 'directory/file', offset: 0 },
    { artifactId: 'a'.repeat(129), offset: 0 },
    { artifactId },
    { artifactId, offset: '0' },
    { artifactId, offset: -1 },
    { artifactId, offset: 0.5 },
    { artifactId, offset: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(read(input), { code: 'bot-work-artifact-invalid' })
  }
  assert.equal(requests.length, 1)
  services.set(HOOK, () => null)
  assert.equal(await read({ artifactId, offset: 0 }), null)
  services.delete(HOOK)
  await assert.rejects(read({ artifactId, offset: 0 }), { code: 'bot-work-artifact-unavailable' })

  await t.test('does not send the completed read after the worker loses the request session', async () => {
    let responses = 0
    const conn = registry.nodes.get(workerId).conn
    conn.on('message', (raw, binary) => {
      if (!binary && decodeFrame(raw).frame?.t === NODE_TO_HUB.FS_RES) responses += 1
    })
    let hookRan = false
    services.set(HOOK, async () => {
      hookRan = true
      transport.resetE2E()
      return chunk
    })
    await assert.rejects(registry.fsRequest(workerId, OP, { artifactId, offset: 0 }, { timeoutMs: 250 }), { code: ERROR_CODE.FS_TIMEOUT, transport: true })
    assert.equal(hookRan, true)
    assert.equal(responses, 0)
  })
})

test('only local transport failures mark an in-flight artifact read for retry', async t => {
  const registry = new NodeRegistry({ log() {} })
  t.after(() => registry.dispose())
  registry.nodes.set(workerId, { nodeId: workerId, online: true, e2e: {} })
  const ids = []
  registry.send = (_nodeId, _type, _data, opts) => { ids.push(opts.id); return true }
  const read = () => registry.fsRequest(workerId, OP, { artifactId, offset: 7 })
  const first = read()
  registry.fsCancelForNode(workerId)
  await assert.rejects(first, { code: ERROR_CODE.FS_TIMEOUT, transport: true })
  const second = read()
  assert.notEqual(ids[0], ids[1])
  registry.handleFsRes(workerId, { replyTo: ids[0], ok: true, result: chunk }, { authenticated: true })
  registry.handleFsRes(workerId, {
    replyTo: ids[1], ok: false, code: ERROR_CODE.FS_TIMEOUT, transport: true,
  }, { authenticated: true })
  await assert.rejects(second, { code: ERROR_CODE.FS_TIMEOUT, transport: false })
  const send = registry.send
  registry.send = () => { throw new Error('send failed') }
  await assert.rejects(read(), /send failed/)
  assert.equal(registry.fsPending.size, 0)
  registry.send = send
  const last = read()
  registry.dispose()
  assert.equal(registry.fsPending.size, 0)
  await assert.rejects(last, { code: 'aborted' })
})

test('a Work artifact request requires an authenticated E2E channel', async (t) => {
  const registry = new NodeRegistry({ log() {} })
  t.after(() => registry.dispose())
  registry.nodes.set(workerId, { nodeId: workerId, online: true })
  let sent = false
  registry.send = () => { sent = true; return true }
  const frame = { t: HUB_TO_NODE.FS_REQ, d: { op: OP, artifactId, offset: 0 } }
  assert.equal(checkE2EGate(frame, { e2e: false, wasEncrypted: false }).code, ERROR_CODE.E2E_REQUIRED)
  assert.equal(checkE2EGate(frame, { e2e: true, wasEncrypted: false }).code, ERROR_CODE.E2E_REQUIRED)
  assert.equal(checkE2EGate(frame, { e2e: true, wasEncrypted: true }).rejected, false)
  assert.equal(checkE2EGate({ t: HUB_TO_NODE.FS_REQ, d: { op: 'read' } }, { e2e: false, wasEncrypted: false }).rejected, false)
  await assert.rejects(registry.fsRequest(workerId, OP, { artifactId, offset: 0 }), { code: ERROR_CODE.E2E_REQUIRED })
  assert.equal(sent, false)
})

test('only an authenticated response from the requested node resolves the pending artifact read', async (t) => {
  const registry = new NodeRegistry({ log() {} })
  t.after(() => registry.dispose())
  const node = { nodeId: workerId, online: true, e2e: {} }
  registry.nodes.set(workerId, node)
  let requestId
  registry.send = (_nodeId, _type, _data, opts) => { requestId = opts.id; return true }
  const result = registry.fsRequest(workerId, OP, { artifactId, offset: 7 }, { timeoutMs: 2_000 })
  const response = { replyTo: requestId, ok: true, result: chunk }
  registry.handleFsRes('another-node', response, { authenticated: true })
  assert.equal(registry.fsPending.has(requestId), true, 'other node must leave the pending read intact')
  registry.handleFsRes(workerId, response, { authenticated: false })
  assert.equal(registry.fsPending.has(requestId), true, 'unauthenticated reply must leave the pending read intact')
  node.e2eStale = true
  registry.handleFrameFor(workerId, { t: NODE_TO_HUB.FS_RES, d: { ...response, authenticated: true } })
  assert.equal(registry.fsPending.has(requestId), true, 'a payload cannot assert its own authentication during rekey')
  registry.handleFsRes(workerId, response, { authenticated: true })
  assert.deepEqual(await result, chunk)
  assert.equal(registry.fsPending.has(requestId), false)
})
