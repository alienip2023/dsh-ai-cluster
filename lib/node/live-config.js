import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

// Check the running services, not the patch file. Do not mutate settings again:
// doing so can overwrite a concurrent local edit or trigger a second reload.
async function matches(get, { providers, plugins, refs }) {
  const sections = get('settings').describe({ redactSecrets: true })
  const user = ns => sections.find(s => s.ns === ns && !s.disabled)?.user
  const registered = new Set(get('llm').listProviders().map(p => p.id))
  const ids = Object.keys(providers)
  if (ids.length) {
    const actual = user('llm-pi-ai')?.providers
    if (!actual || Object.keys(actual).length !== ids.length) return false
    for (const id of ids) {
      if (!registered.has(id)) return false
      const expected = { ...providers[id] }
      if (!expected.baseURL) delete expected.baseURL
      if (!expected.models.length) delete expected.models
      if (!isDeepStrictEqual(actual[id], expected)) return false
    }
  }
  for (const { entryId, config } of plugins) {
    const current = user(entryId)
    if (!current || !isDeepStrictEqual(current, config)) return false
    if (entryId === 'llm-fallbacks' && registered.has('FallbacksChain') !== Boolean(config.chains.length)) return false
    if (entryId === 'llm-deepseek' && !registered.has('deepseek-official')) return false
  }
  for (const [name, value] of Object.entries(refs)) {
    if ((await get('credentials').resolve(name))?.value !== value) return false
  }
  return true
}

// Bounded, push-only verification. Never block an ACK on a stalled credential
// service and never leave an idle scan running between pushes.
export async function confirmLiveConfig(get, expected, { timeoutMs = 5000 } = {}) {
  const stop = new AbortController()
  const { signal } = stop
  const probe = async () => {
    for (const ms of [0, 100, 200, 400, 800, 1200, 1500]) {
      if (ms) await delay(ms, undefined, { signal })
      if (signal.aborted) break
      try {
        if (await matches(get, expected)) return true
      } catch { /* services can be unavailable during reload */ }
    }
    return false
  }
  try {
    return await Promise.race([probe(), delay(timeoutMs, false, { signal })])
  } finally {
    stop.abort()
  }
}
