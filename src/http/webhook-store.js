// P2 Webhook 入站触发：外部 HTTP 事件唤醒指定 bot。
//
// 设计：
//   - 每个 webhook 绑定一个 (nodeId, botId) 目标，带一个不可猜的 token。
//   - token 是 url-safe 随机串；store 只存 sha256(token)，不存明文。
//   - 命中后通过 registry.startBotTurn 把消息发到目标 bot，复用现有 bot/turn 路径。
//   - store 落盘到 stateDir/webhooks.json，原子写（tmp → rename）。
//   - 一个 store 实例对应一个 hub；node 侧不持有 webhook（webhook 只在 hub 上）。
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteSync } from '../store/atomic.js'

const TOKEN_BYTES = 24 // 192 bit，url-safe base64 ≈ 32 字符
const MAX_WEBHOOKS = 256
const TEXT_MAX = 8000
const MAX_RUNS = 256
const TERMINAL_TTL_MS = 24 * 60 * 60_000
const RUN_TIMEOUT_MS = 2 * 60 * 60_000

/** 生成不可猜的 url-safe token。只调用方见明文；store 只存 hash。 */
export function generateWebhookToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url')
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

/** 常量时间比较，防时序侧信道。 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/**
 * 创建一个 webhook store。
 * @param {object} opts
 * @param {string} opts.stateDir 落盘目录
 * @param {object} opts.registry hub 节点注册表（用于 startBotTurn）
 * @param {function} [opts.log] 日志函数
 */
