import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { NodeRegistry } from '../lib/hub/node-registry.js'
import { ArtifactService } from '../lib/node/artifact-service.js'
import { TaskEngine } from '../lib/node/task-engine.js'
import { TaskStore } from '../lib/node/task-store.js'
import { HUB_TO_NODE, NODE_TO_HUB, TASK_STATUS } from '../lib/protocol.js'

const spec = { taskId: 'test-task', mode: 'agent', goal: 'synthetic regression' }

function hub(t, { ackTimeoutMs = 1000, send = () => true } = {}) {
  const frames = []
  const registry = new NodeRegistry({ limits: { ackTimeoutMs } })
  t.after(() => registry.dispose())
  for (const nodeId of ['node-1', 'node-2']) {
    registry.nodes.set(nodeId, {
      nodeId, online: true, tasks: new Map(),
      conn: { send: (text) => { const frame = JSON.parse(text); frames.push(frame); return send(frame) } },
    })
  }
  return { registry, frames }
}

test('a direct connection declining the write never creates a dispatched task', (t) => {
  const { registry } = hub(t, { send: () => false })
  assert.throws(() => registry.createTask({ nodeId: 'node-1', spec }), /node unreachable/)
  assert.equal(registry.getTask(spec.taskId), undefined)
})

test('only a pre-accept refusal for the original request and node ends a dispatch', async (t) => {
  const { registry, frames } = hub(t)
  const task = registry.createTask({ nodeId: 'node-1', spec })
  const original = frames[0]
  const refusal = (r) => ({
    t: NODE_TO_HUB.TASK_END, r,
    d: { taskId: task.taskId, replyTo: r, status: TASK_STATUS.REJECTED, rejectedBeforeAccept: true,
      error: { code: 'workspace-denied', message: 'fixture refusal' } },
  })
  registry.handleFrameFor('node-2', refusal(original.id))
  assert.equal(task.status, TASK_STATUS.QUEUED)
  registry.handleFrameFor('node-1', refusal('older-request'))
  assert.equal(task.status, TASK_STATUS.QUEUED)
  registry.handleFrameFor('node-1', { ...refusal('older-request'), r: original.id })
  assert.equal(task.status, TASK_STATUS.QUEUED, 'changing only an outer correlation ID cannot match a refusal')
  registry.handleFrameFor('node-1', { t: NODE_TO_HUB.ERROR, d: { taskId: task.taskId, replyTo: original.id, code: 'internal' } })
  assert.equal(task.status, TASK_STATUS.QUEUED)
  assert.equal(task.error, null)
  const terminal = registry.awaitTerminal(task.taskId)
  registry.handleFrameFor('node-1', refusal(original.id))
  assert.equal((await terminal).status, TASK_STATUS.REJECTED)
  assert.equal(task.error.code, 'workspace-denied')

  const other = registry.createTask({ nodeId: 'node-1', spec: { ...spec, taskId: 'already-accepted' } })
  const dispatched = frames.at(-1)
  registry.handleFrameFor('node-1', { t: NODE_TO_HUB.TASK_ACCEPT, d: { taskId: other.taskId, status: TASK_STATUS.QUEUED } })
  registry.handleFrameFor('node-1', { ...refusal(dispatched.id), d: { ...refusal(dispatched.id).d, taskId: other.taskId } })
  assert.equal(other.status, TASK_STATUS.QUEUED)
  assert.equal(other.error, null)
})

test('a correlated cancellation refusal is reported as evidence, not a task end', (t) => {
  const { registry, frames } = hub(t)
  const task = registry.createTask({ nodeId: 'node-1', spec })
  registry.handleFrameFor('node-1', { t: NODE_TO_HUB.TASK_ACCEPT, d: { taskId: task.taskId, status: TASK_STATUS.RUNNING } })
  assert.equal(registry.cancelTask(task.taskId), true)
  const cancel = frames.at(-1)
  const refusal = {
    t: NODE_TO_HUB.TASK_PROGRESS, r: cancel.id,
    d: { taskId: task.taskId, replyTo: cancel.id, phase: 'cancel-not-applied' },
  }
  registry.handleFrameFor('node-2', refusal)
  registry.handleFrameFor('node-1', { ...refusal, d: { ...refusal.d, replyTo: 'older-cancel' } })
  assert.deepEqual(task.progressTail, [])
  registry.handleFrameFor('node-1', refusal)
  assert.equal(task.status, TASK_STATUS.RUNNING)
  assert.equal(task.endedAt, null)
  assert.match(registry.taskView(task).progressTail.at(-1).detail, /未取消/)
})

