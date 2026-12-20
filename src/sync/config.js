import { withLocalRoles } from '../../lib/node/fallbacks.js'
/**
 * L4-4 sync/config: hub-side config push (lib/hub/config-sync.js), node-side push handler and
 * request (lib/node/config-sync.js), and the revision hash both sides share
 * (lib/hub/stable-hash.js). Behavior identical to the old files.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, chmodSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { HUB_TO_NODE } from '../wire/index.js'
import {
  ConfigSyncError, validatePlugins, buildPluginEntry, replaceManagedEntry, cleanPiModel, cleanPiProviderExtras, piModelYaml,
  validatePatchYaml, removeManagedEntry, checkMergedPatch, findEntryRange, ensureLoaderArray, isEmptyProvidersShell,
} from './managed.js'

// ======== from lib/hub/stable-hash.js ========
/**
 * Stable canonical serialization + CRC-32 for content hashing.
 * Objects have keys sorted at every level; arrays preserve order; undefined values skipped.
 * Exported so tests can import directly without pulling in hub/index.js's full dependency graph.
 */

export function stableSerialize(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableSerialize).join(',') + ']'
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableSerialize(value[k])).join(',') + '}'
  }
  return 'null'
}

/** CRC-32 (IEEE 802.3 / Java polynomial 0xEDB88320), returns 32-bit unsigned non-zero. */
export function crc32(str) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < str.length; i++) {
    let byte = str.charCodeAt(i)
    for (let j = 0; j < 8; j++) {
      if ((crc ^ byte) & 1) {
        crc = (crc >>> 1) ^ 0xEDB88320
      } else {
        crc >>>= 1
      }
      byte >>>= 1
    }
  }
  const unsigned = (crc ^ 0xFFFFFFFF) >>> 0
  return unsigned || 1
}

/**
 * Compute a stable revision hash from a config payload.
 * The `revision` field itself is excluded before hashing so the hash is content-only.
 */
export function computeRevision(payload) {
  const rest = { ...payload }
  delete rest.revision
  // providers 是集合语义：按 id 排序后再哈希，顺序颠倒不应改变 revision。
  // 其余数组（如 models）保序。
  if (Array.isArray(rest.providers)) {
    rest.providers = [...rest.providers].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
  }
  return crc32(stableSerialize(rest))
}

// ======== from lib/hub/config-sync.js ========
/**
 * Hub-side config-sync: source function + revision + push, in one place so it can be
 * tested through the real send path (the registry's `configSyncRequest` listener).
 *
 * Everything here fails closed and never throws out of an event callback: a throw from
 * a registry listener is swallowed by the emitter, which once meant a missing import
 * (`HUB_TO_NODE`) left the node with no frame, no log and no receipt.
 */

const errText = (err) => String(err?.message ?? err)

// The node's receipt carries an error CODE, sometimes followed by `: <detail>` (`merge-failed: …`, `snapshot-failed: …`).
// Only the code is ever logged: the detail can quote a field value, a path or a URL.
const ackErrorCode = (error) => {
  const m = typeof error === 'string' ? /^[a-z][a-z0-9-]{0,63}(?=$|:)/.exec(error) : null
  return m ? m[0] : 'unknown'
}

/**
 * @param {{ registry: { send(nodeId: string, type: string, data: object): boolean, hasE2E(nodeId: string): boolean },
 *           source?: () => (object|null), log: (level: string, msg: string, meta?: object) => void }} deps
 */
