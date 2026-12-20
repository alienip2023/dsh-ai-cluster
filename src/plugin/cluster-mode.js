// Shared protocol with AI Cluster and Cluster-Bot. Each package also works alone.
// Bind the running mode to a host lifetime, not a plugin reload. Changing it
// under a live task would tear down its receipt path before it could finish.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const hosts = globalThis[Symbol.for('dsh.cluster.mode.v1')] ??= new WeakMap()
const valid = mode => mode === 'standalone' || mode === 'alliance'

function read(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    return valid(saved?.mode) ? saved.mode : null
  } catch (error) {
    // A broken preference must never re-enable a previously configured listener.
    return error.code === 'ENOENT' ? undefined : null
  }
}

export function clusterMode(ctx, legacy, directory = process.env.DSH_HOME) {
  const dir = directory?.trim() ? directory : join(homedir(), '.dsh')
  const home = resolve(dir.replace(/^~(?=[/\\]|$)/, () => homedir()))
  const file = join(home, 'cluster-mode.json')
  const root = ctx[Symbol.for('cordis.root')] ?? ctx
  let state = hosts.get(root)
  if (!state || state.file !== file) {
    const saved = read(file)
    state = { file, saved, active: saved ?? 'standalone', waiting: new Set() }
    hosts.set(root, state)
  }
  // A legacy AC may be loaded after Bot. Notify it once, with no service poll.
  if (state.saved === undefined && state.active !== 'alliance' && legacy()) {
    state.active = 'alliance'
    for (const start of state.waiting) start()
    state.waiting.clear()
  }
  const view = () => ({
    active: state.active,
    selected: state.saved ?? state.active,
    firstRun: !state.saved && state.active === 'standalone',
  })
  return {
    view,
    get standalone() { return state.active === 'standalone' },
    onLegacy(start) {
      if (state.saved !== undefined || state.active === 'alliance') return
      state.waiting.add(start)
      ctx.effect?.(() => () => { state.waiting.delete(start) }, 'cluster: legacy startup')
    },
    select(mode) {
      if (!valid(mode)) throw new Error('Invalid cluster mode')
      mkdirSync(home, { recursive: true, mode: 0o700 })
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify({ mode }) + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally {
        try { unlinkSync(temp) } catch { /* already renamed */ }
      }
      state.saved = mode
      state.waiting.clear()
      return view()
    },
  }
}