test('approval starts its own ACK deadline even without a caller waiting for acceptance', async (t) => {
  const { registry, frames } = hub(t, { ackTimeoutMs: 15 })
  const task = registry.createTask({ nodeId: 'node-1', spec: { ...spec, approval: 'manual' } })
  assert.equal(frames.length, 0)
  const query = new Promise((resolve) => {
    const conn = registry.getNode('node-1').conn
    const send = conn.send
    conn.send = (text) => {
      const result = send(text)
      if (JSON.parse(text).t === HUB_TO_NODE.TASK_QUERY) resolve()
      return result
    }
  })
  registry.approveTask(task.taskId)
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  assert.equal((await registry.awaitAccepted(task.taskId, { timeoutMs: 300 })).status, 'delivery_unknown')
  await query
  assert.deepEqual(frames.map(({ t, d }) => [t, d.taskId]), [[HUB_TO_NODE.TASK_START, task.taskId], [HUB_TO_NODE.TASK_QUERY, task.taskId]])
  assert.equal(registry.taskView(task).error.code, 'delivery-unknown')
  registry.handleFrameFor('node-1', { t: NODE_TO_HUB.TASK_SYNC, d: { tasks: [] } })
  assert.equal(registry.getTask(task.taskId), task, 'an absent snapshot is not proof that production never started')
  registry.handleFrameFor('node-1', { t: NODE_TO_HUB.TASK_SYNC, d: { taskId: task.taskId, tasks: [{ taskId: task.taskId, status: TASK_STATUS.RUNNING }] } })
  assert.equal(task.status, TASK_STATUS.RUNNING)
  assert.equal(task.accepted, true)
  assert.equal(task.error, null)
})

function workerState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dispatch-cancel-'))
  const work = path.join(dir, 'work')
  fs.mkdirSync(work)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, work }
}

test('a replacement generation cancels the original live runner and records aborted once', async (t) => {
  const { dir, work } = workerState(t)
  let signalReady
  const started = new Promise((resolve) => { signalReady = resolve })
  let observedSignal
  let originalCancels = 0
  let newCancels = 0
  let executions = 0
  const oldRunner = {
    kind: 'fixture',
    run: ({ signal }) => {
      executions++
      observedSignal = signal
      return new Promise((resolve) => {
        const abort = () => resolve({ ok: false, aborted: true, exitCode: null, toolCalls: [] })
        signal.addEventListener('abort', abort, { once: true })
        signalReady()
      })
    },
    cancel: async () => { originalCancels++ },
  }
  const options = { artifacts: new ArtifactService({ nodeId: 'node-1' }), nodeId: 'node-1', roots: [work], defaultWorkspace: work, send: () => {} }
  const oldStore = new TaskStore(dir)
  const old = new TaskEngine({ ...options, store: oldStore, runner: oldRunner })
  oldStore.create({ ...spec, workspace: work }, { nodeId: 'node-1', workspace: work })
  const execution = old.execute(spec.taskId)
  await started
  old.stop()
  oldStore.close()
  const newStore = new TaskStore(dir)
  t.after(() => newStore.close())
  const next = new TaskEngine({ ...options, store: newStore, runner: { cancel: async () => { newCancels++ } } })
  try {
    assert.equal(await next.cancel(spec.taskId), true)
    assert.equal(observedSignal.aborted, true)
    assert.equal(originalCancels, 1)
    assert.equal(newCancels, 0)
  } finally {
    old.running.get(spec.taskId)?.controller.abort()
    await execution
    oldStore.close()
  }
  assert.equal(executions, 1)
  assert.equal(new TaskStore(dir).get(spec.taskId).status, TASK_STATUS.ABORTED)
  assert.equal(await next.cancel(spec.taskId), false)
})