export function createConfigSync({ registry, source = null, log }) {
  let sourceFn = typeof source === 'function' ? source : null
  let currentRevision = 0
  // nodeId → revision of the last frame this hub sent to it. A failed receipt does not carry the revision it refuses
  // (`rollbackRevision` is the one the node still has), so the hub says which push it was.
  const pushed = new Map()

  // The payload from the source, or null (and a warn) when there is none / it throws /
  // it is not a plain object (an async source would hand back a Promise).
  function readSource(nodeId) {
    if (!sourceFn) {
      log('info', 'config-sync: no source, skip push', { nodeId })
      return null
    }
    let payload
    try {
      payload = sourceFn(nodeId)
    } catch (err) {
      log('warn', 'config-sync: source threw, skip push', { nodeId, error: errText(err) })
      return null
    }
    if (payload === null || payload === undefined) {
      log('info', 'config-sync: source returned nothing, skip push', { nodeId })
      return null
    }
    if (typeof payload !== 'object' || Array.isArray(payload) || typeof payload.then === 'function') {
      log('warn', 'config-sync: source must return a plain object synchronously, skip push', { nodeId })
      return null
    }
    return payload
  }

  function push(nodeId, payload, reason) {
    // The payload carries real API keys. NodeRegistry.send seals a frame only when the
    // node has an e2e session, and sends clear text otherwise, so no session → no send.
    let sealed
    try { sealed = typeof registry.hasE2E === 'function' && registry.hasE2E(nodeId) === true } catch { sealed = false }
    if (!sealed) {
      log('warn', 'config-sync: no e2e session, refuse to push (payload contains apiKey)', { nodeId, revision: payload.revision })
      return false
    }
    try {
      const sent = registry.send(nodeId, HUB_TO_NODE.CONFIG_PUSH, payload)
      if (sent === false) {
        log('warn', 'config-sync: push not delivered', { nodeId, revision: payload.revision, reason })
        return false
      }
      pushed.set(nodeId, payload.revision)
      log('info', 'config-sync: pushed', { nodeId, revision: payload.revision, reason })
      return true
    } catch (err) {
      log('warn', 'config-sync: push threw', { nodeId, revision: payload.revision, reason, error: errText(err) })
      return false
    }
  }

  const configSyncObj = {
    /** The payload generator (`() => { providers, defaultModel } | null`, no revision field). */
    setSource(fn) {
      if (typeof fn === 'function') sourceFn = fn
    },

    /** Push the current config (or `payload`) to one node. Returns whether a frame went out. */
    sendPush(nodeId, payload) {
      try {
        const p = payload ?? readSource(nodeId)
        if (!p) return false
        const revision = computeRevision(p)
        currentRevision = revision
        return push(nodeId, { ...p, revision }, 'push')
      } catch (err) {
        log('warn', 'config-sync: sendPush failed', { nodeId, error: errText(err) })
        return false
      }
    },

    /** A node reconnected and reports the revision it applied; push when it is behind. */
    handleSyncRequest({ nodeId, appliedRevision } = {}) {
      log('warn', 'config-sync: node requested sync', { nodeId, appliedRevision: appliedRevision ?? null })
      try {
        const payload = readSource(nodeId)
        if (!payload) return
        const revision = computeRevision(payload)
        currentRevision = revision
        if (Number.isInteger(appliedRevision) && appliedRevision === revision) {
          log('info', 'config-sync: node up-to-date', { nodeId, appliedRevision, currentRevision: revision })
          return
        }
        push(nodeId, { ...payload, revision }, 'reconnect')
      } catch (err) {
        log('warn', 'config-sync: sync request failed', { nodeId, error: errText(err) })
      }
    },

    get currentRevision() { return currentRevision },
  }

  // The node answers every push with a receipt (`hub/config-ack`). Without this listener a node that refuses the push
  // (an invalid patch on its side, a failed write) is invisible on the hub: the push looks sent and nothing changes.
  // Fields logged: nodeId, revision, error code, nothing else — never a value, a path or a key.
  function onAck(ev) {
    try {
      const nodeId = ev?.nodeId
      if (typeof nodeId !== 'string' || nodeId === '') return
      const revision = pushed.get(nodeId) ?? null
      if (ev.ok === false) {
        log('warn', 'config-sync: node rejected config', { nodeId, revision, error: ackErrorCode(ev.error) })
      } else if (ev.ok === true && ev.stale !== true) {
        log('info', 'config-sync: node applied config', { nodeId, revision })
      }
    } catch { /* a receipt must never take the registry's ingest path down */ }
  }

  // 1A-7: subscribe to e2eEstablished so config is pushed after E2E encryption is ready
  // configSyncRequest is wired by hub/index.js (to keep test isolation clean)
  if (typeof registry?.on === 'function') {
    registry.on('configAck', onAck)
    registry.on('e2eEstablished', ({ nodeId } = {}) => {
      if (typeof nodeId === 'string' && nodeId !== '') configSyncObj.handleSyncRequest({ nodeId })
    })
  }

  return configSyncObj
}

// ======== from lib/node/config-sync.js ========
const PI_ENTRY = 'llm-pi-ai'

export function readSyncedDefault(dshHome) {
  const ref = readJson(join(dshHome, 'config-sync.json'))?.lastPayload?.defaultModel
  return typeof ref === 'string' ? ref : null
}

const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 明文里没有特殊字符的 token 原样写（与旧行为一致）；其它一律 JSON 引号，防 YAML 注入。 */
const fmtRefValue = (v) => (/^[A-Za-z0-9._~+/=-]+$/.test(v) ? v : JSON.stringify(v))

/** 读取 JSON 文件，不存在或解析失败返回 null。 */
function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch {
    return null
  }
}

/** 原子写文件：先写临时文件再 rename，保证不留半截文件。 */
function atomicWrite(filePath, content) {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.tmp-' + Date.now()
  writeFileSync(tmp, content, 'utf-8')
  renameSync(tmp, filePath)
}

