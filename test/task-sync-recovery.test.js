import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ArtifactService } from '../lib/node/artifact-service.js'
import { TaskEngine } from '../lib/node/task-engine.js'
import { TaskStore } from '../lib/node/task-store.js'
import { NodeRegistry } from '../lib/hub/node-registry.js'
import { createSession, generateEphemeral } from '../lib/e2e.js'
import { encodeFrame, envelope, MAX_CONTROL_FRAME_BYTES, TASK_STATUS } from '../lib/protocol.js'

const nodeId = 'n1'
const view = (taskId, extra = {}) => ({ taskId, status: TASK_STATUS.RUNNING, ...extra })

function makeRegistry(options) {
  const hub = new NodeRegistry({ log: () => {}, ...options })
  hub.nodes.set(nodeId, { nodeId, online: true, tasks: new Map() })
  return hub
}

function sealData() {
  const n = generateEphemeral()
  const h = generateEphemeral()
  const session = createSession({
    role: 'node', ownPrivB64: n.privateKeyB64, peerPubB64: h.publicKeyB64,
    nodePubB64: n.publicKeyB64, hubPubB64: h.publicKeyB64,
  })
  return (type, data) => {
    const frame = envelope(type, data, { from: nodeId })
    frame.d = session.sealFrame(type, frame.id, frame.d)
    return Buffer.byteLength(encodeFrame(frame))
  }
}

test('a snapshot above the wire limit is paged without deleting absent views until complete', async () => {
  const taskText = '\u6545\u969c"\\'.repeat(83_000)
  const tasks = Array.from({ length: 8 }, (_, n) => view(`active-${n}`, { logTail: [taskText] }))
  tasks.push(view('active-oversize', { logTail: [taskText.repeat(10)] }))
  assert.ok(Buffer.byteLength(JSON.stringify(tasks)) > MAX_CONTROL_FRAME_BYTES)

  const hub = makeRegistry()
  hub.applySync(nodeId, { tasks: [view('active-7'), view('expired-on-worker')] })
  const frames = []
  const wireBytes = sealData()
  const engine = new TaskEngine({
    nodeId, store: { list: () => tasks, view: rec => rec },
    send: (type, data) => {
      assert.ok(wireBytes(type, data) < MAX_CONTROL_FRAME_BYTES, 'sealed frame must fit')
      frames.push(data)
      hub.applySync(nodeId, data)
      if (frames.length === 1) {
        assert.ok(hub.getTask('active-7'), 'not on the first page')
        assert.ok(hub.getTask('expired-on-worker'), 'absence not yet proven')
      }
      return true
    },
  })
  await engine.syncAll()
  assert.ok(frames.length > 1)
  assert.equal(hub.nodes.get(nodeId).online, true)
  assert.ok(tasks.every(task => hub.getTask(task.taskId)?.status === TASK_STATUS.RUNNING))
  assert.equal(hub.getTask('expired-on-worker'), undefined)
})

test('a query response or a paged snapshot with a gap cannot delete absent views', () => {
  const hub = makeRegistry()
  hub.applySync(nodeId, { tasks: [view('retained'), view('queried')] })
  hub.applySync(nodeId, { taskId: 'queried', tasks: [view('queried')] })
  assert.ok(hub.getTask('retained'))
  hub.applySync(nodeId, { page: { batchId: 'batch', index: 0, last: false }, tasks: [view('first')] })
  hub.applySync(nodeId, { page: { batchId: 'batch', index: 2, last: true }, tasks: [view('last')] })
  assert.ok(hub.getTask('retained'), 'final page does not prove intervening pages arrived')
})

