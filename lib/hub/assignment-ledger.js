import fs from 'node:fs'
import { writeJsonAtomicAsync } from '../identity.js'

const pendingWrites = new Map()

function hasRowStrings(row) {
  return typeof row?.taskId === 'string' && typeof row.nodeId === 'string' && typeof row.status === 'string'
}

function isRow(row) {
  return hasRowStrings(row) && Object.keys(row).length === 6 &&
    Number.isFinite(row.startedAt) && Number.isFinite(row.endedAt) && Number.isFinite(row.at)
}

function timeOrZero(value) {
  return Number.isFinite(value) ? value : 0
}

export function createAssignmentLedger({ file, max = 200, now = Date.now, log = () => {} }) {
  if (!(max >= 1)) throw new RangeError('assignment ledger max must be at least 1')
  const capacity = Math.floor(max)
  const pending = pendingWrites.get(file)
  const state = pending ?? { rows: [], dirty: false, writing: undefined }
  const { rows } = state
  if (file && !pending) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!Array.isArray(saved) || !saved.every(isRow)) throw new Error('invalid assignment ledger rows')
      rows.push(...saved.slice(-capacity))
    } catch (err) {
      if (err.code !== 'ENOENT') log('warn', 'assignment ledger load failed', { error: err.message })
    }
  }

  function append(view) {
    if (!hasRowStrings(view)) return
    const { taskId, nodeId, status } = view
    const endedAt = timeOrZero(view.endedAt)
    const latest = rows.findLast(row => row.taskId === taskId)
    if (latest?.status === status && latest.endedAt === endedAt) return

    rows.push({ taskId, nodeId, status, startedAt: timeOrZero(view.startedAt), endedAt, at: timeOrZero(now()) })
    if (rows.length > capacity) rows.splice(0, rows.length - capacity)
    state.dirty = true
  }

  function startWrite() {
    if (!file || !state.dirty || state.writing) return state.writing
    pendingWrites.set(file, state)
    // An incoming sync page has already updated the in-memory view. Keep ACL
    // work off the request loop and coalesce pages that arrive during a write.
    state.writing = Promise.resolve().then(async () => {
      try {
        while (state.dirty) {
          state.dirty = false
          const snapshot = rows.slice()
          try {
            await writeJsonAtomicAsync(file, snapshot)
          } catch (err) {
            if (state.dirty) continue
            state.dirty = true
            log('warn', 'assignment ledger save failed', { error: err.message })
            break
          }
        }
      } finally {
        // Release ownership in the same continuation that checks for new rows.
        state.writing = undefined
        if (!state.dirty) pendingWrites.delete(file)
      }
    })
    return state.writing
  }

  function recordMany(views) {
    for (const view of views) append(view)
    startWrite()
  }

  async function flush() {
    if (state.writing) await state.writing
    // Retry a failed checkpoint once here even if no more task pages arrive.
    await startWrite()
  }

  function record(view) {
    recordMany([view])
  }

  function list({ nodeId, limit = 50 } = {}) {
    const count = Math.min(capacity, Math.max(0, Math.floor(limit) || 0))
    const result = []
    for (let i = rows.length - 1; i >= 0 && result.length < count; i--) {
      const row = rows[i]
      if (nodeId === undefined || row.nodeId === nodeId) result.push({ ...row })
    }
    return result
  }

  return { record, recordMany, list, flush }
}