/** 原子写二进制（credentials 用），带权限设置。 */
function atomicWriteSecure(filePath, content) {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.tmp-' + Date.now()
  // 建文件即 0600：先按默认权限建（0644）再 chmod 会留一个「密钥已写入、他人可读」的窗口。
  writeFileSync(tmp, content, { encoding: 'utf-8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
}

/**
 * 从 payload 中提取 provider 指纹列表（含密钥与模型目录摘要），用于判断是否需要重启。
 * 网关 token 轮换只改 apiKeyEnv，id 集合不变但指纹变 → 必须重启。
 * @param {any} payload
 * @param {boolean} fromState 是否读取持久化摘要（旧状态缺摘要时保守重启一次）
 * @returns {string[]} 排序后的指纹字符串列表
 */
function extractProviderFingerprints(payload, fromState = false) {
  if (!payload || !Array.isArray(payload.providers)) return []
  return payload.providers
    .filter((p) => p && typeof p.id === 'string')
    .map((p) => {
      // Include a digest of the apiKey value so a key rotation (apiKeyEnv unchanged) triggers restart.
      // DSH worker reads credentials.yaml once at startup, so a changed key needs a restart to take effect.
      // We store only a prefix of the sha256 — never the key itself — in the state file.
      // When reading from state file, keyDigest is already computed; when reading from incoming payload, compute from apiKey.
      const keyDigest = p.keyDigest || (p.apiKey ? createHash('sha256').update(String(p.apiKey)).digest('hex').slice(0, 16) : '')
      // DSH loads models at startup. Missing state digests are unknown, even for an empty incoming list.
      const modelsDigest = fromState ? (p.modelsDigest ?? '') : providerModelsDigest(p.models, p)
      return [p.id || '', p.baseURL || '', p.apiKeyEnv || '', keyDigest, modelsDigest].join('\x00')
    })
    .sort()
}

const sha16 = (x) => createHash('sha256').update(String(x)).digest('hex').slice(0, 16)

/** 稳定序列化（键排序），给插件 config 取摘要用。 */
function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']'
  if (v !== null && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}'
  return JSON.stringify(v)
}

/**
 * 只摘要实际写入 patch 的模型字段；补齐 name，并排序消除名单/对象键顺序造成的无效重启。
 * 空名单也有摘要，区别于旧状态中未知的模型目录。
 */
function providerModelsDigest(models, provider) {
  // 摘要是落盘内容的摘要：模型能力（input / contextWindow / reasoningEfforts…）变了，节点要重启才会读到。
  // 只有 {id,name} 的模型摘要与旧版逐字节相同，升级本身不会引发多余的重启。
  const normalized = (models || []).filter((m) => m && typeof m.id === 'string').map((m) => stableJson(cleanPiModel(m))).sort()
  const base = sha16(stableJson(normalized))
  const extras = cleanPiProviderExtras(provider)
  // The protocol changes the live adapter even with identical model IDs.
  if (provider?.api && provider.api !== 'openai-completions') extras.api = provider.api
  return Object.keys(extras).length === 0 ? base : sha16(stableJson({ models: base, extras }))
}

/**
 * 插件条目指纹：entryId + config 摘要 + 各 ref 的 key 摘要。
 * 入参既可以是已校验的 plugins（带 creds/config），也可以是状态文件里存的摘要形态（带 cfgDigest/keyDigests）。
 */
function extractPluginFingerprints(plugins) {
  if (!Array.isArray(plugins)) return []
  return plugins.map((p) => {
    const cfg = p.cfgDigest ?? sha16(stableJson(p.config ?? {}))
    const keys = p.keyDigests ?? Object.fromEntries((p.creds || []).map((c) => [c.ref, sha16(c.apiKey)]))
    return [p.entryId, cfg, ...Object.keys(keys).sort().map((k) => `${k}=${keys[k]}`)].join('\x00')
  }).sort()
}

/** 状态文件里存的插件摘要（只有摘要，没有 key / config 明文）。 */
function pluginDigests(plugins) {
  return plugins.map((p) => ({
    entryId: p.entryId,
    cfgDigest: sha16(stableJson(p.config)),
    keyDigests: Object.fromEntries(p.creds.map((c) => [c.ref, sha16(c.apiKey)])),
  }))
}

/**
 * 比较两组 provider 指纹是否完全相同。
 */
function sameFingerprints(a, b) {
  if (a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

/**
 * 检测旧状态文件是否使用了仅含 id 的旧格式（缺少 baseURL/apiKeyEnv 字段）。
 * 旧状态下 baseURL 和 apiKeyEnv 均为空串，无法区分「真的为空」和「字段缺失」。
 * 保守处理：只要存在 providers 且全部缺少 baseURL 和 apiKeyEnv，视为旧格式。
 */
/**
 * Detect legacy state file format (no schema field = pre-schema-2).
 * We use a schema version marker to avoid repeated restarts: legacy → one restart → schema:2 written → stable.
 */
function isLegacyState(syncState) {
  // syncState.schema === 2 means it was written by this version or later
  // If lastPayload exists but schema is missing, it is a pre-v2 state file → one-time legacy restart
  return (syncState.lastPayload != null) && (syncState.schema !== 2)
}

/**
 * 清洗错误文案：移除可能包含密钥或 baseURL 的内容。
 * 只保留消息中的错误类型信息，不包含原始数据值。
 */
function sanitizeError(err) {
  const msg = String(err?.message ?? err ?? 'unknown error')
  // 移除可能泄漏的 apiKey (sk-...) 和 baseURL (http...)
  return msg
    .replace(/sk-[A-Za-z0-9._-]+/g, 'sk-***')
    .replace(/https?:\/\/[^\s'"]+/g, '***')
    .slice(0, 200)
}

/** 解析 credentials 文本里 refs: 段的「名 → 文本里的原样值」。 */
function readRefsFromText(raw) {
  const refs = {}
  let inRefs = false
  for (const line of String(raw).split('\n')) {
    if (/^refs:\s*$/.test(line.trimEnd())) { inRefs = true; continue }
    if (inRefs && /^[A-Za-z_]/.test(line) && !line.startsWith(' ')) { inRefs = false }
    const m = inRefs ? /^ {2}([A-Za-z0-9_]+):\s*(.+)$/.exec(line) : null
    if (m) refs[m[1]] = m[2].trim()
  }
  return refs
}

/**
 * 读取现有 credentials.yaml，在 refs: 段合并新 key（并删除 removeRefs），其余（version/records）原样保留。
 *
 * 策略：
 *  - 只操作 refs: 段，其余行原样输出
 *  - 文件不存在时从头建：version:1 + refs:
 *  - records 段逐行保留，不重新序列化（防止丢内容）
 *  - 新值按 fmtRefValue 写（普通 token 原样，特殊字符 JSON 引号）；已有值保持原样文本
 *
 * @param {string} credPath credentials 文件路径
 * @param {Record<string,string>} newRefs 新的 ref → 明文 value 映射
 * @param {string[]} [removeRefs] 要从 refs: 段删除的 ref 名（只会是节点上由同步写入的）
 * @returns {string} 合并后的文件内容
 */
function mergeCredentials(credPath, newRefs, removeRefs = []) {
  const remove = new Set(removeRefs)
  const fresh = Object.fromEntries(Object.entries(newRefs).map(([k, v]) => [k, fmtRefValue(v)]))
  const refsBlock = (refs) => (Object.keys(refs).length > 0
    ? ['refs:', ...Object.entries(refs).map(([k, v]) => `  ${k}: ${v}`)]
    : ['refs: {}'])

  if (!existsSync(credPath)) {
    return ['version: 1', ...(Object.keys(fresh).length > 0 ? refsBlock(fresh) : []), ''].join('\n')
  }

  const raw = readFileSync(credPath, 'utf-8')
  const lines = raw.split('\n')
  const merged = { ...readRefsFromText(raw), ...fresh }
  for (const r of remove) delete merged[r]

  const out = []
  let inRefsOut = false
  let hasRefsSection = false
  for (const line of lines) {
    const trimmed = line.trimEnd()
    if (/^refs:\s*$/.test(trimmed) || /^refs:\s*\{\s*\}\s*$/.test(trimmed)) {
      if (!hasRefsSection) out.push(...refsBlock(merged))
      hasRefsSection = true
      inRefsOut = /^refs:\s*$/.test(trimmed)
      continue
    }
    if (inRefsOut && line !== '' && !line.startsWith(' ') && !line.startsWith('#')) inRefsOut = false
    if (inRefsOut) continue
    out.push(line)
  }

  // 原文件没有 refs: 段：有内容才插入，放在 records: 之前（没有就追加到末尾）
  if (!hasRefsSection && Object.keys(merged).length > 0) {
    const recordsIdx = out.findIndex((l) => /^records:\s*$/.test(l.trimEnd()))
    if (recordsIdx >= 0) out.splice(recordsIdx, 0, ...refsBlock(merged), '')
    else out.push(...refsBlock(merged))
  }
  return out.join('\n')
}

/** 校验写出的 credentials 文本：该有的 ref 在、该删的 ref 不在。返回 null 表示通过。 */
function checkCredentialsText(text, expectRefs, removedRefs) {
  const have = readRefsFromText(text)
  for (const [k, v] of Object.entries(expectRefs)) if (have[k] !== fmtRefValue(v)) return 'credentials-ref-mismatch'
  for (const k of removedRefs) if (Object.hasOwn(have, k)) return 'credentials-ref-still-present'
  return null
}

function piProviders(payload) {
  const providers = Object.create(null)
  for (const p of (payload.providers || [])) {
    providers[p.id] = {
      apiKeyEnv: p.apiKeyEnv || p.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_') + '_API_KEY',
      api: p.api || 'openai-completions',
      baseURL: p.baseURL || '',
      // 模型：id、name，以及通过校验的 contextWindow / maxTokens / input / reasoningEfforts（见 config-managed.js）。
      // 这些字段原先被丢掉，节点上的模型因此读不了图片；provider 级只落 displayName / streamIdleTimeoutMs。
      models: (p.models || []).filter((m) => m && typeof m.id === 'string').map(cleanPiModel),
      ...cleanPiProviderExtras(p),
    }
  }
  return providers
}

/**
 * 读取现有 cordis.patch.yml，替换主控托管的条目：llm-pi-ai（providers 段）以及 schema:2 的 plugins[]。
 * 保留 remote-agent 与 agent-preset-registry 等其他条目和注释（逐字节）。
 * @param {string} patchPath patch 文件路径
 * @param {any} payload config-push 载荷
 * @param {{ plugins?: object[], removeEntries?: string[], writePi?: boolean }} [managed] 已校验的插件条目、要撤销的条目 id、
 *   是否写 llm-pi-ai 条目（载荷没有 provider 时不写：不留 `providers: null` 的空壳）
 * @returns {string} 合并后的文件内容（保证是 loader 认的顶层数组）
 */
function mergePatch(patchPath, payload, managed = {}) {
  const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf-8') : ''
  // 现有文件已经是截断/非法的：在它上面合并只会把坏文件写成另一份坏文件。
  const broken = validatePatchYaml(existing)
  if (broken) throw new ConfigSyncError('patch-existing-invalid', 'line ' + broken.line)

  const providers = managed.providers
  let text = managed.writePi === false ? existing : replaceManagedEntry(existing, PI_ENTRY, buildPatchEntry(providers, payload.defaultModel))
  for (const plugin of managed.plugins || []) {
    text = replaceManagedEntry(text, plugin.entryId, buildPluginEntry(plugin))
  }
  for (const entryId of managed.removeEntries || []) text = removeManagedEntry(text, entryId)
  // 全部条目都撤销后只剩注释的文件，loader 会拒绝启动：补 `[]`，注释保留。
  return ensureLoaderArray(text)
}

/**
 * 构建单个 patch 条目的 YAML 文本。
 * 所有标量值用 JSON.stringify 转义，防止含 # 或 `: ` 的字符串破坏 YAML。
 * provider id 必须匹配 ^[A-Za-z0-9._-]+$，否则抛出。
 */
function buildPatchEntry(providers, defaultModel) {
  let yaml = '- id: llm-pi-ai\n'
  yaml += '  name: ' + JSON.stringify('@deepseek-ai/dsh-llm-pi-ai') + '\n'
  yaml += '  config:\n'
  yaml += '    providers:\n'
  for (const [id, cfg] of Object.entries(providers)) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error('invalid-provider-id: ' + id.slice(0, 40))
    }
    yaml += `      ${id}:\n`
    yaml += '        apiKeyEnv: ' + JSON.stringify(cfg.apiKeyEnv) + '\n'
    yaml += '        api: ' + JSON.stringify(cfg.api) + '\n'
    if (cfg.baseURL) yaml += '        baseURL: ' + JSON.stringify(cfg.baseURL) + '\n'
    if (cfg.displayName) yaml += '        displayName: ' + JSON.stringify(cfg.displayName) + '\n'
    if (cfg.streamIdleTimeoutMs !== undefined) yaml += '        streamIdleTimeoutMs: ' + cfg.streamIdleTimeoutMs + '\n'
    if (cfg.models && cfg.models.length > 0) {
      yaml += '        models:\n'
      for (const m of cfg.models) yaml += piModelYaml(m, 10)
    }
  }
  if (defaultModel) {
    yaml += '    defaultModel: ' + JSON.stringify(defaultModel) + '\n'
  }
  return yaml.trimEnd()
}

/**
 * 有任务在跑就推迟重启，排空后再发。重启本身仍由 restart 执行（生产里是
 * scheduleRestart），这里只决定时机：running() 返回 0 才发，否则每 waitMs 再看
 * 一次，并打一条日志说明在等。boundMs 只是告警线，不是放弃线：过了只 warn 一次，
 * 之后仍继续等，日志按 boundMs 节流，排空的那一拍立刻重启。上界到了就停摆会让
 * 配置静默不生效——指纹已经写进 lastPayload，同一次推送不会再来。
 * @returns {() => void} 调用方仍可强制发出这次重启
 */
export function drainRestart({ delayMs, restart, running, log, waitMs = 1000, boundMs = 10 * 60 * 1000, now = Date.now, schedule = setTimeout }) {
  const started = now()
  let warnedAt = 0
  const pending = () => restart(delayMs, log)
  const tick = () => {
    let left
    try { left = running() } catch { left = 0 }
    if (left <= 0) { pending(); return }
    const elapsed = now() - started
    if (elapsed >= boundMs && elapsed - warnedAt >= boundMs) {
      warnedAt = elapsed
      log?.('warn', 'config-sync: drain bound reached, still waiting for tasks to finish', { running: left })
    } else {
      log?.('info', 'config-sync: restart held, draining running tasks', { running: left })
    }
    schedule(tick, waitMs)
  }
  tick()
  return pending
}

/**
 * 执行 systemctl restart（延迟调用，由调用方控制时机）。
 * --no-block 防止从服务内部重启时卡住自身。
 */
export function scheduleRestart(delayMs, logger) {
  setTimeout(() => {
    try {
      const child = spawn('systemctl', ['restart', '--no-block', 'dsh-worker'], {
        detached: true,
        stdio: 'ignore',
      })
      // spawn 找不到可执行文件（macOS / Windows / 容器里没有 systemctl）时不抛，而是在子进程对象上发 'error'；
      // 没有监听器就是未处理的 'error' 事件，整个节点进程直接退出（exit 1）。
      child.on('error', (err) => logger?.('warn', 'config-sync: restart not possible, restart the node manually', { code: err?.code ?? 'ERROR' }))
      child.unref()
      logger?.('info', 'config-sync: restart issued')
    } catch (err) {
      logger?.('warn', 'config-sync: restart failed', { error: sanitizeError(err) })
    }
  }, delayMs)
}

/** 本机是否由 systemd 管着（sd_booted 的判据）。只有这时才自动重启；否则回执 restartMode:'manual'，由人重启节点 DSH。 */
export function systemdAvailable() {
  return process.platform === 'linux' && existsSync('/run/systemd/system')
}

/** 本节点理解的载荷版本（回执里带上，hub 据此判断节点是否懂 v2）。 */
export const SUPPORTED_SCHEMA = 2

/** fork.54/55 留下的状态（有 ownedEntries、没有 adoptedEntries）+ 已存在的 adopted-<id>.yml 备份文件 = 早已接管过。 */
function legacyAdopted(syncState, bakDir, id) {
  if (Array.isArray(syncState.adoptedEntries) || !Array.isArray(syncState.ownedEntries)) return false
  try { return statSync(join(bakDir, `adopted-${id}.yml`)).isFile() } catch { return false }
}

/**
 * 主入口：处理 hub/config-push 帧。
 * E2E 校验由 transport.checkE2EGate 在分发前单点负责，此处不再重复。
 *
 * @param {object} opts
 * @param {any} opts.data 帧载荷
 * @param {string} opts.dshHome DSH home 目录（如 /root/.dsh）
 * @param {string} opts.profileDir profile 目录（如 /root/.dsh/profiles/web）
 * @param {function} [opts.send] 发送回执的函数 (type, data) => void
 * @param {function} [opts.logger] 日志函数 (level, msg, extra) => void
 * @param {function} [opts._restartFn] 重启函数（仅测试注入，生产不传）
 * @param {boolean} [opts._systemd] 强制「是否 systemd」（仅测试注入；缺省：注入了 _restartFn 视为 true，否则探测本机）
 * @param {function} [opts._afterWrite] 每次写盘后的钩子 (kind, path)（仅测试注入：模拟落盘后文件被截断）
 * @param {function} [opts.confirmLive] 可选的运行时验证；提供时调用方须 await 结果。
 * @returns {object | Promise<object>} { ok: boolean, appliedRevision?: number, error?: string, rollbackRevision?: number, shouldRestart?: boolean }
 */
export function handleConfigPush({
  data,
  dshHome,
  profileDir,
  send,
  logger,
  _restartFn,
  _afterWrite,
  localFallbacks,
  confirmLive,
  _systemd,
}) {
  const log = logger || (() => {})
  const ack = (result) => { send?.('hub/config-ack', { ...result, schema: SUPPORTED_SCHEMA }); return result }

  // 1. revision 校验
  const revision = data?.revision
  if (!Number.isInteger(revision)) return ack({ ok: false, error: 'invalid-revision' })

  // 读取已应用的 revision
  const syncStatePath = join(dshHome, 'config-sync.json')
  const syncState = readJson(syncStatePath) || {}
  const appliedRevision = syncState.appliedRevision ?? 0

  // stale revision → 静默丢弃，不回执（只有完全相同的内容哈希才算已应用）
  if (revision === appliedRevision) {
    log('warn', 'config-sync: stale revision discarded', { revision, appliedRevision })
    return { ok: true, appliedRevision, stale: true }
  }

  // 2. 提取并校验 payload。plugins[] 只在 schema:2 下生效；校验失败在碰任何文件之前返回。
  const providers = Array.isArray(data.providers) ? data.providers : []
  const credPath = join(dshHome, '.credentials.yaml')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const bakDir = join(dshHome, 'config-sync.bak')

  let plugins = []
  if (data.schema === 2) {
    try {
      plugins = validatePlugins(data.plugins)
      const fallback = plugins.find(p => p.entryId === 'llm-fallbacks')
      if (fallback) fallback.config = withLocalRoles(fallback.config, localFallbacks)
    } catch (err) {
      const code = err instanceof ConfigSyncError ? err.code : 'plugin-config-invalid'
      log('warn', 'config-sync: plugins rejected', { revision, code, path: err?.path ?? '' })
      return ack({ ok: false, error: code, ...(err?.path ? { path: err.path } : {}), rollbackRevision: appliedRevision })
    }
  } else if (Array.isArray(data.plugins) && data.plugins.length > 0) {
    log('warn', 'config-sync: plugins ignored (payload is not schema 2)', { revision, count: data.plugins.length })
  }

  // 3. 写盘前快照（记住文件原本在不在：回滚时「原本没有」要删掉，而不是留下新写的）
  const had = { cred: existsSync(credPath), patch: existsSync(patchPath) }
  try {
    if (!existsSync(bakDir)) mkdirSync(bakDir, { recursive: true, mode: 0o700 })
    if (had.cred) { const f = join(bakDir, '.credentials.yaml.bak'); copyFileSync(credPath, f); chmodSync(f, 0o600) }
    if (had.patch) copyFileSync(patchPath, join(bakDir, 'cordis.patch.yml.bak'))
  } catch (err) {
    return ack({ ok: false, error: 'snapshot-failed: ' + sanitizeError(err), rollbackRevision: appliedRevision })
  }

  // 4. 计算合并内容（全部在内存里；任何一步抛错都还没动文件）
  let newCredsContent
  let newPatchContent
  let expectedProviders
  const payloadRefs = Object.create(null)
  let removedRefs
  let ownedRefs
  const ownedEntries = []
  const adoptedEntries = []
  const adoptedStill = []
  const adoptedTexts = {}
  try {
    // 构建 ref 映射：providers 的 apiKeyEnv + 插件的 credentialRefs
    for (const p of providers) {
      if (p.apiKey && typeof p.apiKey === 'string') {
        const refName = p.apiKeyEnv || p.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_') + '_API_KEY'
        payloadRefs[refName] = p.apiKey
      }
    }
    for (const plugin of plugins) {
      for (const { ref, apiKey } of plugin.creds) {
        if (Object.hasOwn(payloadRefs, ref) && payloadRefs[ref] !== apiKey) throw new ConfigSyncError('plugin-config-invalid', 'credentialRefs.conflict')
        payloadRefs[ref] = apiKey
      }
    }

    // 所有权：只有「同步写入的」ref 才能被同步删除。
    const ownedOld = (Array.isArray(syncState.ownedRefs) ? syncState.ownedRefs : []).filter((r) => typeof r === 'string' && REF_NAME.test(r))
    const existingRefs = existsSync(credPath) ? readRefsFromText(readFileSync(credPath, 'utf-8')) : {}
    removedRefs = ownedOld.filter((r) => !Object.hasOwn(payloadRefs, r))
    // 节点上本来就有、且不是同步写的 ref：被覆盖值，但仍归节点（撤销时不删）。
    ownedRefs = [...new Set([
      ...ownedOld.filter((r) => Object.hasOwn(payloadRefs, r)),
      ...Object.keys(payloadRefs).filter((r) => !Object.hasOwn(existingRefs, r) || ownedOld.includes(r)),
    ])].sort()

    // 条目的所有权与 ref 同一条规则：只有「同步新建的」条目才归同步，撤销时才删。
    // 节点上本来就有（手写）的同 id 条目：首次推送会被主控内容替换，但仍归节点——撤销时不删，
    // 首次接管前的原文另存一份（adopted-<id>.yml），回执 adoptedEntries 告诉 hub / 界面发生了接管。
    // 已接管的 id 记进状态文件 adoptedEntries：后续推送不再当「手写」重新接管（否则备份会被主控上次推下去的内容覆盖）。
    // llm-pi-ai 条目走同一套规则；载荷没有 provider 时不写它，撤销后它若是我们建的就删，若只剩空壳也删，其余不动。
    const list = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string')
    const ownedEntriesOld = list(syncState.ownedEntries)
    const adoptedOld = list(syncState.adoptedEntries)
    // fork.54/55 的状态文件没有 adoptedEntries：当时 llm-pi-ai 一律由同步写入，视为同步所有。
    if (!Array.isArray(syncState.adoptedEntries) && !ownedEntriesOld.includes(PI_ENTRY) && (syncState.lastPayload?.providers?.length ?? 0) > 0) ownedEntriesOld.push(PI_ENTRY)
    const entryIds = plugins.map((p) => p.entryId)
    const writePi = providers.length > 0
    const wanted = [...(writePi ? [PI_ENTRY] : []), ...entryIds]
    const patchBefore = had.patch ? readFileSync(patchPath, 'utf-8') : ''
    const removeEntries = ownedEntriesOld.filter((id) => !wanted.includes(id))
    if (!writePi && !removeEntries.includes(PI_ENTRY)) {
      const piRange = findEntryRange(patchBefore, PI_ENTRY)
      if (piRange && isEmptyProvidersShell(piRange.lines.slice(piRange.start, piRange.end).join('\n'))) removeEntries.push(PI_ENTRY)
    }
    for (const id of wanted) {
      if (ownedEntriesOld.includes(id)) { ownedEntries.push(id); continue }
      const range = findEntryRange(patchBefore, id)
      if (!range) { ownedEntries.push(id); continue }
      if (adoptedOld.includes(id)) { adoptedStill.push(id); continue }
      // fork.54/55 的状态文件没有 adoptedEntries，但 fork.55 接管时已经存过 adopted-<id>.yml：
      // 这是同一次接管，不是新的——不再存 -r<revision> 备份、不再回执 adoptedEntries，只把它记成「已接管」。
      if (legacyAdopted(syncState, bakDir, id)) { adoptedStill.push(id); continue }
      adoptedEntries.push(id)
      adoptedStill.push(id)
      adoptedTexts[id] = range.lines.slice(range.start, range.end).join('\n') + '\n'
    }

    newCredsContent = mergeCredentials(credPath, payloadRefs, removedRefs)
    const credProblem = checkCredentialsText(newCredsContent, payloadRefs, removedRefs)
    if (credProblem) throw new ConfigSyncError(credProblem)

    const before = had.patch ? readFileSync(patchPath, 'utf-8') : ''
    expectedProviders = piProviders(data)
    newPatchContent = mergePatch(patchPath, data, { plugins, removeEntries, writePi, providers: expectedProviders })
    const expected = Object.fromEntries(plugins.map((p) => [p.entryId, buildPluginEntry(p)]))
    const patchProblem = checkMergedPatch(before, newPatchContent, [PI_ENTRY, ...entryIds, ...removeEntries], { ...expected })
    if (patchProblem) throw new ConfigSyncError(patchProblem)
  } catch (err) {
    const code = err instanceof ConfigSyncError ? err.code : 'merge-failed: ' + sanitizeError(err)
    return ack({ ok: false, error: code, ...(err?.path ? { path: err.path } : {}), rollbackRevision: appliedRevision })
  }

  // 5. 先落盘 revision（在写文件之前，这样即使重启在中途发生也不会再被推一遍）。保留状态文件里的其它字段。
  try {
    atomicWrite(syncStatePath, JSON.stringify({ ...syncState, appliedRevision: revision }, null, 2) + '\n')
    chmodSync(syncStatePath, 0o600)
  } catch (err) {
    return ack({ ok: false, error: 'revision-persist-failed: ' + sanitizeError(err), rollbackRevision: appliedRevision })
  }

  const fail = (error) => {
    rollback({ bakDir, credPath, patchPath, syncStatePath, syncState, had, log })
    return ack({ ok: false, error, rollbackRevision: appliedRevision })
  }

  // 接管了节点手写的条目：原文先另存（0600，不在 patch 里），存不下就整次回滚——不能一边覆盖一边没留底。
  try {
    for (const [id, text] of Object.entries(adoptedTexts)) {
      // 绝不覆盖已有的接管备份（主控撤销后再次接管同一个 id 时，条目里是主控上次推的内容，不是手写原文）。
      let f = join(bakDir, `adopted-${id}.yml`)
      if (existsSync(f)) f = join(bakDir, `adopted-${id}-r${revision}.yml`)
      writeFileSync(f, text, { encoding: 'utf-8', mode: 0o600 })
      chmodSync(f, 0o600)
    }
  } catch (err) {
    return fail('adopted-backup-failed: ' + sanitizeError(err))
  }

  // 6. 写 credentials.yaml（合并写，0600），再回读核对
  try {
    atomicWriteSecure(credPath, newCredsContent)
    _afterWrite?.('credentials', credPath)
    if (readFileSync(credPath, 'utf-8') !== newCredsContent) return fail('credentials-verify-failed')
  } catch (err) {
    return fail('credentials-write-failed: ' + sanitizeError(err))
  }

  // 7. 写 cordis.patch.yml（合并写），再回读核对
  try {
    atomicWrite(patchPath, newPatchContent)
    _afterWrite?.('patch', patchPath)
    if (readFileSync(patchPath, 'utf-8') !== newPatchContent) return fail('patch-verify-failed')
  } catch (err) {
    return fail('patch-write-failed: ' + sanitizeError(err))
  }

  // 8. 是否需要重启：provider 指纹或插件指纹变了，或撤销了 ref。
  const oldFingerprints = extractProviderFingerprints(syncState.lastPayload || {}, true)
  const newFingerprints = extractProviderFingerprints(data)
  const oldPluginFp = extractPluginFingerprints(syncState.lastPayload?.plugins)
  const newPluginFp = extractPluginFingerprints(plugins)
  const legacy = isLegacyState(syncState)
  const needsReload = legacy || !sameFingerprints(oldFingerprints, newFingerprints) || !sameFingerprints(oldPluginFp, newPluginFp) || removedRefs.length > 0
  if (legacy) {
    log('warn', 'config-sync: restart due to legacy-fingerprint (old state file missing schema:2)')
  }

  // 9. 每次成功应用都写 lastPayload（无论是否重启），避免切回去时误重启；同时记所有权。
  try {
    const keyDigest = (p) => p.apiKey ? sha16(p.apiKey) : ''
    atomicWrite(syncStatePath, JSON.stringify({
      schema: 2,
      appliedRevision: revision,
      lastPayload: {
        ...(typeof data.defaultModel === 'string' && data.defaultModel ? { defaultModel: data.defaultModel } : {}),
        providers: data.providers?.map(p => ({ id: p.id, baseURL: p.baseURL || '', apiKeyEnv: p.apiKeyEnv || '', keyDigest: keyDigest(p), modelsDigest: providerModelsDigest(p.models, p) })),
        plugins: pluginDigests(plugins),
      },
      ownedRefs,
      ownedEntries: [...ownedEntries].sort(),
      adoptedEntries: [...adoptedStill].sort(),
    }, null, 2) + '\n')
    chmodSync(syncStatePath, 0o600)
  } catch { return fail('sync-state-write-failed') }

  // DSH may hot-load the atomic patch. A file write alone is not a live
  // confirmation. Keep the synchronous contract for callers without a probe.
  const revoked = removedRefs.length > 0 ||
    (Array.isArray(syncState.ownedEntries) && syncState.ownedEntries.some(id => !ownedEntries.includes(id)))
  if (needsReload && !legacy && !revoked && confirmLive) {
    return Promise.resolve().then(() => confirmLive({ providers: expectedProviders, plugins, refs: payloadRefs }))
      .then(live => finish(live !== true), () => finish(true))
  }
  return finish(needsReload)

  function finish(shouldRestart) {
    // 10. 回执 ok:true。需要重启时带 restartMode：systemd → 节点自己重启；其它（macOS / Windows / 容器）→ 'manual'，
    //     界面提示「请重启节点 DSH」，节点不去 spawn 一个不存在的 systemctl。
    const systemd = typeof _systemd === 'boolean' ? _systemd : (typeof _restartFn === 'function' ? true : systemdAvailable())
    const result = ack({
      ok: true, appliedRevision: revision, shouldRestart,
      ...(shouldRestart ? { restartMode: systemd ? 'systemd' : 'manual' } : {}),
      ...(adoptedEntries.length > 0 ? { adoptedEntries: [...adoptedEntries] } : {}),
    })

    // 11. 回执后延迟 ≥300ms 再重启（只在 systemd 下）
    if (shouldRestart && systemd) {
      const restartFn = typeof _restartFn === 'function' ? _restartFn : scheduleRestart
      restartFn(300, log)
    } else if (shouldRestart) {
      log('warn', 'config-sync: restart needed but this node is not under systemd; restart the node DSH manually')
    }

    // 日志只记 id 与数量，绝不带 key / baseURL。
    log('info', 'config-sync: applied', {
      revision, shouldRestart, providerCount: newFingerprints.length,
      pluginIds: plugins.map((p) => p.entryId), removedRefCount: removedRefs.length, adoptedEntryCount: adoptedEntries.length,
    })
    return result
  }
}

/**
 * 从快照恢复文件并回滚 revision。快照里没有的（写之前文件不存在）就删掉新写的；
 * 状态文件整体还原（保留 lastPayload / ownedRefs，否则回滚后下一次推送会被当成「旧格式」多重启一次）。
 */
function rollback({ bakDir, credPath, patchPath, syncStatePath, syncState, had, log }) {
  try {
    const credBak = join(bakDir, '.credentials.yaml.bak')
    const patchBak = join(bakDir, 'cordis.patch.yml.bak')
    if (had.cred) { copyFileSync(credBak, credPath); chmodSync(credPath, 0o600) } else if (existsSync(credPath)) unlinkSync(credPath)
    if (had.patch) copyFileSync(patchBak, patchPath); else if (existsSync(patchPath)) unlinkSync(patchPath)
    atomicWrite(syncStatePath, JSON.stringify(syncState, null, 2) + '\n')
    chmodSync(syncStatePath, 0o600)
    log('warn', 'config-sync: rollback completed', { rollbackRevision: syncState.appliedRevision ?? 0 })
  } catch (err) {
    log('error', 'config-sync: rollback failed', { error: sanitizeError(err) })
  }
}

/**
 * 节点重连后发送 config-sync-request。
 * @param {object} opts
 * @param {string} opts.dshHome DSH home 目录
 * @param {function} opts.send 发送函数 (type, data) => void
 * @param {function} [opts.logger]
 */
export function sendConfigSyncRequest({ dshHome, send, logger }) {
  const log = logger || (() => {})
  const syncStatePath = join(dshHome, 'config-sync.json')
  const syncState = readJson(syncStatePath) || {}
  const appliedRevision = syncState.appliedRevision ?? 0
  try {
    send('hub/config-sync-request', { appliedRevision })
    log('info', 'config-sync: sync-request sent', { appliedRevision })
  } catch (err) {
    log('warn', 'config-sync: sync-request failed', { error: sanitizeError(err) })
  }
}

/**
 * hub 侧：处理节点发来的 config-sync-request。
 * 如果节点 revision < 主控 currentRevision，推全量。
 *
 * @param {object} opts
 * @param {any} opts.data 帧载荷 { appliedRevision }
 * @param {number} opts.currentRevision 主控当前 revision
 * @param {function} opts.getPayload 获取全量 payload 的函数
 * @param {function} opts.sendPush 向节点推送的函数 (nodeId, payload) => void
 * @param {string} opts.nodeId 节点 ID
 * @param {function} [opts.logger]
 */
export function handleConfigSyncRequest({
  data,
  currentRevision,
  getPayload,
  sendPush,
  nodeId,
  logger,
}) {
  const log = logger || (() => {})
  const nodeRevision = data?.appliedRevision ?? 0

  if (nodeRevision === currentRevision) {
    log('info', 'config-sync: node already up-to-date', { nodeId, nodeRevision, currentRevision })
    return { ok: true, skipped: true }
  }

  // 推全量
  try {
    const payload = getPayload()
    if (!payload) {
      log('warn', 'config-sync: no payload available', { nodeId })
      return { ok: false, error: 'no-payload' }
    }
    payload.revision = currentRevision
    sendPush(nodeId, payload)
    log('info', 'config-sync: push sent on sync-request', { nodeId, revision: currentRevision })
    return { ok: true, pushed: true }
  } catch (err) {
    log('error', 'config-sync: push failed', { nodeId, error: sanitizeError(err) })
    return { ok: false, error: sanitizeError(err) }
  }
}

