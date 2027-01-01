// bot/action: the hub does something to a node Bot's interface state on the user's behalf (answer a
// card, stop or follow up a background task). A node has no screen, so this is how it gets answered.
import assert from 'node:assert/strict'
import { test, beforeEach } from 'node:test'
import { HUB_TO_NODE, NODE_TO_HUB, validateBotAction, validateBotActionResult } from '../lib/protocol.js'
import { handleBotActionFrame, forgetBotActions } from '../lib/bot-action.js'

beforeEach(() => forgetBotActions())
import * as wire from '../src/wire/index.js'

const base = { nodeId: 'n1', remoteBotId: 'b1', requestId: 'r1' }

test('card-answer needs a card and an answer; params are cut to four plain strings', () => {
  const ok = validateBotAction({ ...base, action: 'card-answer', params: { cardId: 'c1', choice: 'allow', evil: { x: 1 }, text: 'because' } })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.action.params, { cardId: 'c1', choice: 'allow', text: 'because' })
  assert.equal(validateBotAction({ ...base, action: 'card-answer', params: { cardId: 'c1' } }).ok, false, 'no answer')
  assert.equal(validateBotAction({ ...base, action: 'card-answer', params: { choice: 'allow' } }).ok, false, 'no card')
})

test('task-stop and task-send need a task; task-send needs text; an unknown action is refused', () => {
  assert.equal(validateBotAction({ ...base, action: 'task-stop', params: { taskId: 't1' } }).ok, true)
  assert.equal(validateBotAction({ ...base, action: 'task-stop', params: {} }).ok, false)
  assert.equal(validateBotAction({ ...base, action: 'task-send', params: { taskId: 't1' } }).ok, false)
  assert.equal(validateBotAction({ ...base, action: 'task-send', params: { taskId: 't1', text: 'also x' } }).ok, true)
  assert.equal(validateBotAction({ ...base, action: 'task-start', params: {} }).ok, false)
  assert.deepEqual(validateBotAction({ ...base, action: 'task-start', params: { text: 'do x', relation: 'independent', evil: 1 } }).action.params, { text: 'do x', relation: 'independent' })
  assert.equal(validateBotAction({ ...base, action: 'rm-rf', params: {} }).ok, false)
  assert.equal(validateBotAction({ ...base, requestId: '', action: 'task-stop', params: { taskId: 't' } }).ok, false)
})

test('the result keeps a boolean ok and short strings', () => {
  assert.deepEqual(validateBotActionResult({ requestId: 'r1', ok: true }).result, { requestId: 'r1', ok: true, error: null, detail: null })
  assert.equal(validateBotActionResult({ requestId: 'r1', ok: 'yes' }).ok, false)
  assert.equal(validateBotActionResult({ requestId: 'r1', ok: false, error: 'x'.repeat(500) }).result.error.length, 200)
})

test('the frame types are the same in lib and in the plugin wire source', () => {
  assert.equal(HUB_TO_NODE.BOT_ACTION, 'bot/action')
  assert.equal(NODE_TO_HUB.BOT_ACTION_RESULT, 'bot/action-result')
  assert.equal(wire.HUB_TO_NODE.BOT_ACTION, HUB_TO_NODE.BOT_ACTION)
  assert.equal(wire.NODE_TO_HUB.BOT_ACTION_RESULT, NODE_TO_HUB.BOT_ACTION_RESULT)
  assert.equal(wire.validateBotAction({ ...base, action: 'task-stop', params: { taskId: 't' } }).ok, true)
})

function run(data, receiver) {
  const sent = []
  const errors = []
  const ctx = { get: name => (name === 'remote-agent:bot-action' ? receiver : undefined) }
  return handleBotActionFrame({ frame: { id: 'f1' }, data, ctx, send: (type, payload, opts) => { sent.push({ type, payload, opts }) }, sendError: (...args) => errors.push(args) })
    .then(() => ({ sent, errors }))
}

