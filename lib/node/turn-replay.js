/** Shared by hub and peer ingress. Pending turns are registered before execution. */
export function createTurnReplay({ ttlMs = 300_000, maxEntries = 512, now = Date.now } = {}) {
  const entries = new Map()
  return {
    async run(exchangeId, execute, send) {
      const time = now()
      for (const [id, entry] of entries) {
        if (entry.completedAt !== undefined && time - entry.completedAt >= ttlMs) entries.delete(id)
      }
      let entry = entries.get(exchangeId)
      if (!entry) {
        if (entries.size >= maxEntries) {
          const settled = [...entries].find(([, candidate]) => candidate.completedAt !== undefined)
          if (!settled) return false
          entries.delete(settled[0])
        }
        entry = {}
        // The microtask also ensures entry.promise exists before execute can reenter.
        entry.promise = Promise.resolve().then(execute).then(result => {
          entry.completedAt = now()
          return result
        })
        entries.set(exchangeId, entry)
        entry.promise.catch(() => { if (entries.get(exchangeId) === entry) entries.delete(exchangeId) })
      }
      const result = await entry.promise
      if (result) send(...result)
      return true
    },
    clear() { entries.clear() },
    get size() { return entries.size },
  }
}
