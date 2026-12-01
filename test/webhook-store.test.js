// P2 Webhook store 测试
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWebhookStore, generateWebhookToken } from '../src/http/webhook-store.js'

function fakeRegistry(online = true) {
  const turns = []
  return Object.assign(new EventEmitter(), {
    turns,
    getNode: (nodeId) => online ? { nodeId } : undefined,
    startBotTurn: (nodeId, botId, text, { exchangeId = `ex_${turns.length}` } = {}) => {
      turns.push({ nodeId, botId, text, exchangeId })
      return { ok: true, exchangeId }
    },
  })
}

function store(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-webhook-'))
  const registry = opts.registry ?? fakeRegistry()
  const s = createWebhookStore({ stateDir: dir, registry, log: () => {} })
  return { s, dir, registry }
}

test('generateWebhookToken: 生成 url-safe base64 字符串', () => {
  const t = generateWebhookToken()
  assert.equal(typeof t, 'string')
  assert.ok(t.length >= 30)
  assert.match(t, /^[A-Za-z0-9_-]+$/)
})

test('create: 返回明文 token 和 id，list 不暴露 token', () => {
  const { s } = store()
  const result = s.create({ nodeId: 'n1', botId: 'b1', name: '测试' })
  assert.ok(result.id.startsWith('wh_'))
  assert.ok(typeof result.token === 'string' && result.token.length > 20)
  const listed = s.list()
  assert.equal(listed.length, 1)
  assert.ok(!('token' in listed[0]))
  assert.ok(!('tokenHash' in listed[0]))
  assert.equal(listed[0].nodeId, 'n1')
  assert.equal(listed[0].botId, 'b1')
  assert.equal(listed[0].name, '测试')
})

test('create: nodeId 缺失返回 error', () => {
  const { s } = store()
  assert.equal(s.create({ botId: 'b1' }).error, 'webhook-nodeId-missing')
})

test('fire: 正确 token 派发成功并更新计数', () => {
  const { s, registry } = store()
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  const result = s.fire(token, 'hello from webhook')
  assert.equal(result.ok, true)
  assert.ok(typeof result.exchangeId === 'string')
  assert.equal(registry.turns.length, 1)
  assert.equal(registry.turns[0].text, 'hello from webhook')
  assert.equal(s.list()[0].fireCount, 1)
  assert.ok(s.list()[0].lastFiredAt !== null)
})

test('fire: 错误 token 拒绝', () => {
  const { s } = store()
  s.create({ nodeId: 'n1', botId: 'b1' })
  const result = s.fire('wrong-token', 'hi')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'webhook-token-invalid')
})

test('fire: 空 text 拒绝', () => {
  const { s } = store()
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  assert.equal(s.fire(token, '').ok, false)
  assert.equal(s.fire(token, '   ').ok, false)
})

test('fire: node 离线返回 node-offline', () => {
  const registry = fakeRegistry(false)
  const { s } = store({ registry })
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  const result = s.fire(token, 'hello')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'webhook-node-offline')
})

test('remove: 删除后 token 失效', () => {
  const { s } = store()
  const { id, token } = s.create({ nodeId: 'n1', botId: 'b1' })
  assert.equal(s.remove(id), true)
  assert.equal(s.list().length, 0)
  assert.equal(s.fire(token, 'hi').ok, false)
})

test('remove: 不存在的 id 返回 false', () => {
  const { s } = store()
  assert.equal(s.remove('wh_nonexistent'), false)
})

test('持久化：重新加载后 webhook 仍在', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-webhook-persist-'))
  const registry = fakeRegistry()
  const s1 = createWebhookStore({ stateDir: dir, registry, log: () => {} })
  const { token } = s1.create({ nodeId: 'n1', botId: 'b1', name: '持久' })
  // 重新加载同一目录
  const s2 = createWebhookStore({ stateDir: dir, registry, log: () => {} })
  assert.equal(s2.list().length, 1)
  assert.equal(s2.list()[0].name, '持久')
  // token 仍然有效
  assert.equal(s2.fire(token, 'hi').ok, true)
  rmSync(dir, { recursive: true, force: true })
})