test('the node receiver gets the action and its result goes back as a bot/action-result', async () => {
  const seen = []
  const { sent } = await run({ ...base, action: 'card-answer', params: { cardId: 'c1', choice: 'ok' } }, async request => { seen.push(request); return { ok: true, detail: 'applied' } })
  assert.deepEqual(seen, [{ remoteBotId: 'b1', action: 'card-answer', params: { cardId: 'c1', choice: 'ok' }, requestId: 'r1' }])
  assert.equal(sent[0].type, NODE_TO_HUB.BOT_ACTION_RESULT)
  assert.deepEqual(sent[0].payload, { requestId: 'r1', ok: true, error: null, detail: 'applied' })
  assert.deepEqual(sent[0].opts, { replyTo: 'f1' })
})

test('no receiver (an older ds-bot), a refusal and a throw each answer, never hang', async () => {
  assert.equal((await run({ ...base, requestId: 'q1', action: 'task-stop', params: { taskId: 't' } }, undefined)).sent[0].payload.error, 'bot-action-no-receiver')
  assert.deepEqual((await run({ ...base, requestId: 'q2', action: 'task-stop', params: { taskId: 't' } }, async () => ({ ok: false, error: 'no-such-task' }))).sent[0].payload.error, 'no-such-task')
  assert.match((await run({ ...base, requestId: 'q3', action: 'task-stop', params: { taskId: 't' } }, async () => { throw new Error('boom') })).sent[0].payload.error, /boom/)
})

test('an invalid frame that names its request is still answered', async () => {
  const { sent, errors } = await run({ ...base, action: 'rm-rf', params: {} }, async () => ({ ok: true }))
  assert.equal(errors.length, 1)
  assert.equal(sent[0].payload.ok, false)
  assert.equal(sent[0].payload.requestId, 'r1')
})

test('the same requestId arriving twice is acted on once and answered twice', async () => {
  const { forgetBotActions } = await import('../lib/bot-action.js')
  forgetBotActions()
  const sent = []
  let calls = 0
  const ctx = { get: () => async () => { calls += 1; return { ok: true, detail: 'task-1' } } }
  const run = () => handleBotActionFrame({
    frame: { id: 'f1' }, data: { ...base, action: 'task-start', params: { text: 'do x' } }, ctx,
    send: (type, payload) => sent.push({ type, payload }), sendError: () => {},
  })
  await run()
  await run()
  assert.equal(calls, 1, 'the receiver ran once')
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1].payload, sent[0].payload, 'the repeat got the first answer')
})

test('a failed attempt is not remembered, so a retry runs for real', async () => {
  const { forgetBotActions } = await import('../lib/bot-action.js')
  forgetBotActions()
  let calls = 0
  const ctx = { get: () => async () => { calls += 1; if (calls === 1) throw new Error('boom'); return { ok: true } } }
  const sent = []
  const run = () => handleBotActionFrame({
    frame: { id: 'f' }, data: { ...base, requestId: 'r-retry', action: 'task-stop', params: { taskId: 't' } }, ctx,
    send: (type, payload) => sent.push(payload), sendError: () => {},
  })
  await run(); await run()
  assert.equal(calls, 2)
  assert.equal(sent[0].ok, false)
  assert.equal(sent[1].ok, true)
})

test('worker session frames keep scoped identity, bounded input and only public receipt fields', async () => {
  const taskId = 'worker-12345678-1234-1234-1234-123456789012'
  const data = { ...base, action: 'worker-start', params: { taskId, text: 'check', sessionId: 'private' } }
  for (const validate of [validateBotAction, wire.validateBotAction]) {
    assert.deepEqual(validate(data).action.params, { taskId, text: 'check' })
    assert.equal(validate({ ...data, params: { taskId, text: 'x'.repeat(4001) } }).ok, false)
    assert.equal(validate({ ...data, action: 'worker-stop', params: { taskId: 'legacy' } }).ok, false)
    assert.equal(validate({ ...data, action: 'worker-send', params: { taskId } }).ok, false)
    assert.deepEqual(validate({ ...data, action: 'worker-inspect' }).action.params, { taskId })
  }
  let count = 0
  const receiver = async () => {
    count++
    return { ok: true, worker: { id: taskId, revision: 1, status: 'done', summary: 'x'.repeat(5000), private: true } }
  }
  const [one, two] = await Promise.all([run(data, receiver), run(data, receiver)])
  assert.equal(count, 1)
  assert.deepEqual(one, two)
  const payload = one.sent[0].payload
  assert.deepEqual(payload.worker, { id: taskId, revision: 1, status: 'done', summary: 'x'.repeat(4000) })
  for (const validate of [validateBotActionResult, wire.validateBotActionResult]) {
    assert.deepEqual(validate(payload).result.worker, payload.worker)
    assert.equal(validate({ ...payload, ok: false }).result.worker, undefined)
  }
  await run({ ...data, remoteBotId: 'b2' }, receiver)
  assert.equal(count, 2)
})

