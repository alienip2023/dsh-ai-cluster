// Reliable link (W0, DESIGN-work-model.md §8): exactly-once delivery of chosen frames over one hop (hub ↔ node).
//
// A message is written to disk before it is sent and kept until the other side acks it; it is sent again when the
// other side becomes ready (connected, E2E up) and on a backoff while it stays unacked. The receiver remembers every
// message id it handled (7 days), so a resend is acked again and never handled twice. A handler that throws is not
// acked: the sender sends again later.
//
// Store-and-forward on the hub: a node posts with `to: <nodeId>`; the hub keeps it as its own outgoing message to that
// node, acks the sender, and delivers it when that node is ready — however long that takes. No clock runs meanwhile.
//
// Direct node ↔ node (AC 0.4.40): a node may post to another node by its id. `route(entry, at)` then picks the way for
// each send: that node over a direct link, or the hub (which forwards it, same id). The receiver handles an id once
// whichever way it came, and an ack from either way settles it. Only the hub may name another sender (`from`).
//
// Pure apart from the injected `send`, `ready`, `deliver` and the store file, so it runs in tests without a network.
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const REL_FRAME = 'rel/frame'
export const REL_ACK = 'rel/ack'
const DAY = 24 * 60 * 60 * 1000

/**
 * @param {object} o
 * @param {string} o.self              this side's name on the link: 'hub' or the node's id
 * @param {string} [o.file]            where unacked and seen ids are kept (absent: memory only, for tests)
 * @param {(peer: string, type: string, data: object) => boolean} o.send   raw send of a rel/* frame to a peer
 * @param {(peer: string) => boolean} o.ready   the peer can take a sealed frame now
 * @param {(msg: {type: string, data: object, from: string, rid: string}) => any} o.deliver   hand an inner message over (may throw / reject)
 * @param {(type: string) => boolean} [o.accepts]   inner types this side handles or forwards
 * @param {(entry: object, at: number, earlier: object[]) => string|null} [o.route]   the peer to send `entry` through now
 *        (null: wait); `earlier`: what is still unacked for the same peer and was posted before it, oldest first
 */
