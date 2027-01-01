/**
 * 主机侧节点注册表·核心（零外部依赖）。
 *
 * 定位：hub 眼里"有哪些副机、它们各自在跑什么"的唯一真身。
 *
 * 三条不变式（与 protocol.js / task-store.js 的契约对齐）：
 *   1. **任务状态的真身在副机** —— hub 只维护投影。断连只把 online 置 false，
 *      绝不清 tasks；重连后靠副机主动 task/sync 全量重建视图。
 *   2. **同 nodeId 第二实例拒掉新的** —— 正在跑的任务不能被挤掉，保住已在跑的那个连接。
 *   3. **任何一帧的解析失败只记日志** —— 一个畸形帧不能打挂 host。
 *
 * 两种接入方式的接入/握手在 registry-handshake.js，帧摄入在 registry-ingest.js，
 * 各自以 mixin 合入（见文件尾的 NodeRegistry 组合）。
 *
 * 本文件是 hub 目录的依赖叶子（不反向 import index.js —— 会成环）。
 *
 * P1-4 拆分：RelayLink → relay-link.js（此处 re-export 保持 import 兼容），
 * 日志器与小工具 → hub-util.js，帧摄入 → registry-ingest.js，
 * 连接接入/握手/身份 → registry-handshake.js。本文件只留核心注册表。
 */
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomicAsync } from '../identity.js'
import {
  DEFAULT_ACK_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_PULL_TIMEOUT_MS,
  ERROR_CODE,
  HUB_TO_NODE,
  NODE_TO_HUB,
  PEER,
  RemoteAgentError,
  TASK_STATUS,
  TERMINAL_STATUS,
  encodeBinaryFrame,
  encodeFrame,
  envelope,
  newId,
  validateJobsFrame,
  validateModelSync,
} from '../protocol.js'
// 视图投影共享层：registry 给工具用的任务视图与 UI 路由共用同一份白名单。
import { taskView as taskProjection } from './views.js'
import { errText } from './hub-util.js'
// 统一错误翻译层（2026-10-20，体验提升 ①）：连接失败时给面板"人话 + 下一步"。
import { explainError } from '../explain-error.js'
import { withIngest } from './registry-ingest.js'
import { locateBot } from './bot-locate.js'
import { withHandshake } from './registry-handshake.js'
import { createPeerRouter, isPeerBotType } from '../node/peer-link.js'
import { createPairKeyStore } from '../node/peer-auth.js'

// RelayLink 真身在 relay-link.js；re-export 让既有 import 路径继续可用。
export { RelayLink } from './relay-link.js'
import { resolveE2EHeal } from './e2e-heal.js'

const signedNodeIdentities = new WeakMap()
const jobsWriters = new Map()

/**
 * A bot/turn that names attachments follows its bot/attach chunks, which always travel on the hub link
 * (bot/attach is not a peer bot type). Sending that turn over a peer-direct socket could overtake the chunks,
 * so it takes the hub link too: one connection, so the chunks are in front of the turn.
 */
const HUB_ONLY_AFTER_ATTACH_MS = 120_000
function carriesAttachments(type, data) {
  return type === 'bot/turn' && Array.isArray(data?.attachments) && data.attachments.length > 0
}

function peerHostname(peerUrl) {
  if (typeof peerUrl !== 'string' || !URL.canParse(peerUrl)) return undefined
  return new URL(peerUrl).hostname || undefined
}

/**
 * 节点注册表。
 *
 * @typedef {object} HubTask
 * @property {string} taskId
 * @property {string} nodeId
 * @property {object} spec          派单时的 TaskSpec（协议层已归一化）
 * @property {string} status
 * @property {boolean} accepted
 * @property {object|null} handoff  副机上报的交接卡
 * @property {object|null} manifest hub 侧从 handoff 派生的产物清单
 * @property {Set<object>} waiters  等待 accept / 终态的等待者
 */