export function createWebhookStore({ stateDir, registry, log = () => {} }) {
  const file = join(stateDir, 'webhooks.json')
  let entries = []
  let runs = []
  let readFailed = false

  function load() {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(data?.webhooks) || (data.runs !== undefined && !Array.isArray(data.runs))) {
        throw new Error('invalid webhook state')
      }
      entries = data.webhooks.slice(0, MAX_WEBHOOKS)
      runs = (data.runs ?? []).slice(0, MAX_RUNS)
    } catch (err) {
      if (err?.code === 'ENOENT') return
      readFailed = true
      log('warn', 'webhook store load failed', { error: String(err?.message ?? err) })
    }
  }

  function persist(nextEntries, nextRuns) {
    if (readFailed) return false
    try {
      atomicWriteSync(file, JSON.stringify({ webhooks: nextEntries, runs: nextRuns }), { mode: 0o600 })
      entries = nextEntries
      runs = nextRuns
      return true
    } catch (err) {
      log('warn', 'webhook store persist failed', { error: String(err?.message ?? err) })
      return false
    }
  }

  load()

  // Keep an uncommitted result until the next read can retry a transient write failure.
  const pendingResults = new Map()
  function flushResult(exchangeId) {
    const next = pendingResults.get(exchangeId)
    if (next && persist(entries, runs.map(run => run.exchangeId === exchangeId ? next : run))) {
      pendingResults.delete(exchangeId)
    }
  }

  function onResult(result) {
    const run = runs.find(item => item.exchangeId === result?.exchangeId)
    if (!run || run.state !== 'running' || pendingResults.has(run.exchangeId) ||
        run.nodeId !== result.nodeId || run.botId !== result.remoteBotId) return
    pendingResults.set(run.exchangeId, {
      ...run, state: result.ok === false ? 'failed' : 'done',
      text: typeof result.text === 'string' ? result.text : '',
      error: result.ok === false ? String(result.error || 'bot-turn-failed') : '', finishedAt: Date.now(),
    })
    flushResult(run.exchangeId)
  }
  registry?.on?.('botTurnResult', onResult)

  function dispatch(run) {
    if (run.state !== 'running' || run.delivery !== 'pending' || pendingResults.has(run.exchangeId) || !registry?.getNode?.(run.nodeId)
      || Date.now() - run.at >= RUN_TIMEOUT_MS) return undefined
    const update = (row) => persist(entries, runs.map(item => item.exchangeId === run.exchangeId ? row : item))
    const { requestText, ...record } = run
    const sending = { ...record, delivery: 'sending' }
    if (!update(sending)) return 'webhook-state-unavailable'
    let started
    try {
      started = registry.startBotTurn(run.nodeId, run.botId, requestText, { exchangeId: run.exchangeId })
    } catch {
      return undefined
    }
    if (!runs.includes(sending) || pendingResults.has(run.exchangeId)) return undefined
    if (started?.ok === true) {
      update({ ...record, delivery: 'sent' })
      return undefined
    }
    if (['node-offline', 'bot-turn-busy'].includes(started?.error)) {
      if (!update(run)) return 'webhook-state-unavailable'
      return undefined
    }
    const error = String(started?.error ?? 'webhook-dispatch-failed')
    if (!update({ ...record, state: 'failed', error, text: '', finishedAt: Date.now() })) return 'webhook-state-unavailable'
    return error
  }
  const onOnline = ({ nodeId } = {}) => {
    if (!nodeId) return
    for (const run of runs) if (run.nodeId === nodeId) dispatch(run)
  }
  registry?.on?.('nodeOnline', onOnline)
  registry?.on?.('e2eEstablished', onOnline)

  function status(exchangeId) {
    flushResult(exchangeId)
    const run = runs.find(item => item.exchangeId === exchangeId)
    if (!run) return undefined
    if (run.state === 'running' && !pendingResults.has(run.exchangeId) && Date.now() - run.at >= RUN_TIMEOUT_MS) {
      const record = { ...run }
      delete record.requestText
      pendingResults.set(exchangeId, { ...record, state: 'failed', error: run.delivery === 'pending' ? 'webhook-not-dispatched' : 'webhook-delivery-unknown', text: '', finishedAt: Date.now() })
      flushResult(exchangeId)
    } else {
      dispatch(run)
    }
    const current = runs.find(item => item.exchangeId === exchangeId)
    if (current.state === 'done') return { state: 'done', text: current.text }
    if (current.state === 'failed') return { state: 'failed', error: current.error, text: current.text }
    return { state: 'running', ...(current.delivery === 'sending' ? { delivery: 'unknown' } : current.delivery === 'pending' ? { delivery: 'pending' } : {}) }
  }

  /** 列出全部 webhook（不含 token hash，只给面板看元数据）。 */
  function list() {
    return entries.map(e => ({
      id: e.id,
      nodeId: e.nodeId,
      botId: e.botId,
      name: e.name,
      createdAt: e.createdAt,
      lastFiredAt: e.lastFiredAt ?? null,
      fireCount: e.fireCount ?? 0,
    }))
  }

  /**
   * 创建一个 webhook。返回明文 token（唯一一次见到明文的机会）。
   * @returns {{ id, token, nodeId, botId, name } | { error }}
   */
  function create({ nodeId, botId, name }) {
    if (typeof nodeId !== 'string' || nodeId.trim() === '') return { error: 'webhook-nodeId-missing' }
    if (typeof botId !== 'string' || botId.trim() === '') return { error: 'webhook-botId-missing' }
    if (entries.length >= MAX_WEBHOOKS) return { error: 'webhook-limit-reached' }
    const token = generateWebhookToken()
    const entry = {
      id: `wh_${randomBytes(4).toString('hex')}`,
      tokenHash: hashToken(token),
      nodeId: nodeId.trim().slice(0, 128),
      botId: botId.trim().slice(0, 128),
      name: typeof name === 'string' ? name.trim().slice(0, 80) : '',
      createdAt: Date.now(),
      fireCount: 0,
    }
    if (!persist([...entries, entry], runs)) return { error: 'webhook-state-unavailable' }
    return { id: entry.id, token, nodeId: entry.nodeId, botId: entry.botId, name: entry.name }
  }

  /** 删除一个 webhook。 */
  function remove(id) {
    const remaining = entries.filter(e => e.id !== id)
    return remaining.length !== entries.length && persist(remaining, runs)
  }

  /**
   * 处理入站 webhook：校验 token → 派发到目标 bot。
   * @param {string} token 明文 token（来自 URL path）
   * @param {string} text 要发给 bot 的消息
   * @returns {{ ok: true, exchangeId? } | { ok: false, error }}
   */
  function fire(token, text, requestId) {
    if (typeof token !== 'string' || token === '') return { ok: false, error: 'webhook-token-missing' }
    const textValue = typeof text === 'string' ? text : ''
    if (textValue.trim() === '') return { ok: false, error: 'webhook-text-empty' }
    if (textValue.length > TEXT_MAX) return { ok: false, error: 'webhook-text-too-long' }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId))) {
      return { ok: false, error: 'webhook-request-id-invalid' }
    }

    // 常量时间查找 token
    const entry = entries.find(e => safeEqual(e.tokenHash, hashToken(token)))
    if (entry === undefined) return { ok: false, error: 'webhook-token-invalid' }

    const now = Date.now()
    const textHash = requestId === undefined ? undefined : hashToken(textValue)
    for (const run of runs) {
      if (run.state === 'running' && now - run.at >= RUN_TIMEOUT_MS) status(run.exchangeId)
    }
    const retained = runs.filter(run => run.state === 'running' || now - run.finishedAt < TERMINAL_TTL_MS)
    const replay = requestId === undefined ? undefined : retained.find(run => run.webhookId === entry.id && run.requestId === requestId)
    if (replay) {
      if (replay.textHash !== textHash) return { ok: false, error: 'webhook-request-conflict' }
      const error = dispatch(replay)
      return error ? { ok: false, error } : { ok: true, exchangeId: replay.exchangeId }
    }

    if (typeof registry?.startBotTurn !== 'function') return { ok: false, error: 'webhook-registry-missing' }
    if (!registry.getNode?.(entry.nodeId)) return { ok: false, error: 'webhook-node-offline' }
    if (retained.length >= MAX_RUNS) return { ok: false, error: 'webhook-run-limit-reached' }

    const exchangeId = `bx-${randomBytes(12).toString('hex')}`
    const run = { webhookId: entry.id, nodeId: entry.nodeId, botId: entry.botId, requestId, textHash, exchangeId, state: 'running', delivery: 'pending', requestText: textValue, at: now }
    const updated = { ...entry, lastFiredAt: now, fireCount: (entry.fireCount ?? 0) + 1 }
    if (!persist(entries.map(item => item === entry ? updated : item), [...retained, run])) {
      return { ok: false, error: 'webhook-state-unavailable' }
    }
    const error = dispatch(run)
    if (error) return { ok: false, error }

    log('info', 'webhook fired', { id: entry.id, nodeId: entry.nodeId, exchangeId })
    return { ok: true, exchangeId }
  }

  return { list, create, remove, fire, status, dispose() {
    registry?.off?.('botTurnResult', onResult)
    registry?.off?.('nodeOnline', onOnline)
    registry?.off?.('e2eEstablished', onOnline)
  } }
}