export function createReliableLink({ self, file, send, ready, deliver, accepts = () => true, route, routeSummary, now = Date.now, log = () => {},
  minRetryMs = 10_000, maxRetryMs = 120_000, seenTtlMs = 7 * DAY, seenMax = 20_000 } = {}) {
  let storeAvailable = true
  let writeFailures = 0
  const store = load()
  // An early lower bound is safe (at worst one extra scan after a failed
  // checkpoint). Rebuild lazily on the first tick after a restart.
  let seenSize = Object.keys(store.seen).length
  let oldestSeen = seenSize ? -Infinity : Infinity
  // Route decisions only need counts about earlier outstanding messages per peer.
  // Keep these counters incremental so each enqueue is O(1), not O(queue length).
  // Only direct links can limit reconnect replay to the destination. A routed
  // link may need to send other destinations' outstanding work via the hub.
  const byPeer = new Map()
  const entriesOf = peer => [...(byPeer.get(peer) ?? [])]
  const routeTotals = new Map()
  const indexedRouteState = new WeakMap()
  const routeFlagsOf = entry => ({ untried: (entry.tries ?? 0) === 0, viaHub: (entry.vias ?? []).includes('hub') })
  function indexEntry(entry) {
    if (!entry || typeof entry !== 'object' || indexedRouteState.has(entry)) return
    if (!byPeer.has(entry.peer)) byPeer.set(entry.peer, new Set())
    byPeer.get(entry.peer).add(entry)
    const flags = routeFlagsOf(entry)
    indexedRouteState.set(entry, flags)
    const total = routeTotals.get(entry.peer) ?? { count: 0, untried: 0, viaHub: 0 }
    total.count++
    if (flags.untried) total.untried++
    if (flags.viaHub) total.viaHub++
    routeTotals.set(entry.peer, total)
  }
  function unindexEntry(entry) {
    const flags = indexedRouteState.get(entry)
    if (!flags) return
    indexedRouteState.delete(entry)
    const entries = byPeer.get(entry.peer)
    entries.delete(entry)
    if (!entries.size) byPeer.delete(entry.peer)
    const total = routeTotals.get(entry.peer)
    if (!total) return
    total.count--
    if (flags.untried) total.untried--
    if (flags.viaHub) total.viaHub--
    if (total.count === 0) routeTotals.delete(entry.peer)
  }
  for (const entry of Object.values(store.out)) indexEntry(entry)
  const summaryOf = summary => summary ?? { count: 0, untried: 0, viaHub: 0 }
  const addToSummary = (map, entry) => {
    const summary = map.get(entry.peer) ?? { count: 0, untried: 0, viaHub: 0 }
    const flags = routeFlagsOf(entry)
    summary.count++
    if (flags.untried) summary.untried++
    if (flags.viaHub) summary.viaHub++
    map.set(entry.peer, summary)
  }
  let saving = false
  let dirty = false
  const inFlight = new Set()   // rids being handed to `deliver` right now (a resend meanwhile is not handled twice)
  const pendingReceipts = new Map() // handled here, but the receipt still needs to reach disk

  function load() {
    if (!file) return { out: Object.create(null), seen: Object.create(null) }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
      if (!object(parsed?.out) || !object(parsed?.seen)) throw new Error('invalid reliable store')
      return { out: Object.assign(Object.create(null), parsed.out), seen: Object.assign(Object.create(null), parsed.seen) }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        storeAvailable = false
        log('warn', 'reliable link store unavailable; original preserved', { code: error?.code ?? 'invalid-store' })
      }
      return { out: Object.create(null), seen: Object.create(null) }
    }
  }
  // Sending/retrying and retiring ACKs change only out. Reuse the encoded
  // receipt tail between these writes, not the outgoing jobs or their data.
  // Bound retained native memory independently of the ID length.
  let receiptTail
  function writeCheckpoint(temp) {
    if (seenSize < 1024) {
      writeFileSync(temp, JSON.stringify(store), { mode: 0o600 })
      return
    }
    const head = '{"out":' + JSON.stringify(store.out) + ',"seen":'
    const tail = receiptTail ?? Buffer.from(JSON.stringify(store.seen) + '}')
    if (tail.length <= 2 * 1024 * 1024) receiptTail = tail
    const fd = openSync(temp, 'w', 0o600)
    try {
      writeFileSync(fd, head)
      writeFileSync(fd, tail)
    } finally {
      closeSync(fd)
    }
  }

  // Written synchronously and atomically before a message leaves or an ack goes back: a crash right after never loses
  // what was promised. Coalesced only within one tick of the event loop.
  function persist(required = false) {
    if (!file) return
    dirty = true
    if (saving) return
    saving = true
    try {
      while (dirty) {
        dirty = false
        mkdirSync(dirname(file), { recursive: true })
        const temp = `${file}.${process.pid}.tmp`
        writeCheckpoint(temp)
        renameSync(temp, file)
      }
    } catch (error) {
      writeFailures++
      // A later peerReady can retry a failed checkpoint even with no pending sends.
      dirty = true
      log('warn', 'reliable link store not written', { error: String(error?.message ?? error) })
      if (required) throw error
    } finally {
      saving = false
    }
  }

  // A received ACK retires an already durable outgoing frame. Share one
  // checkpoint per event-loop turn. A crash before it can only replay the
  // same rid, which the receiver durably recorded before sending the ACK.
  // Synchronous sends retain their write barrier. Awaitable sends and inbound
  // receipts share a durable checkpoint before transmission or acknowledgement.
  const pendingPosts = new Map()
  let durableBatch
  function flushDurable() {
    const batch = durableBatch
    if (!batch) return
    durableBatch = undefined
    clearImmediate(batch.handle)
    const posts = new Map(pendingPosts)
    try {
      persist(true)
    } catch (error) {
      for (const [rid, job] of posts) {
        pendingPosts.delete(rid)
        if (store.out[rid] === job.entry) {
          delete store.out[rid]
          unindexEntry(job.entry)
        }
        job.reject(error)
      }
      batch.reject(error)
      return
    }
    for (const rid of posts.keys()) pendingPosts.delete(rid)
    // One FIFO pass serves the entire batch, including routed traffic. The
    // durable snapshot above contains every entry before any frame can leave.
    const earlierByPeer = new Map()
    let transmitted = false
    // A receipt-only checkpoint has no sends. Direct batches need only their
    // new entries, in admission order, regardless of other offline backlogs.
    const outgoing = !posts.size ? [] : routeSummary || route
      ? Object.values(store.out)
      : Array.from(posts.values(), job => job.entry)
    for (const entry of outgoing) {
      if (posts.has(entry.rid)) {
        const via = viaOf(entry, now(), earlierByPeer.get(entry.peer))
        if (via !== null) { transmit(entry, via); transmitted = true }
      }
      if (routeSummary) addToSummary(earlierByPeer, entry)
    }
    // Retry metadata may share the ACK checkpoint. The payload is already
    // durable and a restart can safely replay its unchanged message id.
    if (transmitted) void checkpointAck()
    for (const [rid, job] of posts) job.resolve(rid)
    batch.resolve()
  }
  function checkpointDurable() {
    if (!file) return
    dirty = true
    if (!durableBatch) {
      const { promise, resolve, reject } = Promise.withResolvers()
      durableBatch = { promise, resolve, reject, handle: setImmediate(flushDurable) }
    }
    return durableBatch.promise
  }

  let ackBatch
  function flush() {
    flushDurable()
    const batch = ackBatch
    ackBatch = undefined
    if (batch) clearImmediate(batch.handle)
    if (dirty) persist()
    batch?.resolve()
  }
  function checkpointAck() {
    if (!file) return
    dirty = true
    if (!ackBatch) {
      const { promise, resolve } = Promise.withResolvers()
      ackBatch = { promise, resolve, handle: setImmediate(flush) }
    }
    return ackBatch.promise
  }

  // Which peer `entry` goes through now; null while there is none (no clock runs then).
  function viaOf(entry, at, earlierSummary) {
    if (pendingPosts.has(entry.rid)) return null
    if (routeSummary) {
      try { return routeSummary(entry, at, summaryOf(earlierSummary)) ?? null } catch { return null }
    }
    if (route) {
      const earlier = []
      for (const other of Object.values(store.out)) {
        if (other === entry) break
        if (other.peer === entry.peer) earlier.push(other)
      }
      try { return route(entry, at, earlier) ?? null } catch { return null }
    }
    return ready(entry.peer) === true ? entry.peer : null
  }

  function transmit(entry, via, at = now()) {
    const before = indexedRouteState.get(entry)
    entry.tries = (entry.tries ?? 0) + 1
    entry.lastTry = at
    entry.next = at + Math.min(maxRetryMs, minRetryMs * 2 ** Math.min(entry.tries - 1, 10))
    if (via !== entry.peer && !(entry.vias ?? []).includes(via)) entry.vias = [...(entry.vias ?? []), via]
    // A retry must not move the entry to the end of its peer's FIFO.
    const flags = routeFlagsOf(entry)
    const total = routeTotals.get(entry.peer)
    if (before.untried) total.untried--
    if (!before.viaHub && flags.viaHub) total.viaHub++
    indexedRouteState.set(entry, flags)
    let sent = false
    try {
      sent = send(via, REL_FRAME, frameOf(entry, via)) === true
    } catch (error) {
      log('warn', 'reliable link send failed', { peer: via, rid: entry.rid, error: String(error?.message ?? error) })
    }
    return sent
  }
  // Through the hub to another node, the frame names that node (`to`); straight to it, it names nobody.
  const frameOf = (entry, via = entry.peer) => {
    const to = entry.to ?? (via !== entry.peer ? entry.peer : undefined)
    return { rid: entry.rid, type: entry.type, data: entry.data, ...(to ? { to } : {}), ...(entry.from ? { from: entry.from } : {}) }
  }

  function validateRoute(rid, peer, type, to, from) {
    if (typeof rid !== 'string' || !rid || rid.includes('\0')) throw new TypeError('reliable link: invalid rid')
    const entry = store.out[rid]
    if (entry && (entry.peer !== peer || entry.type !== type || (entry.to || '') !== (to || '') || (entry.from || '') !== (from || ''))) {
      throw new Error('reliable link: rid belongs to another route')
    }
  }

  /** Send one message to `peer`, exactly once. `to`: final node when a node sends through the hub. Returns its id. */
  function post(peer, type, data, { to, from, rid = randomUUID() } = {}) {
    if (!storeAvailable) throw new Error('reliable link store unavailable')
    if (typeof peer !== 'string' || peer === '') throw new TypeError('reliable link: peer required')
    if (typeof type !== 'string' || type === '') throw new TypeError('reliable link: type required')
    validateRoute(rid, peer, type, to, from)
    if (pendingPosts.size) flushDurable()
    if (Object.hasOwn(store.out, rid)) {
      if (pendingPosts.has(rid)) persist(true)
      return rid
    }
    const total = routeTotals.get(peer)
    const earlierSummary = total ? { ...total } : undefined
    const entry = { rid, peer, type, data: data ?? {}, at: now(), tries: 0, ...(to ? { to } : {}), ...(from ? { from } : {}) }
    store.out[rid] = entry
    indexEntry(entry)
    try {
      persist(true)
    } catch (error) {
      delete store.out[rid]
      unindexEntry(entry)
      throw error
    }
    const at = now()
    const via = viaOf(entry, at, earlierSummary)
    if (via !== null) { transmit(entry, via, at); persist() }
    return rid
  }

  /** Awaitable admission batches a burst without weakening the synchronous API. */
  function postAsync(peer, type, data, { to, from, rid = randomUUID() } = {}) {
    if (!file) return Promise.resolve().then(() => post(peer, type, data, { to, from, rid }))
    if (!storeAvailable) return Promise.reject(new Error('reliable link store unavailable'))
    if (typeof peer !== 'string' || peer === '') return Promise.reject(new TypeError('reliable link: peer required'))
    if (typeof type !== 'string' || type === '') return Promise.reject(new TypeError('reliable link: type required'))
    try { validateRoute(rid, peer, type, to, from) } catch (error) { return Promise.reject(error) }
    if (pendingPosts.has(rid)) return pendingPosts.get(rid).promise
    if (Object.hasOwn(store.out, rid)) return Promise.resolve(rid)
    const entry = { rid, peer, type, data: data ?? {}, at: now(), tries: 0, ...(to ? { to } : {}), ...(from ? { from } : {}) }
    store.out[rid] = entry
    indexEntry(entry)
    const job = { ...Promise.withResolvers(), entry }
    pendingPosts.set(rid, job)
    // The job carries the caller's failure. Receivers use the checkpoint
    // rejection directly, while admission callers observe their own promise.
    void checkpointDurable().catch(() => {})
    return job.promise
  }

  async function markSeen(rid) {
    receiptTail = undefined
    store.seen[rid] = now()
    seenSize++
    oldestSeen = Math.min(oldestSeen, store.seen[rid])
    try { await checkpointDurable() } catch (error) {
      receiptTail = undefined
      delete store.seen[rid]
      seenSize--
      throw error
    }
  }

  function ack(peer, rid) {
    try { send(peer, REL_ACK, { rid }) } catch { /* the sender sends again; it is acked then */ }
  }

  /** A rel/frame or rel/ack from `peer` (the link's own fact of who sent it). */
  async function receive(peer, type, data) {
    if (!storeAvailable) return 'failed'
    if (type === REL_ACK) {
      const rid = data?.rid
      const entry = typeof rid === 'string' ? store.out[rid] : undefined
      // Even after admission, an offline recipient cannot have received
      // a frame we have never tried to send. Keep it for reconnect replay.
      if (entry?.tries > 0 && !pendingPosts.has(rid) && (entry.peer === peer || (entry.vias ?? []).includes(peer))) {
        unindexEntry(entry)
        delete store.out[rid]
        await checkpointAck()
      }
      return 'acked'
    }
    if (type !== REL_FRAME) return 'ignored'
    const rid = data?.rid
    if (typeof rid !== 'string' || rid === '' || typeof data?.type !== 'string') return 'invalid'
    // Only the hub forwards; the sender of a forwarded message is the node it came from, never what the frame says.
    const forward = self === 'hub' && typeof data.to === 'string' && data.to !== '' && data.to !== 'hub'
    // A node takes the sender named in a frame from the hub only; a frame straight from a node is from that node.
    const from = self === 'hub' ? peer : (peer === 'hub' && typeof data.from === 'string' && data.from !== '' ? data.from : peer)
    if (rid.includes('\0')) return 'invalid'
    // Namespace by the authenticated origin, not the last hop. Old checkpoints
    // have unqualified ids: honour those until they age out, never write new ones.
    const key = '\0' + JSON.stringify([from, rid])
    if (inFlight.has(key)) return 'in-flight'
    if (Object.hasOwn(store.seen, key) || Object.hasOwn(store.seen, rid)) { ack(peer, rid); return 'duplicate' }
    // Do not accumulate unbounded side effects while the receipt disk is
    // blocked. Existing ids must still be able to retry their checkpoint.
    if (!pendingReceipts.has(key) && pendingReceipts.size + inFlight.size >= 20_000) return 'failed'
    inFlight.add(key)
    try {
      let outcome = pendingReceipts.get(key)
      if (outcome === undefined) {
        if (!accepts(data.type)) {
          log('warn', 'reliable link: inner type not accepted', { peer, type: data.type })
          outcome = 'refused'
        } else if (forward) {
          await postAsync(data.to, data.type, data.data, { from, rid })
          outcome = 'forwarded'
        } else {
          await deliver({ type: data.type, data: data.data ?? {}, from, rid })
          outcome = 'delivered'
        }
      }
      pendingReceipts.delete(key)
      try {
        await markSeen(key)
      } catch (error) {
        pendingReceipts.set(key, outcome)
        throw error
      }
      ack(peer, rid)
      return outcome
    } catch (error) {
      log('warn', 'reliable link: delivery or receipt failed, not acked', { peer, rid, type: data.type, error: String(error?.message ?? error) })
      return 'failed'
    } finally {
      inFlight.delete(key)
    }
  }

  /** `peer` became ready (connected, E2E up): send everything it has not acked, now. */
  function peerReady(peer, failedTarget) {
    const at = now()
    let changed = false
    const routed = routeSummary || route
    const earlierByPeer = new Map()
    // A failed direct dial wakes only unsent work for that destination.
    // Do not replay unrelated hub traffic or bypass durable admission.
    const entries = failedTarget !== undefined ? entriesOf(failedTarget) : routed ? Object.values(store.out) : entriesOf(peer)
    for (const entry of entries) {
      if (!indexedRouteState.has(entry)) continue
      const via = viaOf(entry, at, earlierByPeer.get(entry.peer))
      if (via === peer && (failedTarget === undefined || !entry.tries)) {
        transmit(entry, via, at)
        changed = true
      }
      if (routeSummary) addToSummary(earlierByPeer, entry)
    }
    if (changed || dirty) persist()
  }

  /** Resend what is due; forget seen ids past their time. Call on a timer. */
  function tick() {
    const at = now()
    let changed = false
    const earlierByPeer = new Map()
    for (const entry of Object.values(store.out)) {
      if (!indexedRouteState.has(entry)) continue
      if ((entry.next ?? 0) <= at) {
        const via = viaOf(entry, at, earlierByPeer.get(entry.peer))
        if (via !== null) {
          transmit(entry, via, at)
          changed = true
        }
      }
      if (routeSummary) addToSummary(earlierByPeer, entry)
    }
    // Most ticks have nothing to expire. Avoid materializing 20k pairs on
    // every timer. Trim expired ids first so they don't count against capacity.
    if (seenSize > seenMax || at - oldestSeen > seenTtlMs) {
      receiptTail = undefined
      oldestSeen = Infinity
      const live = seenSize > seenMax ? [] : null
      for (const rid in store.seen) {
        const time = store.seen[rid]
        // Never evict a receipt before its checkpoint settles. Its rollback
        // still owns the count, and a slow handler mustn't block other expiry.
        if (inFlight.has(rid)) {
          oldestSeen = Math.min(oldestSeen, time)
          continue
        }
        if (!(at - time <= seenTtlMs)) {
          delete store.seen[rid]
          seenSize--
          changed = true
        } else if (live) live.push(rid)
        else oldestSeen = Math.min(oldestSeen, time)
      }
      if (live) {
        // Receipt keys have a non-numeric prefix: insertion order is
        // chronological unless the clock moved back or a legacy store was read.
        if (live.some((id, i) => i && store.seen[id] < store.seen[live[i - 1]])) {
          live.sort((a, b) => store.seen[a] - store.seen[b])
        }
        let i = 0
        while (seenSize > seenMax && i < live.length) {
          delete store.seen[live[i++]]
          seenSize--
          changed = true
        }
        if (i < live.length) oldestSeen = Math.min(oldestSeen, store.seen[live[i]])
      }
    }
    // A sender can disconnect permanently after a write failure. Recover
    // these receipts as one atomic batch even without another resend.
    if (pendingReceipts.size && !saving) {
      const retry = []
      for (const key of pendingReceipts.keys()) {
        if (inFlight.has(key)) continue
        retry.push(key)
        store.seen[key] = at
        seenSize++
      }
      if (retry.length) {
        receiptTail = undefined
        oldestSeen = Math.min(oldestSeen, at)
        try {
          persist(true)
          for (const key of retry) pendingReceipts.delete(key)
        } catch {
          receiptTail = undefined
          for (const key of retry) delete store.seen[key]
          seenSize -= retry.length
        }
        return
      }
    }
    if (changed) persist()
  }

  return {
    post, postAsync, receive, peerReady, tick, flush,
    pending: (peer) => (peer === undefined ? Object.values(store.out) : entriesOf(peer)).map(entry => ({ rid: entry.rid, peer: entry.peer, type: entry.type, to: entry.to, tries: entry.tries ?? 0, at: entry.at, ...(entry.vias ? { vias: [...entry.vias] } : {}) })),
    seenCount: () => seenSize,
    metrics() {
      let pending = 0
      let oldest = Infinity
      for (const entry of Object.values(store.out)) {
        pending++
        oldest = Math.min(oldest, entry.at)
      }
      return { storeAvailable, pending, oldestPendingMs: pending ? Math.max(0, now() - oldest) : 0, writeFailures }
    },
  }
}
