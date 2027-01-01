// The roster report carries each Bot's running background tasks (a small read-only summary the hub
// shows). cleanRosterBots is the whitelist on both sides of the link (node rosterFrame, hub ingest),
// so a field it does not copy never reaches the hub.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanRosterBots, cleanRosterTasks, rosterFrame, ROSTER_TASK_CAP } from '../lib/roster-report.js'

const task = (over = {}) => ({ id: 't1', title: 'Build', status: 'running', startedAt: 100, sessionId: 'secret-session', workDir: '/root/x', ...over })

test('tasks pass as a small summary: only id, title, status, startedAt; running states only', () => {
  const [bot] = cleanRosterBots([{ id: 'b1', name: 'B', tasks: [task(), task({ id: 't2', status: 'waiting_approval' }), task({ id: 't3', status: 'completed' }), task({ id: '' })] }])
  assert.deepEqual(bot.tasks, [
    { id: 't1', title: 'Build', status: 'running', startedAt: 100 },
    { id: 't2', title: 'Build', status: 'waiting_approval', startedAt: 100 },
  ])
})

test('an empty list is kept; no tasks field stays absent; a wrong type is dropped', () => {
  assert.deepEqual(cleanRosterBots([{ id: 'b1', tasks: [] }])[0].tasks, [])
  assert.equal('tasks' in cleanRosterBots([{ id: 'b1' }])[0], false)
  assert.equal('tasks' in cleanRosterBots([{ id: 'b1', tasks: 'x' }])[0], false)
  assert.equal(cleanRosterTasks({}), undefined)
})

test('the list and the fields are capped', () => {
  const many = Array.from({ length: 30 }, (_, i) => task({ id: `t${i}`, title: 'x'.repeat(200) }))
  const out = cleanRosterTasks(many)
  assert.equal(out.length, ROSTER_TASK_CAP)
  assert.equal(out[0].title.length, 80)
  assert.equal(cleanRosterTasks([task({ id: 'i'.repeat(100) })])[0].id.length, 64)
  assert.equal(cleanRosterTasks([task({ startedAt: 'now' })])[0].startedAt, 0)
})

test('the node frame keeps the tasks', () => {
  const frame = rosterFrame({ nodeId: 'n1', hostname: 'h', bots: [{ id: 'b1', name: 'B', tasks: [task()] }] })
  assert.deepEqual(frame.bots[0].tasks.map(item => item.id), ['t1'])
  assert.equal(JSON.stringify(frame).includes('secret-session'), false)
})

import { cleanRosterCards, ROSTER_CARD_CAP } from '../lib/roster-report.js'

test('cards pass as plain, capped strings; unknown kinds read as other; nothing else leaks', () => {
  const [bot] = cleanRosterBots([{ id: 'b1', name: 'B', cards: [
    { id: 'c1', kind: 'skill', title: 'Keep this skill?', body: 'text', options: [{ id: 'accept', label: 'Accept', secret: 'x' }, { label: 'no id' }], input: true, at: 9, secretField: 'drop' },
    { id: 'c2', kind: 'wat', title: 7 },
    { kind: 'skill' },
  ] }])
  assert.deepEqual(bot.cards, [
    { id: 'c1', kind: 'skill', title: 'Keep this skill?', body: 'text', options: [{ id: 'accept', label: 'Accept' }], input: true, at: 9 },
    { id: 'c2', kind: 'other', title: '', body: '', options: [], input: false, at: 0 },
  ])
  assert.equal(JSON.stringify(bot).includes('secret'), false)
})

test('the card list and fields are capped, a wrong type is dropped, an empty list is kept', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, body: 'x'.repeat(9000), options: Array.from({ length: 20 }, (__, k) => ({ id: `o${k}` })) }))
  const out = cleanRosterCards(many)
  // 8 cards per Bot and 2000 chars per body: the caps that keep the worst-case roster frame under its byte budget
  assert.equal(ROSTER_CARD_CAP, 8)
  assert.equal(out.length, ROSTER_CARD_CAP)
  assert.equal(out[0].body.length, 2000)
  assert.equal(out[0].options.length, 8)
  assert.equal(cleanRosterCards('x'), undefined)
  assert.deepEqual(cleanRosterCards([]), [])
  assert.equal('cards' in cleanRosterBots([{ id: 'b1' }])[0], false)
})

test('watch counts are optional, bounded and do not carry private selectors', async () => {
  const src = await import('../src/roster/report.js')
  for (const clean of [cleanRosterBots, src.cleanRosterBots]) {
    const report = initiativeState => clean([{ id: 'b1', initiativeState, initiative: { text: 'private' } }])[0]
    assert.equal(report('held').initiativeState, 'held')
    assert.equal(report('running').initiative, undefined)
    assert.equal(report({ text: 'private' }).initiativeState, undefined)
    const counts = { active: 2, paused: 1, error: 0 }
    const read = watchCounts => clean([{ id: 'b1', watchCounts, eventWatches: [{ path: 'hidden' }] }])[0]
    assert.deepEqual(read({ ...counts, path: 'hidden', titles: ['hidden'] }).watchCounts, counts)
    assert.equal(read(counts).eventWatches, undefined)
    for (const bad of [undefined, {}, { ...counts, paused: -1 }, { ...counts, active: 12 }, { ...counts, error: 0.5 }]) {
      assert.equal(read(bad).watchCounts, undefined)
    }
  }
})
