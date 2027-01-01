/**
 * bot/action 帧处理：hub → node，主控替用户对节点 Bot 的界面状态做操作
 * （回答卡片、停止或追问后台任务）。节点上的 Bot 没有界面，这些操作只能从主控来。
 *
 * 接收方由副机 ds-bot 通过 ctx.provide('remote-agent:bot-action', fn) 注册，
 * 收到 { remoteBotId, action, params }，返回 { ok, error?, detail? }。
 * 没有接收方（旧版 ds-bot）回 ok:false + bot-action-no-receiver，让主控如实告诉用户。
 */
import { validateBotAction, validateBotActionResult, NODE_TO_HUB } from './protocol.js'

export const BOT_ACTION_RECEIVER = 'remote-agent:bot-action'

// A bot/action may arrive twice (a hub retry, a replayed frame). The receiver acts once: a repeat of a
// requestId gets the first answer again, without starting a second task or sending a second message.
const ACTION_MEMORY_MAX = 256
const ACTION_MEMORY_MS = 10 * 60_000
const seenActions = new Map()
function remembered(requestId) {
  const hit = seenActions.get(requestId)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at > ACTION_MEMORY_MS) { seenActions.delete(requestId); return undefined }
  return hit.result
}
function remember(requestId, result) {
  seenActions.set(requestId, { at: Date.now(), result })
  while (seenActions.size > ACTION_MEMORY_MAX) seenActions.delete(seenActions.keys().next().value)
}
/** Test hook: forget every remembered action. */
export function forgetBotActions() { seenActions.clear() }

/**
 * @param {{ frame, data, ctx, send, sendError }} opts
 */
export async function handleBotActionFrame({ frame, data, ctx, send, sendError }) {
  const checked = validateBotAction(data)
  if (!checked.ok) {
    sendError(frame.id, checked.error, `bot/action validation failed: ${checked.error}`)
    // A frame that names its request still gets an answer, so the hub does not wait for it.
    if (typeof data?.requestId === 'string' && data.requestId.trim() !== '') {
      send(NODE_TO_HUB.BOT_ACTION_RESULT, { requestId: data.requestId.trim(), ok: false, error: checked.error }, { replyTo: frame.id })
    }
    return
  }
  const { nodeId, requestId, remoteBotId, action, params } = checked.action
  const key = JSON.stringify([nodeId, remoteBotId, action, params.taskId, requestId])

  let receiver
  try { receiver = ctx?.get?.(BOT_ACTION_RECEIVER) } catch { receiver = undefined }
  if (typeof receiver !== 'function') {
    send(NODE_TO_HUB.BOT_ACTION_RESULT, { requestId, ok: false, error: 'bot-action-no-receiver' }, { replyTo: frame.id })
    return
  }
  try {
    let pending = remembered(key)
    if (pending === undefined) {
      pending = Promise.resolve(receiver({ remoteBotId, action, params, requestId }))
      remember(key, pending)
    }
    const result = await pending
    const failed = result?.ok === false
    if (action === 'event-probe') {
      const snapshot = !failed && validateBotActionResult({ requestId, ok: true, snapshot: result?.snapshot }).result?.snapshot
      send(NODE_TO_HUB.BOT_ACTION_RESULT, snapshot ? { requestId, ok: true, snapshot }
        : { requestId, ok: false, error: 'event-probe-failed' }, { replyTo: frame.id })
      return
    }
    const worker = !failed && action.startsWith('worker-') && result?.worker?.id === params.taskId
      ? validateBotActionResult({ requestId, ok: true, worker: result.worker }).result.worker : undefined
    send(
      NODE_TO_HUB.BOT_ACTION_RESULT,
      {
        requestId,
        ok: !failed,
        ...(worker ? { worker } : {}),
        error: failed ? (result?.error ?? 'bot-action-failed') : null,
        detail: typeof result?.detail === 'string' ? result.detail : null,
      },
      { replyTo: frame.id },
    )
  } catch (err) {
    // A failed attempt is not remembered: the hub may retry it for real.
    seenActions.delete(key)
    const error = action === 'event-probe' ? 'event-probe-failed' : `bot-action-failed: ${err?.message ?? String(err)}`
    send(NODE_TO_HUB.BOT_ACTION_RESULT, { requestId, ok: false, error }, { replyTo: frame.id })
  }
}