class NodeRegistryCore extends EventEmitter {
  /**
   * @param {object} [identity] hub 身份（lib/identity.js loadOrCreateHubIdentity 的返回值）。
   *   缺省 / 不完整 = hub 身份认证能力关闭：welcome 不带 identity，relay 不追发，
   *   副机按旧协议处理 —— 身份子系统故障绝不演变成"拒绝所有副机"。
   */
  // `peerDirectHub`: the hub itself also dials nodes for Bot turns (off by default, AC 0.4.40: the hub already has a
  // link to each node; direct links are for node ↔ node).
  constructor({ log, limits = {}, relay = null, identity = null, audit = null, e2eHeal = undefined, stateDir = '', peerDirectHub = false } = {}) {
    super()
    this.peerDirectHub = peerDirectHub === true
    /** One key per pair of nodes, for their direct link (lib/node/peer-auth.js); kept across restarts. */
    this.pairKeys = createPairKeyStore(typeof stateDir === 'string' && stateDir ? path.join(stateDir, 'peer-pair-keys.json') : '')
    this.setMaxListeners(50)
    // fork.63: the hub starts the e2e handshake itself (see e2e-heal.js). Test/ops knob only; it is not a panel setting.
    this.e2eHealCfg = resolveE2EHeal(e2eHeal)
    /** nodeId → { attempts, waits, timer }: nodes that are online without a session and are being re-keyed. */
    this.e2eHealState = new Map()
    /** nodeId → last time an e2e-reset was sent because a frame could not be opened. */
    this.e2eOpenFailResetAt = new Map()
    this.log = log ?? (() => {})
    this.onTaskTerminal = undefined
    this.limits = {
      helloTimeoutMs: 10_000,
      heartbeatMs: DEFAULT_HEARTBEAT_MS,
      ackTimeoutMs: DEFAULT_ACK_TIMEOUT_MS,
      pullTimeoutMs: DEFAULT_PULL_TIMEOUT_MS,
      maxPullBytes: 512 * 1024 * 1024,
      maxTasksPerNode: 64,
      // 两阶段审批（提案 #2）：挂起超过此时长自动拒绝（fail-closed）。
      // 0 = 不设超时（任务一直挂着等人，仍不会自动批准）。
      approvalTimeoutMs: 30 * 60 * 1000,
      ...limits,
    }
    /** @type {import('./audit-log.js').createAuditLog | null} 审计写入器（提案 #19，null = 关闭）。 */
    this.audit = audit && typeof audit.record === 'function' ? audit : null
    /** nodeId → rec */
    this.nodes = new Map()
    /**
     * 连接尝试历史（2026-10-20，体验提升 ①）。
     *
     * 问题：副机连不上时，主机只显示「0 在线」，**没有任何原因**。
     * 实测用户为此排查了两天（重启回引导页、19387 不监听、SMB 密码…）。
     *
     * 这里记**每一次连接尝试的结果**（成功/失败 + 原因 + 时间 + 远端地址），
     * 面板据此显示"最后尝试 2 分钟前 —— 握手超时 → 检查…"。
     *
     * 上限 50 条（环形）：这是给人看的诊断线索，不是审计日志
     * （审计是 audit.jsonl，那是给合规/追溯用的）。
     */
    this.connectionLog = []
    /** 等 hello 的连接 */
    this.pending = new Set()
    /** taskId → NodeJS.Timeout（两阶段审批的自动拒绝定时器，提案 #2） */
    this.pendingApprovals = new Map()
    /** taskId → HubTask（全局索引，工具只拿得到 taskId） */
    this.tasks = new Map()
    /** reqId → { resolve, timer }（提案 #25：远程文件请求的等待者表） */
    this.fsPending = new Map()
    /**
     * reqId → { resolve, timer }（2026-10-17：工作区共享请求的等待者表）。
     *
     * 与 fsPending **刻意分开**：fs 是"读文件内容"、share 是"探测共享状态并
     * 生成命令"，两者语义不同。混用一张表会让超时归因变模糊（一条 share 超时
     * 被记成 fs-timeout，排查方向直接跑偏）。
     */
    this.sharePending = new Map()
    /**
     * requestId → { nodeId, kind, resolve, reject, timer }：bot/create、bot/update 的等待者表。
     * create 与 update 共用一张表和一条路径（requestRpc），两者不会漂移。
     * 表有上限（botRpcMax），超限直接拒绝，不无界增长。
     */
    this.botRpcPending = new Map()
    this.botRpcMax = 32
    this.botRpcTimeoutMs = 20_000
    this.on('botCreateResult', (r) => this.settleBotRpc('create', r))
    this.on('botUpdateResult', (r) => this.settleBotRpc('update', r))
    // history 共用同一张表和同一条出口；只是超时更短（15 s）。
    this.botHistoryTimeoutMs = 15_000
    this.on('botHistoryResult', (r) => this.settleBotRpc('history', r))
    this.on('botStopResult', (r) => this.settleBotRpc('stop', r))
    this.modelSyncPending = new Map()
    this.modelSyncMax = 32
    this.modelSyncTimeoutMs = 10_000
    this.on('modelSyncResult', (r) => this.settleModelSync(r))
    /**
     * exchangeId → { nodeId, state, text, error, at }：面板发起的 bot/turn 作业环。
     * 回合可能跑几分钟，HTTP 请求不等它；面板轮询 botTurnStatus。
     * 有上限（botTurnMax，先进先出淘汰）且有 TTL（botTurnTtlMs），不会无界增长。
     */
    this.botTurns = new Map()
    this.botTurnMax = 32
    this.botTurnTtlMs = 10 * 60_000
    /**
     * 在途（running）回合的硬超时：远长于 TTL。TTL 只管「已结束、等人来取」的条目；一个还在
     * 跑的回合（可能连着节点掉线重连）不能因为 10 分钟到了就被当作过期丢掉，否则节点晚到的
     * 真结果找不到条目。到硬超时才判失败（bot-turn-hard-timeout）并写审计，面板能看到原因。
     */
    this.botTurnHardTimeoutMs = 2 * 60 * 60_000
    this.on('botTurnResult', (r) => this.settleBotTurn(r))
    /** @type {import('./pull-manager.js').PullManager | undefined} */
    this.pulls = undefined
    /** @type {import('./relay-link.js').RelayLink | undefined} */
    this.relay = relay ?? null
    /** hub 身份（P2-11）：privateKeyB64/publicKeyB64/fingerprint；null = 无身份能力。 */
    this.identity = identity && typeof identity.privateKeyB64 === 'string' ? identity : null
    this.timer = undefined
    this.closed = false
    this.startedAt = Date.now()
    this.jobsFile = typeof stateDir === 'string' && stateDir ? path.join(stateDir, 'node-jobs.json') : ''
    if (this.jobsFile) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.jobsFile, 'utf8'))
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('invalid node jobs snapshot')
        for (const [nodeId, snapshot] of Object.entries(saved)) {
          const checked = validateJobsFrame(snapshot)
          if (!checked.ok) { this.log('warn', 'invalid saved jobs snapshot', { nodeId, code: checked.error }); continue }
          this.nodes.set(nodeId, { nodeId, online: false, since: snapshot.at, lastSeen: snapshot.at,
            tasks: new Map(), pendingPulls: new Map(), jobs: checked.jobs.jobs, jobsAt: checked.jobs.at })
        }
      } catch (err) { if (err.code !== 'ENOENT') this.log('warn', 'jobs snapshot load failed', { error: errText(err) }) }
    }
  }

  persistJobs() {
    if (!this.jobsFile || this.closed) return
    const file = this.jobsFile
    let writer = jobsWriters.get(file)
    if (!writer) {
      writer = {}
      jobsWriters.set(file, writer)
      writer.done = Promise.resolve().then(async () => {
        while (writer.latest) {
          const { snapshot, log } = writer.latest
          writer.latest = undefined
          try {
            await writeJsonAtomicAsync(file, snapshot)
          } catch (err) {
            log('warn', 'jobs snapshot save failed', { error: errText(err) })
          }
        }
        jobsWriters.delete(file)
      })
    }
    writer.latest = {
      snapshot: Object.fromEntries([...this.nodes.values()].filter(rec => Array.isArray(rec.jobs))
        .map(rec => [rec.nodeId, { at: rec.jobsAt, jobs: rec.jobs }])),
      log: (...args) => this.log(...args),
    }
    this.jobsWrite = writer.done
  }

  /** 绑定产物拉取管理器（二进制帧路由目标）。 */
  bindPulls(pulls) {
    this.pulls = pulls
  }

  /**
   * 审计一条事件（提案 #19）。绝不抛、绝不阻塞 —— 审计挂了任务链路照常跑，
   * 这是不变式（见 audit-log.js 头注释的优先级 1）。
   */
  auditRecord(event, fields) {
    try {
      this.audit?.record(event, fields)
    } catch {
      /* 审计层的任何异常都不上抛 */
    }
  }

  // ─────────────────────────── 自动选节点（提案 #14） ───────────────────────────

  /**
   * 负载感知自动选节点：不指定 node 时按"在跑任务数 → CPU → 内存占用 → nodeId"
   * 逐级排序取最优。逐级比较而非加权求和——权重魔法数永远有反例，而字典序
   * 确定可解释、可测试。
   *
   * @param {object} [o]
   * @param {string} [o.mode] 'agent' 时只考虑支持 agent 后端的节点
   *   （hello.agentMode !== false）；'exec' 无能力要求。
   * @param {Array<{nodeId: string}>} [o.candidates] 候选节点摘要（repo 路由
   *   预筛后的子集，提案 #13）。省略用全部在线节点；空数组返回 null。
   * @returns {string|null} 最优节点 id；没有在线节点 / 无能力匹配的节点时 null。
   */
  pickAutoNode({ mode, candidates } = {}) {
    // candidates 传的是"候选节点引用"（repo 路由预筛出的子集，提案 #13）——
    // 统一按 nodeId 解析回完整 rec（与 onlineNodes 同形态），下游的
    // agentMode 过滤 / 负载字段都读 rec 上的 hello/resource。
    const online = Array.isArray(candidates)
      ? candidates.map((c) => this.nodes.get(c?.nodeId)).filter((r) => r && r.online)
      : this.onlineNodes()
    if (online.length === 0) return null
    const capable = mode === 'agent' ? online.filter((n) => n.hello?.agentMode === true) : online
    if (capable.length === 0) return null

    const activeOf = (n) => {
      const rec = this.nodes.get(n.nodeId)
      if (!rec || !(rec.tasks instanceof Map)) return 0
      let count = 0
      for (const t of rec.tasks.values()) {
        if (t && !TERMINAL_STATUS.has(t.status)) count += 1
      }
      return count
    }
    // cpuPct 缺失（老遥测未到）视为 +Inf——显式"有数据的优先"；
    // ⚠ 比较必须用 cmp 而非减法：Infinity - Infinity = NaN，会让 sort 行为未定义。
    const cpuOf = (n) => (typeof n.resource?.cpuPct === 'number' ? n.resource.cpuPct : Number.POSITIVE_INFINITY)
    const memRatioOf = (n) => {
      const used = n.resource?.memUsedMb
      const total = n.resource?.memTotalMb
      return typeof used === 'number' && typeof total === 'number' && total > 0 ? used / total : Number.POSITIVE_INFINITY
    }
    const cmp = (a, b) => (a === b ? 0 : a < b ? -1 : 1)

    capable.sort((a, b) => {
      const byActive = cmp(activeOf(a), activeOf(b))
      if (byActive !== 0) return byActive
      const byCpu = cmp(cpuOf(a), cpuOf(b))
      if (byCpu !== 0) return byCpu
      const byMem = cmp(memRatioOf(a), memRatioOf(b))
      if (byMem !== 0) return byMem
      return a.nodeId < b.nodeId ? -1 : 1 // 稳定 tie-break：同负载按 id 字典序
    })
    return capable[0].nodeId
  }

  /**
   * 按仓库选节点（提案 #13）：在"持有匹配仓库的在线节点"里做负载感知
   * 自动选。匹配口径：repo 名精确（大小写不敏感）> url 包含 > 本机路径
   * 包含 —— 三种写法都收，用户给 `my-app`、`github.com/me/my-app` 或
   * `D:\code\my-app` 都能命中。
   *
   * @param {string} repo 仓库名 / url 片段 / 本机路径片段
   * @param {object} [o] 同 pickAutoNode 的 { mode }
   * @returns {{ nodeId: string, repo: {name,url,path} }|null} 命中的节点与
   *   具体匹配到的仓库条目（workspace 兜底用）；无匹配返回 null。
   */
  pickNodeByRepo(repo, o = {}) {
    const want = typeof repo === 'string' ? repo.trim().toLowerCase() : ''
    if (want === '') return null
    const online = this.onlineNodes()
    const matches = []
    for (const n of online) {
      const rec = this.nodes.get(n.nodeId)
      if (!rec || !Array.isArray(rec.repos)) continue
      // 名字精确优先于包含匹配：先记包含匹配，遇到精确匹配直接定胜负
      let hit = null
      for (const r of rec.repos) {
        if (r.name.toLowerCase() === want) {
          hit = { nodeId: n.nodeId, repo: r }
          break
        }
        if (!hit && ((r.url !== '' && r.url.toLowerCase().includes(want)) || (r.path !== '' && r.path.toLowerCase().includes(want)))) {
          hit = { nodeId: n.nodeId, repo: r }
        }
      }
      if (hit) matches.push(hit)
    }
    if (matches.length === 0) return null
    // 名字精确匹配优先于包含匹配（跨节点同理）——但用 filter 而非 find：
    // 多个节点都精确持有时仍要交给负载排序挑，不能偷懒取第一个。
    const exacts = matches.filter((m) => m.repo.name.toLowerCase() === want)
    const pool = exacts.length > 0 ? exacts : matches
    const best = this.pickAutoNode({ ...o, candidates: pool.map((m) => ({ nodeId: m.nodeId })) })
    if (!best) return null
    return pool.find((m) => m.nodeId === best) ?? null
  }

  /** 全部在线节点上报的仓库名集合（去重）——repo 路由失败时给调用方提示用。 */
  knownRepoNames() {
    const names = new Set()
    for (const rec of this.nodes.values()) {
      if (!rec.online || !Array.isArray(rec.repos)) continue
      for (const r of rec.repos) {
        if (typeof r.name === 'string' && r.name !== '') names.add(r.name)
      }
    }
    return [...names]
  }

  /**
   * 在**指定节点**的上报清单里找匹配仓库（与 pickNodeByRepo 同一匹配口径，
   * 但不做跨节点路由）——用户同时给了 node + repo 时，repo 只用来兜
   * workspace，不能悄悄把任务派去别的机器。
   *
   * @returns {{name,url,path}|null} 匹配的仓库条目；没有则 null。
   */
  findRepoOn(nodeId, repo) {
    const want = typeof repo === 'string' ? repo.trim().toLowerCase() : ''
    if (want === '') return null
    const rec = this.nodes.get(nodeId)
    if (!rec || !Array.isArray(rec.repos)) return null
    let contains = null
    for (const r of rec.repos) {
      if (r.name.toLowerCase() === want) return r
      if (!contains && ((r.url !== '' && r.url.toLowerCase().includes(want)) || (r.path !== '' && r.path.toLowerCase().includes(want)))) {
        contains = r
      }
    }
    return contains
  }

  // ─────────────────────────── 任务视图 ───────────────────────────

  /** 取任务；不存在则登记一个（副机先上报、hub 后知道的情况）。 */
  ensureTask(nodeId, taskId) {
    if (typeof taskId !== 'string' || taskId === '') {
      this.log('warn', 'frame without taskId', { nodeId })
      return undefined
    }
    const existing = this.tasks.get(taskId)
    if (existing) return existing.nodeId === nodeId ? existing : undefined
    const rec = this.nodes.get(nodeId)
    if (!rec) return undefined
    const t = {
      taskId,
      nodeId,
      spec: null,
      status: TASK_STATUS.QUEUED,
      accepted: false,
      adopted: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: null,
      endedAt: null,
      durationMs: null,
      mode: null,
      goal: null,
      workspace: null,
      sessionId: null,
      exit: null,
      changed: [],
      error: null,
      summary: null,
      manifestCounts: null,
      manifest: null,
      handoff: null,
      progressTail: [],
      logTail: [],
      waiters: new Set(),
    }
    rec.tasks.set(taskId, t)
    this.tasks.set(taskId, t)
    this.log('info', 'task adopted from node report', { taskId, nodeId })
    return t
  }

  getTask(taskId) {
    return this.tasks.get(taskId)
  }

  listTasks() {
    return [...this.tasks.values()]
  }

  /**
   * 工具 remote_status 的输出形状。
   *
   * **必须经 views.js 投影**：这里的每个字段都源自副机上报（`exit`/`changed`/
   * `summary`/`error` 里可能有副机版本的诊断字段），而工具返回值会进会话日志。
   * 此前是逐字段裸拷贝（`exit: t.exit` 等），等于把"副机写什么就回什么"交给模型。
   *
   * 与 UI 路径共用同一份白名单 —— 这是把投影收敛到 views.js 的意义：
   * 新增消费方无处可绕开。
   */
  taskView(t) {
    const rec = this.nodes.get(t.nodeId)
    const base = taskProjection(
      {
        ...t,
        nodeOnline: Boolean(rec?.online),
        // taskProjection 读 t.summary.text，而注册表里存的是 summary 对象
        summary: t.summary && typeof t.summary === 'object' ? t.summary : null,
      },
      { tail: 6 },
    )
    return {
      ...base,
      accepted: t.accepted === true,
      handoffAvailable: Boolean(t.handoff),
    }
  }

  // ─────────────────────────── 等待器 ───────────────────────────

  /**
   * 等一个任务满足条件。超时与取消都会 reject，且一定清理定时器与监听器。
   */
  waitFor(t, predicate, { timeoutMs = 0, signal, label = 'wait' } = {}) {
    if (predicate(t)) return Promise.resolve(t)
    return new Promise((resolve, reject) => {
      const state = { settled: false, timer: undefined, onAbort: undefined }
      const waiter = { check: () => {}, fail: () => {} }
      const settle = (fn, arg) => {
        if (state.settled) return
        state.settled = true
        if (state.timer) clearTimeout(state.timer)
        if (state.onAbort && signal) {
          try {
            signal.removeEventListener('abort', state.onAbort)
          } catch {
            /* signal 可能已失效 */
          }
        }
        t.waiters.delete(waiter)
        fn(arg)
      }
      waiter.check = () => {
        if (predicate(t)) settle(resolve, t)
      }
      waiter.fail = (err) => settle(reject, err)

      if (timeoutMs > 0) {
        state.timer = setTimeout(() => {
          settle(reject, new RemoteAgentError(`${label}: timeout after ${timeoutMs}ms`, ERROR_CODE.INTERNAL))
        }, timeoutMs)
        if (state.timer.unref) state.timer.unref()
      }
      if (signal) {
        state.onAbort = () => settle(reject, new RemoteAgentError(`${label}: aborted`, 'aborted'))
        if (signal.aborted) {
          state.onAbort()
          return
        }
        signal.addEventListener('abort', state.onAbort, { once: true })
      }
      t.waiters.add(waiter)
      if (predicate(t)) waiter.check()
    })
  }

  /** 等 task/accept（或任务直接进入终态 —— 例如工作区被拒）。 */
  awaitAccepted(taskId, opts = {}) {
    const t = this.tasks.get(taskId)
    if (!t) return Promise.reject(new RemoteAgentError(`unknown taskId: ${taskId}`, ERROR_CODE.TASK_UNKNOWN))
    return this.waitFor(t, (x) => x.accepted === true || x.status === 'delivery_unknown' || TERMINAL_STATUS.has(x.status), {
      label: `task ${taskId} accept`,
      timeoutMs: opts.timeoutMs ?? this.limits.ackTimeoutMs,
      signal: opts.signal,
    })
  }

  /** 等任务进入终态。 */
  awaitTerminal(taskId, opts = {}) {
    const t = this.tasks.get(taskId)
    if (!t) return Promise.reject(new RemoteAgentError(`unknown taskId: ${taskId}`, ERROR_CODE.TASK_UNKNOWN))
    return this.waitFor(t, (x) => TERMINAL_STATUS.has(x.status), {
      label: `task ${taskId} terminal`,
      timeoutMs: opts.timeoutMs ?? 0,
      signal: opts.signal,
    })
  }

  resolveWaiters(t) {
    if (!t.waiters || t.waiters.size === 0) return
    for (const w of [...t.waiters]) {
      try {
        w.check()
      } catch {
        /* 单个等待者出错不影响其他 */
      }
    }
  }

  // ─────────────────────────── 任务下发 ───────────────────────────

  clearTaskDispatchTimer(t) {
    clearTimeout(t.dispatchTimer)
    t.dispatchTimer = undefined
  }

  confirmTaskDispatch(t) {
    if (!t.dispatchId || t.dispatchRejected) return
    this.clearTaskDispatchTimer(t)
    t.accepted = true
    if (t.status === 'delivery_unknown') t.status = TASK_STATUS.QUEUED
    if (t.error?.code === 'delivery-unknown') t.error = null
  }

  sendTaskStart(t) {
    t.dispatchId = newId('m')
    const sent = this.send(t.nodeId, HUB_TO_NODE.TASK_START, { ...t.spec }, { id: t.dispatchId })
    if (!sent || t.accepted || TERMINAL_STATUS.has(t.status)) return sent

    // No ACK proves neither acceptance nor rejection. Keep the original ID and query it; never submit again here.
    if (this.limits.ackTimeoutMs > 0) {
      t.dispatchTimer = setTimeout(() => {
        t.dispatchTimer = undefined
        if (this.tasks.get(t.taskId) !== t || t.accepted || TERMINAL_STATUS.has(t.status)) return
        t.status = 'delivery_unknown'
        t.updatedAt = Date.now()
        t.error = { code: 'delivery-unknown', message: 'No worker acknowledgement. Check this task ID before submitting again.' }
        this.resolveWaiters(t)
        this.send(t.nodeId, HUB_TO_NODE.TASK_QUERY, { taskId: t.taskId })
      }, this.limits.ackTimeoutMs)
      t.dispatchTimer.unref?.()
    }
    return sent
  }

  /**
   * 下发一条任务（spec 必须是 validateTaskStart 归一化后的形状）。
   */
  createTask({ nodeId, spec }) {
    this.checkTaskAdmission?.({ nodeId, spec })
    const rec = this.nodes.get(nodeId)
    if (!rec) throw new RemoteAgentError(`unknown node: ${nodeId}`, ERROR_CODE.TASK_UNKNOWN)
    if (!rec.online) throw new RemoteAgentError(`node offline: ${nodeId}`, ERROR_CODE.INTERNAL)

    // ═══════════════════════════════════════════════════════════════════════
    // 上限必须按**在跑的任务**算，不能按历史累计
    // ═══════════════════════════════════════════════════════════════════════
    //
    // 原实现：`if (rec.tasks.size >= maxTasksPerNode)` —— 而 `rec.tasks` 里
    // **包含已完成的任务**：它们只在副机的 `task/sync` 不再上报时才被移除
    // （见 applySync 的清理分支），而副机的 TaskStore 默认保留 7 天。
    //
    // 后果（实测踩到）：连续派几十条测试任务后，hub 侧累计到 64 条，
    // **之后任何新任务都被拒**，报 `already holds 64 tasks` —— 连"派一条
    // 清理命令"都做不到，节点彻底不可用。这不是"限制并发"的本意。
    //
    // 正确语义：上限约束**同时进行的任务数**（防一个节点被压垮），
    // 终态任务不该占额度。这里按状态过滤。
    const activeCount = [...rec.tasks.values()].filter(
      (t) => t && !TERMINAL_STATUS.has(t.status),
    ).length
    if (activeCount >= this.limits.maxTasksPerNode) {
      throw new RemoteAgentError(
        `node ${nodeId} already has ${activeCount} active tasks (maxTasksPerNode=${this.limits.maxTasksPerNode})`,
        ERROR_CODE.INTERNAL,
      )
    }
    if (this.tasks.has(spec.taskId)) {
      throw new RemoteAgentError(`taskId already used: ${spec.taskId}`, ERROR_CODE.TASK_DUPLICATE)
    }

    const t = {
      taskId: spec.taskId,
      nodeId,
      spec,
      status: TASK_STATUS.QUEUED,
      accepted: false,
      adopted: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: null,
      endedAt: null,
      durationMs: null,
      mode: spec.mode,
      goal: spec.goal,
      approval: spec.approval === 'manual' ? 'manual' : 'auto',
      workspace: spec.workspace ?? null,
      sessionId: null,
      exit: null,
      changed: [],
      error: null,
      summary: null,
      manifestCounts: null,
      manifest: null,
      handoff: null,
      progressTail: [],
      logTail: [],
      waiters: new Set(),
    }
    rec.tasks.set(spec.taskId, t)
    this.tasks.set(spec.taskId, t)

    // 两阶段审批（提案 #2）：manual 任务**挂起在 hub**，不派帧 —— 副机根本
    // 不知道它的存在，直到面板批准。超时自动拒绝（fail-closed：等不到人
    // 就是不跑，绝不默认放行）；approvalTimeoutMs=0 表示无限等待。
    if (spec.approval === 'manual') {
      t.status = TASK_STATUS.PENDING_APPROVAL
      this.log('info', 'task pending approval', { taskId: spec.taskId, nodeId })
      this.auditRecord('approval.pending', {
        taskId: spec.taskId,
        nodeId,
        mode: spec.mode,
        goal: typeof spec.goal === 'string' ? spec.goal : '',
        timeoutMs: this.limits.approvalTimeoutMs,
      })
      if (this.limits.approvalTimeoutMs > 0) {
        const timer = setTimeout(() => {
          this.pendingApprovals.delete(spec.taskId)
          this.rejectTask(spec.taskId, { by: 'timeout', reason: 'approval-timeout' })
        }, this.limits.approvalTimeoutMs)
        if (timer.unref) timer.unref()
        this.pendingApprovals.set(spec.taskId, timer)
      }
      return t
    }

    const sent = this.sendTaskStart(t)
    if (!sent) {
      rec.tasks.delete(spec.taskId)
      this.tasks.delete(spec.taskId)
      throw new RemoteAgentError(`node unreachable: ${nodeId}`, ERROR_CODE.INTERNAL)
    }
    this.log('info', 'task dispatched', { taskId: spec.taskId, nodeId, mode: spec.mode })
    // 审计（提案 #19）：任务派发是"hub 替谁在哪台机器上跑了什么"的证据链起点。
    // 字段刻意保持扁平且过 sanitizeExtra（打码 + 400 字符截断）—— goal 可能
    // 含整段任务书，绝不能整段落盘。
    this.auditRecord('task.dispatch', {
      taskId: spec.taskId,
      nodeId,
      mode: spec.mode,
      workspace: typeof spec.workspace === 'string' ? spec.workspace : '',
      goal: typeof spec.goal === 'string' ? spec.goal : '',
      outputsCount: Array.isArray(spec.outputs) ? spec.outputs.length : 0,
      timeoutMs: spec.constraints?.timeoutMs,
    })
    return t
  }

  /** 取消任务。找不到 / 节点不在线都返回 false，不抛。 */
  cancelTask(taskId) {
    const t = this.tasks.get(taskId)
    if (!t || TERMINAL_STATUS.has(t.status)) return false
    // 审批挂起中的任务还没到副机：发 TASK_CANCEL 只会换来 unknown taskId。
    // 直接本地拒绝（终态 rejected），副作用一致、语义更真。
    if (t.status === TASK_STATUS.PENDING_APPROVAL) {
      this.rejectTask(taskId, { by: 'hub-cancel', reason: 'cancelled while pending approval' })
      return true
    }
    const cancelId = newId('m')
    t.cancelId = cancelId
    const ok = this.send(t.nodeId, HUB_TO_NODE.TASK_CANCEL, { taskId, reason: 'hub-request' }, { id: cancelId })
    if (!ok) t.cancelId = undefined
    if (ok) this.log('info', 'task cancel requested', { taskId, nodeId: t.nodeId })
    this.auditRecord('task.cancel', { taskId, nodeId: t.nodeId, delivered: ok === true })
    return ok
  }

  // ─────────────────────────── 两阶段审批（提案 #2） ───────────────────────────

  /**
   * 批准一个挂起任务：此刻才把 TASK_START 派给副机。
   *
   * 返回 false 表示"没有这条任务 / 不在挂起态"（调用方映射 404/409）；
   * 副机不可达时抛 node unreachable（与 createTask 同款，调用方映射 502）——
   * 批准动作要给出**明确的失败**，而不是把任务留在挂起态假装成功。
   *
   * @param {string} taskId
   * @param {object} [o]
   * @param {string} [o.by] 审批人标识（面板固定 'ui'；审计留痕用）
   * @returns {boolean}
   */
  approveTask(taskId, { by = 'ui' } = {}) {
    const t = this.tasks.get(taskId)
    if (!t || t.status !== TASK_STATUS.PENDING_APPROVAL) return false
    const timer = this.pendingApprovals.get(taskId)
    if (timer) {
      clearTimeout(timer)
      this.pendingApprovals.delete(taskId)
    }
    const rec = this.nodes.get(t.nodeId)
    t.status = TASK_STATUS.QUEUED
    t.updatedAt = Date.now()
    const sent = rec?.online ? this.sendTaskStart(t) : false
    if (!sent) {
      // 批准时节点已掉线：任务转 **failed 终态**，绝不静默退回挂起
      // （退回挂起会让"批了但没跑"变成无头案）。
      //
      // ⚠ 2026-10-17 修：原实现是 `this.tasks.delete(taskId)` —— 那让任务从
      // hub 视图**彻底消失**（不是失败、不是挂起，是不存在），与这段注释
      // 自称的"转 failed 终态"直接矛盾。后果：
      //   · `remote_status` / 面板都查不到该任务，用户以为批准成功
      //   · subagent provider 的 `awaitTerminal` 等不到终态，只能靠超时兜底
      //     （最长可挂 1 小时+）
      //   · 与 ui-routes 的 502 分支文案（"任务已转 failed"）不符
      //
      // 改成**保留记录并置终态**：状态可见、可查、可重试。
      t.status = TASK_STATUS.FAILED
      t.endedAt = Date.now()
      t.error = {
        code: 'node-unreachable',
        message: `approval could not be delivered: node ${t.nodeId} is unreachable`,
      }
      rec?.tasks.delete(taskId)
      this.auditRecord('approval.granted', { taskId, nodeId: t.nodeId, by, delivered: false })
      // 唤醒 awaitTerminal 等待者（不唤醒会让它们挂到超时）
      this.resolveWaiters(t)
      throw new RemoteAgentError(`node unreachable: ${t.nodeId}`, ERROR_CODE.INTERNAL)
    }
    this.log('info', 'task approved and dispatched', { taskId, nodeId: t.nodeId, by })
    this.auditRecord('approval.granted', { taskId, nodeId: t.nodeId, by, delivered: true })
    this.auditRecord('task.dispatch', {
      taskId,
      nodeId: t.nodeId,
      mode: t.spec?.mode,
      workspace: typeof t.spec?.workspace === 'string' ? t.spec.workspace : '',
      goal: typeof t.spec?.goal === 'string' ? t.spec.goal : '',
      outputsCount: Array.isArray(t.spec?.outputs) ? t.spec.outputs.length : 0,
      timeoutMs: t.spec?.constraints?.timeoutMs,
    })
    return true
  }

  /**
   * 拒绝一个挂起任务（面板拒绝 / 审批超时 / 挂起期间取消共用此路径）。
   * 幂等：任务不存在或已不在挂起态返回 false。
   */
  rejectTask(taskId, { by = 'ui', reason = '' } = {}) {
    const t = this.tasks.get(taskId)
    if (!t || t.status !== TASK_STATUS.PENDING_APPROVAL) return false
    const timer = this.pendingApprovals.get(taskId)
    if (timer) {
      clearTimeout(timer)
      this.pendingApprovals.delete(taskId)
    }
    t.status = TASK_STATUS.REJECTED
    t.endedAt = Date.now()
    t.updatedAt = t.endedAt
    t.error = { code: reason === 'approval-timeout' ? 'approval-timeout' : 'approval-rejected', message: `审批未通过（${by}）${reason ? `：${reason}` : ''}` }
    this.log('info', 'task approval rejected', { taskId, nodeId: t.nodeId, by, reason })
    this.auditRecord('approval.rejected', { taskId, nodeId: t.nodeId, by, reason })
    this.resolveWaiters(t)
    try {
      this.onTaskTerminal?.({ taskId, status: t.status, reason: by === 'hub-cancel' ? by : t.error.code })
    } catch { /* Terminal observer failure must not undo the recorded rejection. */ }
    return true
  }

  /**
   * 清理 hub 侧的**终态**任务视图。
   *
   * ═══════════════════════════════════════════════════════════════════════════
   * 为什么需要它（实测踩到的死锁）
   * ═══════════════════════════════════════════════════════════════════════════
   *
   * hub 侧的任务视图只在**副机的 `task/sync` 不再上报某任务**时才清理
   * （见 `applySync`）。而副机的 TaskStore 默认保留 7 天 —— 于是：
   *
   *   连续派 N 条任务 → hub 视图累积 N 条 → 撞上 `maxTasksPerNode`
   *   → **之后任何新任务都被拒**，连"派一条清理命令"都做不到
   *
   * 这是**自锁**：唯一的解法是人工去副机删文件。实测连续几十条测试任务后
   * 节点就不可用了。
   *
   * ── 这个方法的语义 ────────────────────────────────────────────────────────
   * **只清 hub 侧的视图，不碰副机的任务状态** —— 副机是任务状态的权威
   * （见 lib/node/task-store.js），hub 只是投影。所以：
   *
   *   - 清掉后，如果副机还在 sync 里上报这些任务，它们会**自动重建**
   *     （`applySync` → `ensureTask`）。这没问题 —— 说明副机还认为它们该在。
   *   - 清掉后，`remote_status` 查不到已清的任务。这是**用户主动要求**的结果。
   *
   * 也就是说：本方法是"重置 hub 视图"的逃生舱，幂等、可重复调用。
   *
   * @param {object} [o]
   * @param {string} [o.nodeId] 只清这个节点；省略则清全部
   * @param {boolean} [o.includeActive=false] 是否连**在跑的任务**也清
   *   （默认只清终态。清在跑的会让 `remote_status` 查不到，但任务仍在副机继续跑）
   * @returns {{removed: number, kept: number}}
   */
  purgeTasks({ nodeId, includeActive = false } = {}) {
    let removed = 0
    let kept = 0
    for (const [taskId, t] of [...this.tasks]) {
      if (typeof nodeId === 'string' && nodeId !== '' && t.nodeId !== nodeId) continue
      const terminal = TERMINAL_STATUS.has(t.status)
      if (!terminal && !includeActive) {
        kept += 1
        continue
      }
      this.tasks.delete(taskId)
      this.clearTaskDispatchTimer(t)
      const rec = this.nodes.get(t.nodeId)
      if (rec) rec.tasks.delete(taskId)
      removed += 1
    }
    if (removed > 0) this.log('info', 'task views purged', { removed, kept, nodeId: nodeId ?? '(all)' })
    return { removed, kept }
  }

  // ─────────────────────────── 发送 ───────────────────────────

  /** Nodes that can take direct links: every node this hub knows with a listening address, online or not (a node keeps
   *  its book while the hub is away, so it can reach one that comes back meanwhile), except one whose keys were revoked. */
  peerNodes() {
    return [...this.nodes.values()].filter(rec => rec.hello?.peerUrl && rec.peerRevoked !== true)
  }

  /** Directory contains addresses only; credentials travel separately inside hub E2E. */
  publishPeerDirectory() {
    const peers = this.peerNodes().map(rec => ({ nodeId: rec.nodeId, url: rec.hello.peerUrl }))
    if (!peers.length && !this.peerRouter && !this.peerDirectoryKey) return
    const key = JSON.stringify(peers)
    if (key === this.peerDirectoryKey) return
    this.peerDirectoryKey = key
    for (const rec of this.nodes.values()) {
      if (!rec.online || !rec.hello?.peerUrl) continue
      this.sendPeerCredentials(rec)
    }
    if (!this.peerDirectHub) return
    if (!this.peerRouter) {
      this.peerRouter = createPeerRouter({ nodeId: '@hub', log: this.log,
        fallback: (nodeId, type, data, opts) => this.sendViaHub(nodeId, type, data, opts),
        onFrame: (frame, nodeId) => { if (this.nodes.get(nodeId)?.online) this.handleFrameFor(nodeId, frame, { peer: true }) },
      })
    }
    const online = peers.filter(peer => this.nodes.get(peer.nodeId)?.online)
    this.peerRouter.directory(online)
    this.peerRouter.credentials(online.map(peer => ({ nodeId: peer.nodeId, secret: this.nodes.get(peer.nodeId).peerSecret })))
  }

  /** The other nodes' addresses and, inside the E2E link only, the key of each pair this node forms with them. */
  sendPeerCredentials(rec) {
    if (!rec.e2e || !rec.online || !rec.hello?.peerUrl) return
    const others = this.peerNodes().filter(peer => peer.nodeId !== rec.nodeId)
    this.sendViaHub(rec.nodeId, PEER.DIRECTORY, { peers: others.map(peer => ({ nodeId: peer.nodeId, url: peer.hello.peerUrl })) })
    this.sendViaHub(rec.nodeId, PEER.WELCOME, { credentials: others.map(peer => ({ nodeId: peer.nodeId, pairKey: this.pairKeys.keyOf(rec.nodeId, peer.nodeId) })) })
  }

  /**
   * Take `nodeId` out of every direct link: its pair keys are destroyed and the other nodes drop it from their books
   * (now, or when they next hear from the hub). It gets new keys if it connects again.
   */
  revokePeer(nodeId) {
    const rec = this.nodes.get(nodeId)
    this.pairKeys.forget(nodeId)
    if (rec) rec.peerRevoked = true
    this.peerDirectoryKey = undefined
    this.publishPeerDirectory()
    this.auditRecord?.('node.peer-revoked', { nodeId })
  }

  /**
   * E2E 明文帧类型（提案 #1）：这些帧在会话存在时也**不加密**。
   *
   *   - welcome / hub-identity：握手帧，会话建立之前发；hub 重启后重发时
   *     rec.e2e 可能还是旧会话（副机侧已重置）—— 封了密副机就解不开，
     *     永远上不了线。这两帧的内容是公钥与指纹，本就可公开。
   *   - hub/e2e：确认帧本身就是密钥交换的一部分，必须明文。
   *   - error(e2e-reset)：会话丢失时的重协商信号，双方此时无共享密钥。
   *   - ping/pong：应用层心跳，无秘密；明文还能在会话半建立期保活。
   */
  static E2E_CLEAR_TYPES = new Set([
    HUB_TO_NODE.WELCOME,
    HUB_TO_NODE.IDENTITY,
    HUB_TO_NODE.E2E_ACK,
    HUB_TO_NODE.PING,
    NODE_TO_HUB.PONG,
  ])

  /**
   * 该节点是否有已建立的 E2E 会话（只读）。节点记录不存在 → false。
   * 带密钥的下行（如 config-push）发送前用它做护栏：没有会话 send() 会发明文。
   */
  hasE2E(nodeId) {
    return Boolean(this.nodes.get(nodeId)?.e2e)
  }

  /**
   * 发一个文本帧给节点。
   * `to` 始终带上：直连时无害，经中继时是路由依据。
   * 节点有 E2E 会话（提案 #1）时 d 字段自动封密（上述明文白名单除外）。
   */
  send(nodeId, type, data, opts = {}) {
    // An image or a file is the user's own data: it never leaves unencrypted (the receiving side refuses plaintext too),
    // so a node whose E2E session is not up yet gets no chunk rather than a readable one. The sender fails the message.
    if (type === HUB_TO_NODE.BOT_ATTACH && !this.e2eReady(nodeId)) {
      this.log('warn', 'bot/attach not sent: no e2e session with the node', { nodeId })
      return false
    }
    // A bot/turn carries session content and must be encrypted. If E2E is not ready yet, refuse
    // immediately (return false) so the caller gets bridge-down rather than waiting out the full
    // turn timeout for a frame the node will silently drop.
    if (type === HUB_TO_NODE.BOT_TURN && !this.e2eReady(nodeId)) {
      this.log('warn', 'bot/turn not sent: no e2e session with the node', { nodeId })
      return false
    }
    // A turn with attachments travels on the hub link (its chunks do). The turns right behind it must not overtake it by
    // taking the peer-direct link: for a while after one, every turn to that node uses the hub link too.
    const hubOnly = (this.hubOnlyUntil ??= new Map())
    if (carriesAttachments(type, data)) hubOnly.set(nodeId, Date.now() + HUB_ONLY_AFTER_ATTACH_MS)
    const keepOnHub = carriesAttachments(type, data) || (hubOnly.get(nodeId) ?? 0) > Date.now()
    if (this.peerRouter && !keepOnHub && isPeerBotType(type) && this.nodes.get(nodeId)?.online) {
      return this.peerRouter.send(nodeId, type, data, opts)
    }
    return this.sendViaHub(nodeId, type, data, opts)
  }

  /**
   * How many bytes are queued in the write buffer for a node's current transport connection.
   * Returns 0 when the node has no direct connection (relay path has no per-node buffer depth).
   * Used by ds-bot's sendChunks for backpressure on bot/attach.
   */
  bufferedBytesOf(nodeId) {
    const conn = this.nodes.get(nodeId)?.conn
    return (conn && !conn.closed) ? (conn.bufferedBytes ?? 0) : 0
  }

  /**
   * Wait until the write buffer for a node's direct connection drops below `threshold` bytes,
   * or until `timeoutMs` elapses. Returns true when drained, false on timeout or no connection.
   * Used by ds-bot's sendChunks for backpressure on bot/attach.
   */
  drainNode(nodeId, threshold = 1 * 1024 * 1024, timeoutMs = 30_000) {
    const conn = this.nodes.get(nodeId)?.conn
    if (!conn || conn.closed) return Promise.resolve(true)
    return typeof conn.drain === 'function' ? conn.drain(threshold, timeoutMs) : Promise.resolve(true)
  }

  /** The node's E2E session belongs to its current connection (a reconnect makes the old one stale until re-offered). */
  e2eReady(nodeId) {
    const rec = this.nodes.get(nodeId)
    return Boolean(rec?.e2e) && !(rec.e2eStale === true && rec.e2eReset === true)
  }

  sendViaHub(nodeId, type, data, opts = {}) {
    if (typeof nodeId !== 'string' || nodeId === '') return false
    const rec = this.nodes.get(nodeId)
    const env = envelope(type, data, opts)
    const e2eReset = type === HUB_TO_NODE.ERROR && data?.code === ERROR_CODE.E2E_RESET
    // After a reconnect the old session's key is gone on the node: a frame sealed with it would be dropped there
    // without a word. Until the new session is up, a frame that must be sealed is not sent (the caller sees false).
    if (rec?.e2e && rec.e2eStale === true && rec.e2eReset === true && !NodeRegistryCore.E2E_CLEAR_TYPES.has(type) && !e2eReset) {
      this.log('warn', 'frame not sent: e2e session is being renegotiated after a reconnect', { nodeId, type })
      return false
    }
    // Which exchange a bot/turn envelope carries: a node that drops it (e2e not ready) names only the envelope.
    if (type === HUB_TO_NODE.BOT_TURN && typeof data?.exchangeId === 'string') {
      const sent = (this.turnEnvelopes ??= new Map())
      sent.set(env.id, data.exchangeId)
      if (sent.size > 512) sent.delete(sent.keys().next().value)
    }
    if (rec?.e2e && !NodeRegistryCore.E2E_CLEAR_TYPES.has(type) && !e2eReset) {
      try {
        env.d = rec.e2e.sealFrame(type, env.id, env.d)
      } catch (err) {
        // 封密失败（会话已销毁等）：丢帧比发明文更安全 —— 明文会进中继日志。
        this.log('warn', 'e2e seal failed, frame dropped', { nodeId, type, error: errText(err) })
        return false
      }
    }
    const text = encodeFrame({ ...env, to: nodeId })
    const conn = rec?.conn
    if (conn && !conn.closed) {
      try {
        return conn.send(text) !== false
      } catch (err) {
        this.log('warn', 'send failed on direct conn', { nodeId, error: errText(err) })
      }
    }
    if (this.relay?.ready) return this.relay.send(nodeId, text)
    return false
  }

  /**
   * 远程文件请求（提案 #25）：发 fs/req 并等 fs/res，超时 fail-fast。
   *
   * 为什么不用既有工具的"发完就走"模式：ls/read/grep/tree 是**查询语义**，
   * 调用方（AI 工具）必须拿到结果才有意义 —— 所以这里把"发帧 + 等 replyTo"
   * 包成一个 promise。超时拒收而不是无限等：节点掉线 / 帧丢失时调用方拿到
   * fs-timeout 而不是永久挂起。
   *
   * @returns {Promise<object>} node 回的 result（或 reject {code, message}）
   */
  fsRequest(nodeId, op, params = {}, { timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      const rec = this.nodes.get(nodeId)
      if (!rec?.online) {
        reject(Object.assign(new Error(`node not online: ${nodeId}`), { code: ERROR_CODE.TASK_UNKNOWN }))
        return
      }
      if (op === 'botWorkArtifactRead' && !this.e2eReady(nodeId)) {
        reject(Object.assign(new Error('Work artifact reads require an e2e session'), { code: ERROR_CODE.E2E_REQUIRED }))
        return
      }
      const data = { ...params, op }
      const env = envelope(HUB_TO_NODE.FS_REQ, data)
      const reqId = env.id
      const timer = setTimeout(() => {
        this.fsPending.delete(reqId)
        this.log('warn', 'fs request timeout', { nodeId, op, reqId, timeoutMs })
        reject(Object.assign(new Error(`fs ${op} timed out after ${timeoutMs}ms`), { code: ERROR_CODE.FS_TIMEOUT, transport: true }))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.fsPending.set(reqId, { resolve, reject, timer, op, nodeId })
      let sent
      try {
        sent = this.send(nodeId, HUB_TO_NODE.FS_REQ, data, { id: reqId })
      } catch (error) {
        clearTimeout(timer)
        this.fsPending.delete(reqId)
        reject(error)
        return
      }
      if (!sent) {
        clearTimeout(timer)
        this.fsPending.delete(reqId)
        reject(Object.assign(new Error(`failed to send fs request to ${nodeId}`), { code: ERROR_CODE.TASK_UNKNOWN }))
      }
    })
  }

  /** fs/res 到达：按 replyTo 找等待者并唤醒（registry-ingest 的 FS_RES case 转发到这里）。 */
  handleFsRes(nodeId, d, { authenticated = false } = {}) {
    const reqId = typeof d.replyTo === 'string' ? d.replyTo : ''
    const waiter = reqId !== '' ? this.fsPending.get(reqId) : undefined
    if (!waiter) {
      // 迟到的响应（超时后才回来）：丢弃即可，等待者已经拿到 fs-timeout
      this.log('info', 'late fs response dropped', { nodeId, reqId })
      return
    }
    const isWorkArtifact = waiter.op === 'botWorkArtifactRead'
    if (waiter.nodeId !== nodeId || (isWorkArtifact && authenticated !== true)) {
      this.log('warn', 'untrusted fs response dropped', { nodeId, reqId })
      return
    }
    clearTimeout(waiter.timer)
    this.fsPending.delete(reqId)
    if (d.ok === true) {
      waiter.resolve(isWorkArtifact ? d.result : (d.result ?? {}))
    } else {
      waiter.reject(Object.assign(
        new Error(typeof d.message === 'string' ? d.message : 'fs request failed'),
        {
          code: typeof d.code === 'string' ? d.code : ERROR_CODE.INTERNAL,
          // A worker refusal is not a broken link, even if its code matches a local timeout.
          ...(isWorkArtifact ? { transport: false } : {}),
          ...(Number.isSafeInteger(d.expectedOffset) ? { expectedOffset: d.expectedOffset } : {}),
          ...(Number.isSafeInteger(d.actualOffset) ? { actualOffset: d.actualOffset } : {}),
        },
      ))
    }
  }

  /** 节点断连：清掉它名下还没等到 fs/res 的等待者（fail-fast，不挂调用方）。 */
  fsCancelForNode(nodeId) {
    for (const [reqId, w] of this.fsPending) {
      if (w.nodeId !== nodeId) continue
      clearTimeout(w.timer)
      w.reject(Object.assign(new Error('node disconnected during fs request'), { code: ERROR_CODE.FS_TIMEOUT, transport: true }))
      this.fsPending.delete(reqId)
    }
  }

  /**
   * 工作区共享请求（2026-10-17）。
   *
   * 与 `fsRequest` 同款 RPC 模式（发帧 + 等 replyTo），但走独立的 SHARE 帧与
   * 独立的 pending 表 —— 两者语义不同（fs 是"读文件"，share 是"探测共享状态
   * 并生成命令"），混用一张表会让超时归因变模糊。
   *
   * @param {string} nodeId
   * @param {'probe'|'plan'|'unshare-plan'} op
   * @param {object} [params]
   * @returns {Promise<object>}
   */
  shareRequest(nodeId, op, params = {}, { timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      const rec = this.nodes.get(nodeId)
      if (!rec?.online) {
        reject(Object.assign(new Error(`node not online: ${nodeId}`), { code: ERROR_CODE.TASK_UNKNOWN }))
        return
      }
      const env = envelope(HUB_TO_NODE.SHARE_REQ, { op, ...params })
      const reqId = env.id
      const timer = setTimeout(() => {
        this.sharePending.delete(reqId)
        this.log('warn', 'share request timeout', { nodeId, op, reqId, timeoutMs })
        reject(Object.assign(new Error(`share ${op} timed out after ${timeoutMs}ms`), { code: ERROR_CODE.FS_TIMEOUT }))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.sharePending.set(reqId, { resolve, reject, timer, op, nodeId })
      const sent = this.send(nodeId, HUB_TO_NODE.SHARE_REQ, { op, ...params }, { id: reqId })
      if (!sent) {
        clearTimeout(timer)
        this.sharePending.delete(reqId)
        reject(Object.assign(new Error(`failed to send share request to ${nodeId}`), { code: ERROR_CODE.TASK_UNKNOWN }))
      }
    })
  }

  /** share/res 到达：按 replyTo 唤醒等待者。 */
  handleShareRes(nodeId, d) {
    const reqId = typeof d.replyTo === 'string' ? d.replyTo : ''
    const waiter = reqId !== '' ? this.sharePending.get(reqId) : undefined
    if (!waiter) {
      this.log('info', 'late share response dropped', { nodeId, reqId })
      return
    }
    clearTimeout(waiter.timer)
    this.sharePending.delete(reqId)
    if (d.ok === true) {
      waiter.resolve(d.result ?? {})
    } else {
      waiter.reject(Object.assign(
        new Error(typeof d.message === 'string' ? d.message : 'share request failed'),
        { code: typeof d.code === 'string' ? d.code : ERROR_CODE.INTERNAL },
      ))
    }
  }

  /**
   * 在节点上创建 Bot：发 bot/create，等同 requestId 的 bot/create-result。
   * 永不 reject：返回 { ok, remoteBotId?, name?, role?, error? }；error 是稳定 code。
   */
  createBot(nodeId, spec = {}) {
    return this.requestBotRpc('create', nodeId, HUB_TO_NODE.BOT_CREATE, { ...spec })
  }

  /** 在节点上更新 Bot：发 bot/update（remoteBotId 必填），等 bot/update-result。 */
  updateBot(nodeId, spec = {}) {
    return this.requestBotRpc('update', nodeId, HUB_TO_NODE.BOT_UPDATE, { ...spec })
  }

  /** 停止某个 Bot 当前的回合：发 bot/stop，等 bot/stop-result。stopped=false 表示它本来就没在跑。 */
  stopBot(nodeId, remoteBotId) {
    return this.requestBotRpc('stop', nodeId, HUB_TO_NODE.BOT_STOP, { remoteBotId })
  }

  /** 读取某个 Bot 在其所属节点上的会话历史：发 bot/history，等同 requestId 的 bot/history-result。 */
  botHistory(nodeId, remoteBotId, { cursor } = {}) {
    const data = { remoteBotId }
    if (cursor !== undefined && cursor !== null && cursor !== '') data.cursor = cursor
    return this.requestBotRpc('history', nodeId, HUB_TO_NODE.BOT_HISTORY, data)
  }

  /**
   * 发起一个回合作业：发 bot/turn 后立即返回 exchangeId，不等结果。
   * 结果由 botTurnResult 写入作业环，调用方用 botTurnStatus 轮询。
   */
  startBotTurn(nodeId, remoteBotId, text, { exchangeId = `bx-${randomBytes(12).toString('hex')}` } = {}) {
    if (typeof nodeId !== 'string' || nodeId === '') return { ok: false, error: 'node-offline' }
    this.evictBotTurns()
    // 环满且全是在途回合时拒绝新回合，而不是把还在跑的回合挤掉。
    // 链路断开中的 running 回合（linkLost）不占准入名额：节点一掉线，它名下 32 个回合不能让
    // 所有节点都收到 bot-turn-busy。它们仍留在环里，等晚到的真结果。
    let running = 0
    for (const e of this.botTurns.values()) if (e.state === 'running' && e.linkLost !== true) running++
    if (running >= this.botTurnMax) return { ok: false, error: 'bot-turn-busy' }
    if (this.botTurns.has(exchangeId)) return { ok: false, error: 'bot-turn-exchange-in-use' }
    let sent
    try { sent = this.send(nodeId, HUB_TO_NODE.BOT_TURN, { nodeId, remoteBotId, exchangeId, text }) === true } catch { sent = false }
    if (!sent) return { ok: false, error: 'node-offline' }
    this.botTurns.set(exchangeId, { nodeId, state: 'running', text: '', error: '', at: Date.now() })
    this.evictBotTurns()
    return { ok: true, exchangeId }
  }

  /**
   * 先清过期，再按插入顺序（最旧优先）把环压回上限。
   * running 条目不走 10 分钟 TTL：只有硬超时才会结算它（失败 + 审计）。
   */
  evictBotTurns() {
    const now = Date.now()
    for (const [id, e] of this.botTurns) {
      if (e.state === 'running') {
        if (now - e.at > this.botTurnHardTimeoutMs) {
          e.state = 'failed'
          e.text = ''
          e.error = 'bot-turn-hard-timeout'
          this.auditRecord('botturn.expired', { exchangeId: id, nodeId: e.nodeId, ageMs: now - e.at, linkLost: e.linkLost === true })
          this.log('warn', 'bot turn hit the hard timeout', { exchangeId: id, nodeId: e.nodeId, ageMs: now - e.at })
          e.at = now
        }
        continue
      }
      if (now - e.at > this.botTurnTtlMs) this.botTurns.delete(id)
    }
    // 先只挤掉最旧的非 running 条目；running 的不因为环满而被挤掉。
    for (const [id, e] of this.botTurns) {
      if (this.botTurns.size <= this.botTurnMax) break
      if (e.state !== 'running') this.botTurns.delete(id)
    }
    // 绝对上限（防无界增长）：断线中的 running 回合不占准入名额（见 startBotTurn），所以环可以
    // 超过 botTurnMax；超过 4 倍才不分状态删最旧，并为被删的 running 条目写审计。
    const hardMax = this.botTurnMax * 4
    while (this.botTurns.size > hardMax) {
      const [id, e] = this.botTurns.entries().next().value
      this.botTurns.delete(id)
      if (e.state === 'running') this.auditRecord('botturn.expired', { exchangeId: id, nodeId: e.nodeId, ageMs: now - e.at, linkLost: e.linkLost === true, reason: 'ring-overflow' })
    }
  }

  /** 回合结果入环：未知 exchangeId 或冒名节点一律丢弃（不是错误）。 */
  settleBotTurn(r) {
    const e = this.botTurns.get(r?.exchangeId)
    if (!e) { this.log('debug', 'bot-turn-result-unknown', { exchangeId: r?.exchangeId }); return }
    if (e.state !== 'running' || (r.nodeId !== undefined && r.nodeId !== e.nodeId)) return
    e.state = r.ok === false ? 'failed' : 'done'
    e.text = typeof r.text === 'string' ? r.text : ''
    e.error = r.ok === false ? String(r.error || 'bot-turn-failed') : ''
    delete e.linkLost
    e.at = Date.now()
  }

  /** @returns {{state:'running'|'done'|'failed'|'unknown', text?:string, error?:string, linkLost?:true}} */
  botTurnStatus(exchangeId) {
    this.evictBotTurns()
    const e = this.botTurns.get(exchangeId)
    if (!e) return { state: 'unknown' }
    if (e.state === 'running') return e.linkLost === true ? { state: 'running', linkLost: true } : { state: 'running' }
    return e.state === 'done' ? { state: 'done', text: e.text } : { state: 'failed', error: e.error, text: e.text }
  }

  /** create/update/history 共用：生成 requestId、占表、发帧、等回执或超时。 */
  requestBotRpc(kind, nodeId, type, data) {
    const fail = (error) => Promise.resolve({ ok: false, error })
    if (typeof nodeId !== 'string' || nodeId === '') return fail('node-offline')
    if (this.botRpcPending.size >= this.botRpcMax) return fail(`bot-${kind}-busy`)
    const requestId = `br-${randomBytes(12).toString('hex')}`
    return new Promise((resolve) => {
      const entry = { nodeId, kind, resolve, timer: undefined }
      entry.timer = setTimeout(() => {
        if (this.botRpcPending.delete(requestId)) resolve({ ok: false, error: `bot-${kind}-timeout` })
      }, kind === 'history' ? this.botHistoryTimeoutMs : this.botRpcTimeoutMs)
      entry.timer.unref?.()
      this.botRpcPending.set(requestId, entry)
      let sent
      try { sent = this.send(nodeId, type, { ...data, nodeId, requestId }) === true } catch { sent = false }
      if (!sent) this.finishBotRpc(requestId, { ok: false, error: 'node-offline' })
    })
  }

  /** 唯一的出口：清定时器、删表项、再 resolve（成功/失败/超时/断连都走这里）。 */
  finishBotRpc(requestId, result) {
    const entry = this.botRpcPending.get(requestId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.botRpcPending.delete(requestId)
    entry.resolve(result)
    return true
  }

  /** 回执匹配：requestId 必须在表里，且种类一致（create 的回执不能结算 update）。 */
  settleBotRpc(kind, r) {
    const entry = this.botRpcPending.get(r?.requestId)
    // 回执必须来自被请求的那台节点（ingest 附带认证连接的 nodeId）；冒名回执不结算。
    if (!entry || entry.kind !== kind || (r.nodeId !== undefined && r.nodeId !== entry.nodeId)) return
    if (r.ok === true) {
      this.finishBotRpc(r.requestId, kind === 'create'
        ? { ok: true, remoteBotId: r.remoteBotId, name: r.name, role: r.role }
        : kind === 'history'
          ? { ok: true, sessionId: r.sessionId, items: r.items, cursor: r.cursor }
          : kind === 'stop'
            ? { ok: true, stopped: r.stopped === true }
            : { ok: true })
    } else {
      this.finishBotRpc(r.requestId, { ok: false, error: r.error || `bot-${kind}-failed` })
    }
  }

  /** 节点断连：它名下在途的 bot 请求立即以 node-offline 结束。 */
  botRpcCancelForNode(nodeId) {
    for (const [requestId, e] of [...this.botRpcPending]) {
      if (e.nodeId === nodeId) this.finishBotRpc(requestId, { ok: false, error: 'node-offline' })
    }
  }

  /** Push the Hub-owned model for one Bot on a node and wait for the applied receipt. */
  syncBotModel(nodeId, { botId, modelRef, effort } = {}) {
    const fail = error => Promise.resolve({ ok: false, error })
    const checked = validateModelSync({ nodeId, requestId: 'pending', scope: 'bot', botId, modelRef, effort })
    if (!checked.ok) return fail(checked.error)
    if (this.modelSyncPending.size >= this.modelSyncMax) return fail('model-sync-busy')

    const requestId = `ms-${randomBytes(12).toString('hex')}`
    const sync = { ...checked.sync, requestId }
    return new Promise(resolve => {
      const entry = { nodeId, botId: sync.botId, resolve, timer: undefined }
      entry.timer = setTimeout(() => {
        this.finishModelSync(requestId, { ok: false, error: 'model-sync-timeout' })
      }, this.modelSyncTimeoutMs)
      entry.timer.unref?.()
      this.modelSyncPending.set(requestId, entry)
      let sent
      try { sent = this.send(nodeId, HUB_TO_NODE.MODEL_SYNC, sync) === true } catch { sent = false }
      if (!sent) this.finishModelSync(requestId, { ok: false, error: 'node-offline' })
    })
  }

  finishModelSync(requestId, result) {
    const entry = this.modelSyncPending.get(requestId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.modelSyncPending.delete(requestId)
    entry.resolve(result)
    return true
  }

  settleModelSync(result) {
    const entry = this.modelSyncPending.get(result?.requestId)
    if (!entry || (result.nodeId !== undefined && result.nodeId !== entry.nodeId)) return
    if (result.ok !== true) {
      this.finishModelSync(result.requestId, { ok: false, error: result.error || 'model-sync-failed' })
      return
    }
    const applied = Array.isArray(result.applied) ? result.applied : []
    this.finishModelSync(result.requestId, applied.includes(entry.botId)
      ? { ok: true, applied }
      : { ok: false, error: 'model-sync-bot-not-applied', applied })
  }

  modelSyncCancelForNode(nodeId) {
    for (const [requestId, entry] of [...this.modelSyncPending]) {
      if (entry.nodeId === nodeId) this.finishModelSync(requestId, { ok: false, error: 'node-offline' })
    }
  }

  /**
   * 节点断连：它名下仍在 running 的 bot 回合标记 linkLost，状态保持 running。
   *
   * 以前这里直接判 failed/node-offline，之后节点用 turn-replay 补发的真结果被 settleBotTurn
   * 当作「已结算」丢掉 —— 用户看到「节点离线」，而答案其实已经算出来了。现在回合继续等：
   * 面板经 botTurnStatus 看到 { state:'running', linkLost:true }，晚到的结果照常结算；
   * 真等不到由硬超时（botTurnHardTimeoutMs）判失败并审计。linkLost 的回合不占准入名额。
   */
  /** 该节点名下仍在 running 的 bot 回合数（node.offline 审计用）。 */
  runningBotTurnsOf(nodeId) {
    let n = 0
    for (const e of this.botTurns.values()) if (e.nodeId === nodeId && e.state === 'running') n++
    return n
  }

  botTurnCancelForNode(nodeId) {
    for (const e of this.botTurns.values()) {
      if (e.nodeId !== nodeId || e.state !== 'running' || e.linkLost === true) continue
      e.linkLost = true
      e.linkLostAt = Date.now()
    }
  }

  /** 节点断连：清掉它名下还没等到 share/res 的等待者。 */
  shareCancelForNode(nodeId) {
    for (const [reqId, w] of this.sharePending) {
      if (w.nodeId !== nodeId) continue
      clearTimeout(w.timer)
      w.reject(Object.assign(new Error('node disconnected during share request'), { code: ERROR_CODE.FS_TIMEOUT }))
      this.sharePending.delete(reqId)
    }
  }

  /**
   * 发一个二进制帧给节点（header.to 由中继用来路由）。
   * E2E 会话存在时整体封密：外层只留 t/seq/iv + to。
   */
  sendBinary(nodeId, header, payload) {
    if (typeof nodeId !== 'string' || nodeId === '') return false
    const rec = this.nodes.get(nodeId)
    let hdr = header ?? {}
    let pl = payload ?? Buffer.alloc(0)
    if (rec?.e2e) {
      try {
        const sealed = rec.e2e.sealBinary(hdr.t, hdr, pl)
        hdr = sealed.header
        pl = sealed.payload
      } catch (err) {
        this.log('warn', 'e2e binary seal failed, frame dropped', { nodeId, error: errText(err) })
        return false
      }
    }
    let buf
    try {
      buf = encodeBinaryFrame({ ...hdr, to: nodeId }, pl)
    } catch (err) {
      // 头部过大等编码失败：如实记日志并返回 false，不让调用方炸掉。
      this.log('warn', 'binary frame encode failed', { nodeId, error: errText(err) })
      return false
    }
    const conn = rec?.conn
    if (conn && !conn.closed) {
      try {
        conn.sendBinary(buf)
        return true
      } catch (err) {
        this.log('warn', 'sendBinary failed on direct conn', { nodeId, error: errText(err) })
      }
    }
    if (this.relay?.ready) return this.relay.sendBinary(nodeId, buf)
    return false
  }

  // ─────────────────────────── 节点视图 ───────────────────────────

  getNode(nodeId) {
    return this.nodes.get(nodeId)
  }

  onlineNodes() {
    return [...this.nodes.values()].filter((r) => r.online)
  }

  /** 按 nodeId 或主机名挑节点；prefer 为空时返回唯一在线节点。 */
  pickNode(prefer = '') {
    const online = this.onlineNodes()
    const want = String(prefer ?? '').trim().toLowerCase()
    if (want !== '') {
      const hit = online.find(
        (r) => r.nodeId.toLowerCase() === want || String(r.hello?.hostname ?? '').toLowerCase() === want,
      )
      if (hit) return hit
      const known = this.nodes.get(prefer)
      if (known) return known
      return undefined
    }
    if (online.length === 1) return online[0]
    return undefined
  }

  /**
   * Where a Bot (by its portable identity id) runs now, each location proven by the Bot's own
   * signature. See lib/hub/bot-locate.js.
   */
  locateBot(botId, opts) {
    return locateBot(this, botId, opts)
  }

  /**
   * 机器人名册视图（S1）。逐字段投影，不展开原始帧数据。
   * 只列出报过名册的已知节点；离线节点保留最后一份并标 online:false。
   */
  rosterList() {
    const out = []
    for (const r of this.nodes.values()) {
      if (!r.roster) continue
      out.push({
        nodeId: r.nodeId,
        hostname: r.roster.hostname || r.hello?.hostname || r.nodeId,
        online: r.online === true,
        lastSeen: r.lastSeen,
        at: r.roster.at,
        ...(r.roster.dsBotVersion === undefined ? {} : { dsBotVersion: r.roster.dsBotVersion }),
        bots: r.roster.bots.map((b) => {
          const bot = { id: b.id, name: b.name, role: b.role, model: b.model ?? '' }
          if (typeof b.clusterBotId === 'string' && b.clusterBotId !== '') bot.clusterBotId = b.clusterBotId
          if (typeof b.identityId === 'string' && b.identityId !== '') bot.identityId = b.identityId
          return bot
        }),
      })
    }
    return out
  }

  /**
   * 模型清单视图（S3）。逐字段投影；所有已知节点都出现。
   * models: null = 该节点从未上报（与 [] 的「确实没有」不同）；离线节点保留最后一份。
   * defaultModel 只取模型 id（字符串）或 null。
   */
  modelList() {
    const out = []
    for (const r of this.nodes.values()) {
      const dm = r.defaultModel && typeof r.defaultModel === 'object' && typeof r.defaultModel.model === 'string' && r.defaultModel.model !== ''
        ? r.defaultModel.model : null
      out.push({
        nodeId: r.nodeId,
        hostname: r.hello?.hostname || r.nodeId,
        online: r.online === true,
        defaultModel: dm,
        ...(r.modelsStatus === undefined ? {} : { modelsStatus: r.modelsStatus }),
        models: Array.isArray(r.models)
          ? r.models.map((m) => ({
            id: m.id,
            name: typeof m.name === 'string' && m.name !== '' ? m.name : m.id,
            efforts: Array.isArray(m.efforts) ? m.efforts.map((e) => ({ id: e.id, name: e.name })) : [],
          }))
          : null,
      })
    }
    return out
  }

  /** 工具 remote_nodes 的输出。 */
  // Per-node totals since this registry first saw the node. A direction is absent until bytes move.
  recordTransferBytes(nodeId, direction, bytes) {
    const rec = this.nodes.get(nodeId)
    if (!rec || !Number.isSafeInteger(bytes) || bytes <= 0) return
    const key = direction === 'in' ? 'transferBytesIn' : direction === 'out' ? 'transferBytesOut' : null
    if (key) rec[key] = (rec[key] ?? 0) + bytes
  }

  // Directory consumers do not need task, job, connectivity or RTT snapshots.
  directoryMachines() {
    return Array.from(this.nodes.values(), rec => ({
      nodeId: rec.nodeId,
      hostname: rec.hello?.hostname ?? rec.nodeId,
      os: rec.hello?.os ?? 'unknown',
      online: rec.online === true,
      ...(typeof rec.hello?.acVersion === 'string' && rec.hello.acVersion !== '' ? { acVersion: rec.hello.acVersion } : {}),
      lastSeen: rec.lastSeen,
    }))
  }

  list() {
    return [...this.nodes.values()].map((r) => ({
      nodeId: r.nodeId,
      os: r.hello?.os ?? 'unknown',
      arch: r.hello?.arch ?? 'unknown',
      hostname: r.hello?.hostname ?? r.nodeId,
      ...(typeof r.hello?.acVersion === 'string' && r.hello.acVersion !== '' ? { acVersion: r.hello.acVersion } : {}),
      ...(r.roster?.dsBotVersion === undefined ? {} : { dsBotVersion: r.roster.dsBotVersion }),
      peerHost: peerHostname(r.hello?.peerUrl),
      ...(r.transferBytesIn === undefined ? {} : { transferBytesIn: r.transferBytesIn }),
      ...(r.transferBytesOut === undefined ? {} : { transferBytesOut: r.transferBytesOut }),
      online: r.online === true,
      roots: Array.isArray(r.hello?.roots) ? r.hello.roots : [],
      caps: Array.isArray(r.hello?.caps) ? r.hello.caps : [],
      agentMode: r.hello?.agentMode === true,
      since: r.since,
      lastSeen: r.lastSeen,
      taskCount: r.tasks.size,
      jobs: Array.isArray(r.jobs) ? r.jobs.map(job => ({ ...job })) : null,
      jobsAt: r.jobsAt ?? null,
      // 资源遥测（最近一次 node/resource；null = 尚未上报）。离线节点保留
      // 最后一份 —— 带 at 时间戳，消费方自行判断新鲜度。
      resource: r.resource ?? null,
      connectivity: r.connectivity ?? null,
      frameRttMs: r.transport === 'direct' && this.peerRouter?.rttOf(r.nodeId) != null
        ? this.peerRouter.frameRttOf(r.nodeId) : [],
      confirm: this.identity && signedNodeIdentities.get(r) === this.identity ? 'confirmed' : 'unknown',
      peerCapable: r.online === true && typeof r.hello?.peerUrl === 'string' && r.hello.peerUrl !== '',
      // 队列健康快照（提案 #26-3）：null = 副机未上报（旧版本）。starved=true
      // 表示"有排队且并发占满且最久排队超 2 分钟"——派发前值得先看一眼。
      queue: r.queue ?? null,
      // 执行后端 + 默认模型（提案 #27）：面板显示与派发前校验的依据。
      // null = 副机未上报或未配置默认模型。
      runnerKind: typeof r.runnerKind === 'string' ? r.runnerKind : null,
      defaultModel: r.defaultModel && typeof r.defaultModel === 'object' ? r.defaultModel : null,
      // 可用模型清单（提案 #27 面板下拉的数据源）。null = 副机未上报
      // （旧版本 / 探测还没完成 / 全部失败）—— 消费方据此退回自由文本。
      // 空数组是**权威事实**（"确实一个都没有"），与 null 语义不同。
      models: Array.isArray(r.models) ? r.models : null,
      ...(typeof r.modelsStatus === 'string' ? { modelsStatus: r.modelsStatus } : {}),
      // 仓库清单（提案 #13）：路由提示。remote_nodes 给名字列表供选型，
      // repo 路由细节在 pickNodeByRepo。
      repos: Array.isArray(r.repos) ? r.repos.map((x) => x.name) : [],
      reposAt: r.reposAt ?? null,
      transportMode: typeof r.hello?.transportMode === 'string' ? r.hello.transportMode : null,
    }))
  }

  // ─────────────────────────── 连接尝试历史 ───────────────────────────

  /**
   * 记一次连接尝试（2026-10-20，体验提升 ①）。
   *
   * @param {object} o
   * @param {'ok'|'fail'} o.result
   * @param {string} [o.code] 失败码（协议错误码 / errno / 'hello-timeout' 等）
   * @param {string} [o.message] 原始错误文案
   * @param {string} [o.nodeId] 若已知
   * @param {string} [o.remote] 远端地址（IP:port 或 IP）
   * @param {string} [o.transport] 'direct' | 'relay'
   */
  noteConnectionAttempt({ result, code = '', message = '', nodeId = '', remote = '', transport = '' } = {}) {
    try {
      const entry = {
        at: Date.now(),
        result: result === 'ok' ? 'ok' : 'fail',
        code: typeof code === 'string' ? code : '',
        message: typeof message === 'string' ? message.slice(0, 300) : '',
        nodeId: typeof nodeId === 'string' ? nodeId : '',
        remote: typeof remote === 'string' ? remote : '',
        transport: typeof transport === 'string' ? transport : '',
      }
      // 失败时附上人话解释（面板直接用，不用再翻译一遍）
      if (entry.result === 'fail') {
        try {
          const ex = explainError({ code: entry.code, message: entry.message }, { isHub: true, context: '副机接入' })
          entry.title = ex.title
          entry.detail = ex.detail
          entry.hint = ex.hint
        } catch {
          /* 翻译失败不影响记录 */
        }
      }
      this.connectionLog.push(entry)
      // 环形上限 50：这是诊断线索，不是审计
      if (this.connectionLog.length > 50) this.connectionLog.splice(0, this.connectionLog.length - 50)
    } catch {
      /* 诊断记录绝不能影响连接流程本身 */
    }
  }

  /**
   * 取连接尝试历史（新的在前）+ 每台已知节点的最后状态。
   *
   * @param {number} [limit]
   */
  connectionReport(limit = 20) {
    const recent = this.connectionLog.slice(-Math.max(1, limit)).reverse()
    // 按 nodeId 归并：每台机器最后一次尝试是什么结果
    const byNode = new Map()
    for (const e of this.connectionLog) {
      if (e.nodeId !== '') byNode.set(e.nodeId, e)
    }
    return {
      recent,
      byNode: [...byNode.entries()].map(([k, v]) => ({ nodeId: k, ...v })),
      // 有没有过任何成功的连接 —— 面板据此区分"从没连上过"与"连上又断了"
      everConnected: this.connectionLog.some((e) => e.result === 'ok'),
    }
  }

  // ─────────────────────────── 生命周期 ───────────────────────────

  markOffline(nodeId, reason) {
    const rec = this.nodes.get(nodeId)
    if (!rec) return
    // a node that is gone is not re-keyed; the schedule starts over when it comes back
    this.clearE2EHeal(nodeId)
    if (!rec.online && !rec.conn) return
    rec.online = false
    rec.lastSeen = Date.now()
    // Remembered so the next online event can say how long the node was away and why it left.
    rec.offlineAt = rec.lastSeen
    rec.offlineReason = String(reason ?? '')
    rec.conn = undefined
    this.publishPeerDirectory()
    this.log('info', 'node offline', { nodeId, reason })
    // Why a node went away is worth keeping: under load a heartbeat timeout looks like a crash (info logs are not kept).
    this.auditRecord('node.offline', { nodeId, reason: String(reason ?? ''), inFlightTurns: this.runningBotTurnsOf(nodeId) })
    // 节点下线事件广播（供 ds-bot worker-bridge 订阅）
    try { this.emit('nodeOffline', { nodeId }) } catch { /* The disconnect stands even if an observer fails. */ }
    // 断连时在途的产物分块必然残缺，直接失败掉，别让临时文件挂着
    this.pulls?.onNodeOffline?.(nodeId)
    // 在途的远程文件请求同样 fail-fast（提案 #25）：等不到 fs/res 就别挂调用方
    this.fsCancelForNode(nodeId)
    // 在途的工作区共享请求同样 fail-fast（2026-10-17）
    this.shareCancelForNode(nodeId)
    this.botRpcCancelForNode(nodeId)
    this.modelSyncCancelForNode(nodeId)
    this.botTurnCancelForNode(nodeId)
  }

  /**
   * How long a direct node may stay silent (no application frame, no WS pong) before its link is cut.
   * 8 heartbeats (2 minutes by default; it was 4). A node under a heavy job can hold its event loop for
   * a minute; cutting its link then loses the turn riding it. A peer that is really gone is found sooner
   * by TCP keepalive (lib/ws.js) or by its socket closing.
   */
  directTimeoutMs() {
    const configured = this.limits.directTimeoutMs
    return Number.isFinite(configured) && configured > 0 ? configured : this.limits.heartbeatMs * 8
  }

  startHeartbeat() {
    if (this.timer || this.closed) return
    // 下限 1000ms：心跳巡检没必要更密，避免在大量节点时打满定时器
    const ms = Math.max(1000, this.limits.heartbeatMs)
    this.timer = setInterval(() => this.tick({ fromTimer: true }), ms)
    if (this.timer.unref) this.timer.unref()
  }

  /**
   * 一次心跳巡检。
   *
   * 两条路径都要有超时兜底（D7 修复）：
   *
   *   direct 模式（rec.conn 存在）：ping + 超时 conn.destroy()
   *
   *   relay 模式（rec.conn === undefined）：早期版本这里只靠"中继会发 node/offline"，
   *   但**中继自己死了就没人发** —— 实测 relay 整体死亡后 rec.online 永远为 true
   *   （+20s 仍 online:true），remote_nodes 报在线、remote_task 才失败，
   *   运维看到的是"节点在线但派不动活"。现在同样用 lastSeen 做超时判定。
   *
   * 公开方法（不只是内部回调），因为它是 C2-1/D7 的可测试入口。
   */
  tick({ fromTimer = false } = {}) {
    if (this.closed) return
    const now = Date.now()
    // This process itself was stalled (a late tick): every node looks silent because their replies are
    // still queued behind us. Ping, but judge nobody on this tick.
    const lateBy = !fromTimer || this.lastTickAt === undefined ? 0 : now - this.lastTickAt - Math.max(1000, this.limits.heartbeatMs)
    if (fromTimer) this.lastTickAt = now
    const stalled = lateBy > this.limits.heartbeatMs
    if (stalled) this.log('warn', 'hub event loop stalled; no node is judged this round', { lateMs: lateBy })
    for (const rec of this.nodes.values()) {
      if (!rec.online) continue
      const conn = rec.conn

      if (conn && !conn.closed) {
        try {
          conn.ping()
        } catch {
          /* 已断，close 事件会接手 */
        }
        if (!stalled && now - rec.lastSeen > this.directTimeoutMs()) {
          this.log('warn', 'node heartbeat timeout', { nodeId: rec.nodeId, mode: 'direct' })
          try {
            conn.destroy(new Error('heartbeat timeout'))
          } catch {
            /* 已销毁 */
          }
        }
        continue
      }

      // relay 模式：没有专属 socket 可 ping，只能看 lastSeen。
      // 阈值放宽到 8 倍（direct 是 4 倍）：relay 的上行帧要经一跳，
      // 且节点侧 heartbeat 与中继转发都有各自的抖动，宁可晚判也不误杀。
      const relayTimeoutMs = this.limits.heartbeatMs * 8
      if (!stalled && now - rec.lastSeen > relayTimeoutMs) {
        this.log('warn', 'node heartbeat timeout', {
          nodeId: rec.nodeId,
          mode: 'relay',
          silentMs: now - rec.lastSeen,
        })
        // 没有 socket 可 destroy，走与"节点主动断开"相同的下线路径，
        // 保证 tasks 投影保留（任务状态真身在副机）而 online 翻 false。
        try {
          this.markOffline(rec.nodeId, 'heartbeat timeout (relay)')
        } catch {
          /* 已被其他路径下线 */
        }
      }
    }
  }

  dispose() {
    this.peerRouter?.stop()
    this.peerTurnOrigins?.clear()
    if (this.closed) return
    this.closed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    for (const pending of [...this.pending]) {
      pending.done = true
      if (pending.timer) clearTimeout(pending.timer)
      try {
        pending.conn.close(1001, 'hub shutting down')
      } catch {
        /* 已断 */
      }
    }
    this.pending.clear()
    for (const request of this.fsPending.values()) {
      clearTimeout(request.timer)
      request.reject(new RemoteAgentError('hub shutting down', 'aborted'))
    }
    this.fsPending.clear()
    // 两阶段审批的自动拒绝定时器一并清掉（否则卸载后定时器还会触发）
    for (const timer of this.pendingApprovals.values()) clearTimeout(timer)
    this.pendingApprovals.clear()
    for (const nodeId of [...this.e2eHealState.keys()]) this.clearE2EHeal(nodeId)
    this.e2eOpenFailResetAt.clear()
    for (const rec of this.nodes.values()) {
      const conn = rec.conn
      rec.online = false
      rec.conn = undefined
      if (conn && !conn.closed) {
        try {
          conn.close(1001, 'hub shutting down')
        } catch {
          /* 已断 */
        }
      }
    }
    for (const t of this.tasks.values()) {
      this.clearTaskDispatchTimer(t)
      for (const w of [...t.waiters]) w.fail(new RemoteAgentError('hub shutting down', 'aborted'))
      t.waiters.clear()
    }
    this.tasks.clear()
    // rec.tasks 用可选链：dispose 是清理路径，不该因为某个 rec 形状不全而抛错
    // 把整个卸载流程打断（那会让后面的 nodes.clear / relay.stop 都执行不到）。
    for (const rec of this.nodes.values()) rec.tasks?.clear?.()
    // 节点表也要清：卸载后不该再有任何引用挂着副机的主机名 / 工作区根。
    this.nodes.clear()
    try {
      this.relay?.stop()
    } catch {
      /* 已停 */
    }
    this.relay = null
    this.pulls = undefined
  }
}

/**
 * NodeRegistry = 核心注册表（本文件：任务视图 / 下发 / 发送 / 心跳 / 生命周期）
 * + 帧摄入 mixin（registry-ingest.js：上行帧分发与 task/sync 对账）
 * + 接入握手 mixin（registry-handshake.js：direct/relay 接入、hello、hub 身份）。
 * 对外形状与拆分前完全一致 —— 所有方法都在同一个原型链上。
 */
export class NodeRegistry extends withHandshake(withIngest(NodeRegistryCore)) {
  buildIdentityPayload(rec) {
    const payload = super.buildIdentityPayload(rec)
    if (payload?.sig) signedNodeIdentities.set(rec, this.identity)
    return payload
  }
}