test('常量时间比较：不同长度 token 不崩溃', () => {
  const { s } = store()
  s.create({ nodeId: 'n1', botId: 'b1' })
  assert.equal(s.fire('', 'hi').ok, false)
  assert.equal(s.fire('a'.repeat(1000), 'hi').ok, false)
})

test('one request keeps its exchange and final response across hub restarts', (t) => {
  const { s, dir, registry } = store()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  const original = s.fire(token, 'payload', 'request-1')
  assert.equal(original.ok, true)
  assert.deepEqual(s.fire(token, 'payload', 'request-1'), original)
  assert.equal(s.fire(token, 'different input', 'request-1').error, 'webhook-request-conflict')
  assert.equal(registry.turns.length, 1)
  s.dispose()

  const rejoined = fakeRegistry()
  const resumed = createWebhookStore({ stateDir: dir, registry: rejoined })
  assert.deepEqual(resumed.status(original.exchangeId), { state: 'running' })
  rejoined.emit('botTurnResult', { nodeId: 'other', remoteBotId: 'b1', exchangeId: original.exchangeId, ok: true, text: 'wrong' })
  assert.deepEqual(resumed.status(original.exchangeId), { state: 'running' })
  rejoined.emit('botTurnResult', { nodeId: 'n1', remoteBotId: 'b1', exchangeId: original.exchangeId, ok: true, text: 'final' })
  resumed.dispose()

  const final = createWebhookStore({ stateDir: dir, registry: rejoined })
  t.after(() => final.dispose())
  assert.deepEqual(final.status(original.exchangeId), { state: 'done', text: 'final' })
  assert.deepEqual(final.fire(token, 'payload', 'request-1'), original)
  assert.equal(rejoined.turns.length, 0)
  assert.equal(final.list()[0].fireCount, 1)
})

test('a proven unsent webhook resumes with the same exchange when the node returns', (t) => {
  const { s, dir, registry } = store()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  registry.startBotTurn = () => ({ ok: false, error: 'node-offline' })
  const request = s.fire(token, 'payload', 'request-retry')
  assert.equal(request.ok, true)
  assert.deepEqual(s.status(request.exchangeId), { state: 'running', delivery: 'pending' })
  s.dispose()
  const next = fakeRegistry()
  const recovered = createWebhookStore({ stateDir: dir, registry: next })
  t.after(() => recovered.dispose())
  next.emit('nodeOnline', { nodeId: 'n1' })
  assert.equal(next.turns.length, 1)
  assert.equal(next.turns[0].exchangeId, request.exchangeId)
  assert.deepEqual(recovered.fire(token, 'payload', 'request-retry'), request)
  assert.equal(next.turns.length, 1)
})

test('an interrupted legacy send is not replayed without a node receipt', (t) => {
  const { s, dir, registry } = store()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { token } = s.create({ nodeId: 'n1', botId: 'b1' })
  const request = s.fire(token, 'payload', 'request-uncertain')
  s.dispose()
  const file = join(dir, 'webhooks.json')
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  snapshot.runs[0].delivery = 'sending'
  writeFileSync(file, JSON.stringify(snapshot))
  const recovered = createWebhookStore({ stateDir: dir, registry })
  t.after(() => recovered.dispose())
  registry.emit('nodeOnline', { nodeId: 'n1' })
  assert.deepEqual(recovered.status(request.exchangeId), { state: 'running', delivery: 'unknown' })
  assert.equal(registry.turns.length, 1)
  registry.emit('botTurnResult', { nodeId: 'n1', remoteBotId: 'b1', exchangeId: request.exchangeId, text: 'done' })
  assert.deepEqual(recovered.status(request.exchangeId), { state: 'done', text: 'done' })
})
