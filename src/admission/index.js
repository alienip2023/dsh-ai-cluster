import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decideAuthorization } from '../authz/decide.js'
import { createTicketStore, ticketIdOf, workKeyOf, TicketDenyCode, TicketErrorCode } from '../tickets/index.js'
import { bindWork } from '../tickets/identity.js'

export const ADMISSION_REJECTED = 'Dispatch request rejected.'
const RETRY_DELAYS_MS = [10, 25]
const closingByDirectory = new Map()
const storeCodes = new Set(Object.values(TicketErrorCode))
const storeCode = error => storeCodes.has(error?.code) ? error.code : TicketErrorCode.STORE_FAILED
const taskIdFor = ticketId => `t-${ticketId}`

/**
 * IdentityResolver.resolve({ entry, nodeId, exec? }) returns (possibly asynchronously)
 * { ok: true, work } or { ok: false, code: 'identity_unbound' | 'origin_unbound' }.
 * The host exec object is opaque. No host identity fields have been validated.
 */
const defaultResolver = Object.freeze({
  resolve: () => ({ ok: false, code: TicketDenyCode.IDENTITY_UNBOUND }),
})

export function createAdmission(config, {
  resolver = defaultResolver, openStore = createTicketStore, wait = delay, fsOps, now,
  decide = decideAuthorization, audit = () => {}, log = () => {},
} = {}) {
  if (config?.enabled !== true) return null
  const nodes = new Set(config.scope?.nodes ?? [])
  const inScope = nodeId => nodes.has(nodeId)
  const aliases = new Map(Object.entries(config.aliases ?? {}))
  const validAliases = [...nodes].every(nodeId => typeof aliases.get(nodeId) === 'string' &&
    /^[a-z][a-z0-9_.-]{0,63}$/.test(aliases.get(nodeId)))
  const sources = new Set(config.sources ?? [])
  const dir = typeof config.ledgerDir === 'string' && config.ledgerDir.trim() ? path.resolve(config.ledgerDir) : null
  const marks = new WeakMap()
  let store
  let unavailable = TicketErrorCode.LOCKED
  let disposed = false

  const reject = (entry, nodeId, reason) => {
    try { audit('admission.reject', { entry, nodeId, reason }) } catch { /* A failed audit sink cannot prevent rejection. */ }
    return { denied: true, hint: ADMISSION_REJECTED }
  }

  if (!validAliases) log('warn', 'Admission authorization unavailable: invalid target alias')
  const previousClose = closingByDirectory.get(dir)
  const ready = Promise.resolve(previousClose).then(async () => {
    if (nodes.size === 0 || !validAliases) return
    if (!dir) throw new Error('Admission ledger directory is required')
    for (let attempt = 0; !disposed; attempt++) {
      try {
        store = openStore({ dir, sources, fsOps, now })
        return
      } catch (error) {
        if (error?.code !== TicketErrorCode.LOCKED || attempt === RETRY_DELAYS_MS.length) throw error
        await wait(RETRY_DELAYS_MS[attempt])
      }
    }
  }).catch(error => {
    unavailable = storeCode(error)
    try { log('warn', 'Admission ledger unavailable', { reason: unavailable }) } catch { /* The unavailable state is still authoritative. */ }
  }).then(() => {
    const report = recoveryReport()
    if (report.unavailable) return
    const { inFlight, openWithoutExecutor, ended, interrupted } = report
    try {
      log('info', `admission recovery: inFlight=${inFlight.length} (${report.status}), interrupted=${interrupted} (includes not-dispatched: manual intervention, redispatch only via a new event ID), ended=${ended}`)
    } catch { /* A failed log sink must not abort recovery. */ }
    // Keep the admission audit stream empty until there is ledger state to report.
    if (inFlight.length || openWithoutExecutor.length || ended || interrupted) {
      try { audit('admission.recovery', { inFlight: inFlight.length, openWithoutExecutor: openWithoutExecutor.length, ended, interrupted }) } catch { /* A failed audit sink must not abort recovery. */ }
    }
  })

  function recoveryReport() {
    if (!store) return { unavailable: disposed ? TicketErrorCode.CLOSED : unavailable }
    try { return store.recoveryReport() } catch (error) { return { unavailable: storeCode(error) } }
  }

  function ticketView() {
    if (!store || disposed) return null
    try {
      return store.list()
        .filter(ticket => typeof ticket?.ticketId === 'string' && typeof ticket.state === 'string')
        .map(ticket => ({ ticketId: ticket.ticketId, state: ticket.state, hasExecutor: Boolean(ticket.executorRef) }))
    } catch {
      return null
    }
  }

  async function notDispatched(ticketId, nodeId) {
    try {
      await store.markInterrupted(ticketId, 'not-dispatched')
    } catch (error) {
      const reason = storeCode(error)
      try { audit('admission.interrupt_failed', { entry: 'tool', nodeId, reason }) } catch { /* The ticket remains available for recovery. */ }
      try { log('warn', 'admission.interrupt_failed: ticket left for recovery', { nodeId, reason }) } catch { /* A failed log sink cannot settle the ticket. */ }
      return
    }
    try { log('warn', 'ticket not dispatched; manual redispatch needs a new event ID', { nodeId }) } catch { /* The interruption is already recorded. */ }
  }

  async function onTaskTerminal({ taskId, status, reason }) {
    if (!store || typeof taskId !== 'string' || !taskId.startsWith('t-tk_')) return
    const ticketId = taskId.slice(2)
    try {
      const ticket = store.get(ticketId)
      if (ticket?.state !== 'open' || ticket.executorRef?.ref !== taskId) return
      if (status === 'interrupted') {
        await store.markInterrupted(ticketId, 'interrupted')
      } else if (status === 'rejected') {
        if (reason === 'approval-timeout' || reason === 'hub-cancel') {
          await store.markInterrupted(ticketId, reason)
        } else if (reason === 'approval-rejected') {
          await store.end(ticketId, { outcome: status, reason })
        }
      } else if (status === 'completed' || status === 'failed' || status === 'aborted') {
        await store.end(ticketId, { outcome: status })
      }
    } catch (error) {
      const fields = { taskId, status, reason: reason ?? storeCode(error) }
      try { audit('admission.terminal_failed', fields) } catch { /* The ticket remains available for recovery. */ }
      try { log('warn', 'admission.terminal_failed: ticket left for recovery', fields) } catch { /* A failed log sink cannot settle the ticket. */ }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    // Close immediately if open. A generation disposed during an earlier close must
    // preserve that close barrier for the next generation too.
    let closing
    try { closing = store ? store.close() : previousClose } catch (error) { closing = Promise.reject(error) }
    if (!closing) return
    const settled = Promise.resolve(closing).catch(error => {
      log('warn', 'Admission ledger close failed', { reason: storeCode(error) })
    }).finally(() => {
      if (closingByDirectory.get(dir) === settled) closingByDirectory.delete(dir)
    })
    closingByDirectory.set(dir, settled)
  }

  async function admit({ nodeId, exec }) {
    const deny = reason => reject('tool', nodeId, reason)
    if (!inScope(nodeId)) return deny('scope_required')
    if (exec?.signal?.aborted) return deny('request_cancelled')
    let binding
    try {
      const resolved = await resolver.resolve({ entry: 'tool', nodeId, exec })
      if (resolved?.ok !== true) return deny(resolved?.code === TicketDenyCode.ORIGIN_UNBOUND
        ? TicketDenyCode.ORIGIN_UNBOUND : TicketDenyCode.IDENTITY_UNBOUND)
      binding = bindWork(resolved.work, sources)
    } catch {
      return deny(TicketDenyCode.IDENTITY_UNBOUND)
    }
    if (binding.denied) return deny(binding.code)
    if (!validAliases) return deny('request_field_invalid')
    const authorization = decide({ action: 'dispatch', target: aliases.get(nodeId) }, config.policy)
    if (authorization.decision !== 'allow') return deny(authorization.reasonCode)
    if (exec?.signal?.aborted) return deny('request_cancelled')
    if (disposed || !store) return deny(disposed ? TicketErrorCode.CLOSED : unavailable)

    const ticketId = ticketIdOf(workKeyOf(binding.origin))
    const taskId = taskIdFor(ticketId)
    try {
      const accepted = await store.accept({ ...binding, executorRef: { kind: 'cluster-task', ref: taskId } })
      if (accepted.denied) return deny(accepted.code)
      if (accepted.duplicate) return { taskId, duplicate: true }
      if (disposed) {
        await notDispatched(ticketId, nodeId)
        return deny(TicketErrorCode.CLOSED)
      }
      let marked = false
      return {
        taskId,
        mark(spec) {
          if (marked) throw new Error(ADMISSION_REJECTED)
          marked = true
          marks.set(spec, { nodeId, taskId })
        },
        notDispatched: () => notDispatched(ticketId, nodeId),
      }
    } catch (error) {
      return deny(storeCode(error))
    }
  }

  function checkTaskAdmission({ nodeId, spec }, entry = 'registry') {
    if (!inScope(nodeId)) return
    const marked = marks.get(spec)
    if (!disposed && marked && marked.nodeId === nodeId && marked.taskId === spec.taskId) {
      marks.delete(spec)
      return
    }
    reject(entry, nodeId, entry === 'subagent' ? TicketDenyCode.IDENTITY_UNBOUND : 'admission_required')
    throw new Error(ADMISSION_REJECTED)
  }

  return { inScope, admit, reject, checkTaskAdmission, onTaskTerminal, recoveryReport, ticketView, ready, dispose }
}