test('an older hub receives one complete compact snapshot, not a destructive subset', () => {
  const tasks = Array.from({ length: 6 }, (_, n) => view(`legacy-${n}`, { logTail: ['x'.repeat(800_000)] }))
  assert.ok(Buffer.byteLength(JSON.stringify(tasks)) > MAX_CONTROL_FRAME_BYTES)
  const frames = []
  const engine = new TaskEngine({
    nodeId, store: { list: () => tasks, view: rec => rec },
    send: (type, data) => { frames.push({ type, data }); return true },
  })
  engine.syncAll({ paged: false })
  assert.equal(frames.length, 1)
  assert.equal(frames[0].data.page, undefined)
  assert.deepEqual(frames[0].data.tasks.map(task => task.taskId), tasks.map(task => task.taskId))
  assert.ok(sealData()(frames[0].type, frames[0].data) < MAX_CONTROL_FRAME_BYTES)
})

test('a live worker prunes expired terminal files but not active or recent records', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sync-prune-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new TaskStore(root)
  const reporting = []
  for (const taskId of ['expired', 'running', 'recent']) {
    store.create({ taskId, mode: 'exec', goal: 'test' }, { nodeId, workspace: root })
  }
  const old = Date.now() - 8 * 24 * 60 * 60 * 1000
  store.update('expired', { status: TASK_STATUS.COMPLETED, endedAt: old })
  store.update('running', { status: TASK_STATUS.RUNNING, startedAt: old })
  store.update('recent', { status: TASK_STATUS.COMPLETED, endedAt: Date.now() })
  const engine = new TaskEngine({ nodeId, store, send: (type, data) => reporting.push({ type, data }) })
  engine.replaySettled()
  assert.equal(fs.existsSync(store.fileFor('expired')), false)
  assert.equal(fs.existsSync(store.fileFor('running')), true)
  assert.equal(fs.existsSync(store.fileFor('recent')), true)
  engine.syncAll()
  assert.deepEqual(reporting[0].data.tasks.map(task => task.taskId), ['running', 'recent'])
})

test('a fresh hub recovers a dropped terminal handoff by task ID without re-execution', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sync-handoff-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(workspace)
  const store = new TaskStore(stateDir)
  const artifacts = new ArtifactService({ nodeId })
  const origFrames = []
  let executed = 0
  const taskId = 'recover-result'
  store.create({ taskId, mode: 'exec', goal: 'test', outputs: ['result.txt'] }, { nodeId, workspace })
  const original = new TaskEngine({
    nodeId, store, artifacts, runner: { kind: 'fake' },
    send: (type, data) => { origFrames.push({ type, data }); return type !== 'task/summary' },
  })
  original.runExec = async () => {
    executed += 1
    fs.writeFileSync(path.join(workspace, 'result.txt'), 'result')
    return { ok: true, exitCode: 0, final: 'cli done' }
  }
  await original.execute(taskId)
  assert.equal(store.get(taskId).status, TASK_STATUS.COMPLETED)
  const originalCard = origFrames.find(f => f.type === 'task/summary')?.data.handoff
  assert.equal(originalCard?.summary.text, 'cli done')
  assert.equal(originalCard?.artifacts.final[0]?.bytes, 6)
  store.close()

  const hub = makeRegistry()
  const queries = []
  const recovered = new TaskEngine({
    nodeId, store: new TaskStore(stateDir),
    send: (type, data) => {
      if (type === 'task/sync') assert.ok(data.tasks.every(task => task.handoff === undefined))
      hub.handleFrameFor(nodeId, envelope(type, data))
      return true
    },
  })
  hub.send = (_nodeId, type, data) => {
    assert.equal(type, 'task/query')
    queries.push(data)
    return recovered.sendTaskSummary(data.taskId)
  }
  await recovered.syncAll()
  assert.deepEqual(queries, [{ taskId, summary: true }])
  const projected = hub.getTask(taskId)
  assert.equal(projected.status, TASK_STATUS.COMPLETED)
  assert.equal(projected.summary?.text, 'cli done')
  assert.deepEqual(projected.manifest?.final, originalCard.artifacts.final)
  assert.deepEqual(projected.handoff, originalCard)
  await recovered.syncAll()
  assert.equal(queries.length, 1, 'already applied handoff is not fetched again')
  assert.equal(executed, 1)
})
