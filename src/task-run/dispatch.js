/**
 * createFrameDispatcher: extracts the "ds-bot receiver" cases from the big dispatch switch in
 * lib/node/index.js, making them importable and testable independently.
 *
 * Bot receivers and the Bot/memory transport services are handled here;
 * all other cases stay in index.js dispatch.
 */
// 偏差：bot-*/turn-* 不在允许导入的目录内，暂从 lib/ 引用（不复制），待 assembly 切片处理。
import { HUB_TO_NODE, MEMORY, NODE_TO_HUB, validateBotTurn, validateModelSync, validateApprovalAnswer } from '../wire/index.js'
import { handleBotTurnFrame } from '../../lib/bot-turn.js'
import { handleBotCreateFrame } from '../../lib/bot-create.js'
import { handleBotHistoryFrame } from '../../lib/bot-history.js'
import { handleBotUpdateFrame } from '../../lib/bot-update.js'
import { handleBotDeleteFrame } from '../../lib/bot-delete.js'
import { handleBotStopFrame } from '../../lib/bot-stop.js'
import { handleBotSteerFrame } from '../../lib/bot-steer.js'
import { handleBotActionFrame } from '../../lib/bot-action.js'
import { handleBotAttachFrame } from '../../lib/bot-attach.js'
import { createTurnSeq } from '../../lib/node/turn-seq.js'
import { createTurnReplay } from '../../lib/node/turn-replay.js'

/** isPlainObject helper (same as index.js) */
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

function swallow(p) { Promise.resolve(p).catch(() => {}) }

/**
 * Returns a dispatch(frame, d?) function for Bot receivers and transport services.
 * Returns `true` if the frame was handled, `false` if it should fall through to index.js default.
 */
export function createFrameDispatcher({ ctx, send, sendError, engine, logger, stateDir, memory, network, peerDirect = false, onModelSync, onApprovalAnswer, hubCaps }) {
  const turnSeq = createTurnSeq(stateDir)
  const replay = peerDirect ? createTurnReplay() : null
  return function dispatchReceiverFrame(frame, d, reply = send) {
    const data = d ?? (isPlainObject(frame?.d) ? frame.d : {})
    switch (frame?.t) {
      case HUB_TO_NODE.BOT_DIRECTORY:
        network?.receiveDirectory(data)
        return true
      case HUB_TO_NODE.BOT_MESSAGE:
        swallow(network?.receiveMessage(data))
        return true
      case HUB_TO_NODE.REL_FRAME:
      case HUB_TO_NODE.REL_ACK:
        network?.receiveReliable?.(frame.t, data)
        return true
      case HUB_TO_NODE.TEAM_ACT_RESULT:
        network?.receiveTeamActResult?.(data)
        return true
      case HUB_TO_NODE.BOT_TURN:
        if (replay && validateBotTurn(data).ok) {
          swallow(replay.run(data.exchangeId.trim(), async () => {
            let result
            await handleBotTurnFrame({ frame, data, ctx, send: (...args) => { result = args }, sendError, engine, turnSeq, logger })
            return result
          }, reply).then(accepted => {
            if (!accepted) reply(NODE_TO_HUB.BOT_TURN_RESULT, { nodeId: data.nodeId, remoteBotId: data.remoteBotId,
              exchangeId: data.exchangeId.trim(), ok: false, text: '', seq: 0, error: 'bot-turn-busy' })
          }))
        } else {
          // bot/trace 只回给 hub：来自对等节点的回合（reply 不是 send）与重放路径都不带 hubCaps，不发 trace 帧。
          swallow(handleBotTurnFrame({ frame, data, ctx, send: reply, sendError, engine, turnSeq, logger, ...(reply === send ? { hubCaps } : {}) }))
        }
        return true
      case HUB_TO_NODE.BOT_CREATE:
        swallow(handleBotCreateFrame({ frame, data, ctx, send, sendError, engine }))
        return true
      case HUB_TO_NODE.BOT_HISTORY:
        swallow(handleBotHistoryFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_UPDATE:
        swallow(handleBotUpdateFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_DELETE:
        swallow(handleBotDeleteFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_STOP:
        swallow(handleBotStopFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_STEER:
        swallow(handleBotSteerFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_ACTION:
        swallow(handleBotActionFrame({ frame, data, ctx, send, sendError }))
        return true
      case HUB_TO_NODE.BOT_ATTACH:
        // Synchronous on purpose: the chunks must be registered before the bot/turn that follows on the same link.
        handleBotAttachFrame({ frame, data, ctx, send, sendError, logger })
        return true
      // P1 模型同步帧：hub 是模型 ref 的唯一事实源，node 收到后通知 ds-bot 更新。
      // onModelSync 由 assembly 注入（连 ds-bot 时才存在）；旧 node 忽略此帧（return false）。
      case HUB_TO_NODE.MODEL_SYNC: {
        const checked = validateModelSync(data)
        if (!checked.ok) {
          logger?.warn?.('node/model-sync refused', { error: checked.error })
          return true
        }
        const { requestId, nodeId } = checked.sync
        if (typeof onModelSync === 'function') {
          Promise.resolve().then(() => onModelSync(checked.sync, send)).catch(err => {
            logger?.warn?.('node/model-sync handler failed', { error: String(err?.message ?? err) })
            send(NODE_TO_HUB.MODEL_SYNC_RESULT, { requestId, nodeId, ok: false, applied: [], error: String(err?.message ?? err).slice(0, 200) })
          })
        } else {
          send(NODE_TO_HUB.MODEL_SYNC_RESULT, { requestId, nodeId, ok: false, applied: [], error: 'model-sync-not-supported' })
        }
        return true
      }
      // M4：记忆通道的下行三类。真正的读写在 S4 的 outbox/inject 里，
      // 这里只负责把帧交给 memory-link，不让它落进未知帧的告警里。
      case MEMORY.SNAPSHOT:
      case MEMORY.READ_RESULT:
      case MEMORY.WRITE_RESULT:
        if (!memory) return false
        memory.dispatch(frame.t, data)
        return true
      // 审批答复（hub → node）：主控面板用户给出 allow/reject/cancel，
      // 转交给 ds-bot 的 onApproval 侦听器结算。
      case HUB_TO_NODE.APPROVAL_ANSWER: {
        const checked = validateApprovalAnswer(data)
        if (!checked.ok) {
          logger?.warn?.('hub/approval-answer refused', { error: checked.error })
          return true
        }
        if (typeof onApprovalAnswer === 'function') {
          Promise.resolve().then(() => onApprovalAnswer(checked.answer)).catch(err => {
            logger?.warn?.('hub/approval-answer handler failed', { error: String(err?.message ?? err) })
          })
        }
        return true
      }
      default:
        return false
    }
  }
}