test('event probes carry only scoped selectors and bounded, replayable metadata', async () => {
  const params = { kind: 'rss', url: 'https://example.org/news', etag: '"abc"' }
  const data = { ...base, action: 'event-probe', params: { ...params, headers: {}, account: 'private' } }
  const github = { kind: 'github', repo: 'example/project', watch: ['pr_state'], prNumbers: [13] }
  const item = { key: 'b'.repeat(32), version: 'a'.repeat(32), title: 'News' }
  for (const api of [{ validateBotAction, validateBotActionResult }, wire]) {
    const check = p => api.validateBotAction({ ...data, params: p })
    assert.deepEqual(check(data.params).action.params, params)
    assert.deepEqual(check(github).action.params, github)
    for (const selector of [params, github]) {
      assert.deepEqual(check({ ...selector, only: ['docs', '新版本'] }).action.params.only, ['docs', '新版本'])
      for (const only of [[], [''], ['x\n'], [42], Array(17).fill('x'), ['x'.repeat(65)]]) assert.equal(check({ ...selector, only }).ok, false)
    }
    for (const selector of [{ kind: 'session' }, { kind: 'work', workId: 'task:42' }]) {
      assert.deepEqual(check(selector).action.params, selector)
      assert.equal(check({ ...selector, botId: 'elsewhere' }).ok, false)
    }
    for (const bad of [{ kind: 'room' }, { kind: 'work' }, { kind: 'work', workId: '../file' },
      { kind: 'session', sessionId: 'other' }]) assert.equal(check(bad).ok, false)
    for (const bad of [{ kind: 'folder' }, { ...github, private: true }, { ...github, tokenSecret: 'forbidden' },
      { kind: 'mail' }, { ...github, repo: 'example/..' }, { ...github, watch: ['other'] },
      { ...params, url: 'http://host/' }, { ...params, url: 'https://host/?private' }, { ...params, etag: 'bad\nheader' }]) {
      assert.equal(check(bad).ok, false)
    }
    const result = items => api.validateBotActionResult({ ...base, ok: true, snapshot: { items } })
    assert.deepEqual(result([{ ...item, matched: false, body: 'hidden' }]).result.snapshot.items, [{ ...item, matched: false }])
    assert.equal(result([{ ...item, matched: 'yes' }]).ok, false)
    assert.equal(result(Array(101).fill(item)).ok, false)
    assert.equal(result([{ ...item, title: 'x'.repeat(241) }]).ok, false)
    assert.deepEqual(result([{ ...item, body: 'private' }]).result.snapshot, { items: [item] })
  }
  let calls = 0
  const receive = input => {
    calls++
    assert.deepEqual(input.params, params)
    return { ok: true, snapshot: { items: [{ ...item, body: 'private' }] }, detail: 'private' }
  }
  const frames = await Promise.all([run(data, receive), run(data, receive)])
  for (const f of frames) assert.deepEqual(f.sent[0].payload, { requestId: 'r1', ok: true, snapshot: { items: [item] } })
  assert.equal(calls, 1)
  const failed = await run({ ...data, requestId: 'r2' }, () => { throw new Error('private') })
  assert.equal(failed.sent[0].payload.error, 'event-probe-failed')
})
