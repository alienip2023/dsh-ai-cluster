// The wire contract is routing only. Never import a role's persona, prompt or
// tool permissions, arbitrary plugin settings, or a module name from the Hub.
export const FALLBACKS_CAP = 'config-sync/llm-fallbacks/1'

export function fallbackSection(settings) {
  try {
    return settings?.describe({ redactSecrets: true }).find(s => s.ns === 'llm-fallbacks' && !s.disabled && Array.isArray(s.value?.chains))
  } catch { return undefined }
}

export function validateFallbacks(config, bad) {
  const check = ok => { if (!ok) bad('config.llm-fallbacks') }
  const row = (v, keys) => check(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k)))
  const list = (v, test) => check(Array.isArray(v) && v.length <= 256 && v.every(test))
  const text = v => typeof v === 'string' && v.length <= 512 && !/[\p{Cc}]/u.test(v)
  const selector = v => text(v) && /^(?!FallbacksChain\/)[\w.-]+\/\S+$/.test(v)
  const time = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)
  row(config, ['chains', 'roles', 'triggerCodes', 'cooldownMs', 'maxSwitchesPerStep', 'revertPolicy', 'recovery', 'presets', 'tz'])
  check(JSON.stringify(config).length <= 262144)
  if (config.triggerCodes !== undefined) list(config.triggerCodes, text)
  if (config.tz !== undefined) {
    check(text(config.tz))
    try { new Intl.DateTimeFormat('en', { timeZone: config.tz }) } catch { bad('config.tz') }
  }
  for (const [k, choices] of Object.entries({ revertPolicy: ['cooldown-expiry', 'never'], recovery: ['timer', 'half-open'], presets: ['bundled', 'none'] })) {
    if (config[k] !== undefined) check(choices.includes(config[k]))
  }
  for (const k of ['cooldownMs', 'maxSwitchesPerStep']) {
    if (config[k] !== undefined) check(Number.isSafeInteger(config[k]) && config[k] >= 0 && config[k] <= (k === 'cooldownMs' ? 2147483647 : 256))
  }
  const ids = new Set()
  list(config.chains, chain => {
    row(chain, ['id', 'label', 'entries', 'timeSlots'])
    check(text(chain.id) && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,31}$/.test(chain.id) && !ids.has(chain.id) && text(chain.label))
    ids.add(chain.id)
    list(chain.entries, selector)
    list(chain.timeSlots === undefined ? [] : chain.timeSlots, slot => {
      row(slot, ['kind', 'preset', 'start', 'end', 'days', 'chain', 'name'])
      list(slot.chain, selector)
      check(slot.chain.length > 0)
      if (slot.kind === 'preset') {
        check(['liang-peak', 'liang-valley', 'glm-peak', 'glm-valley'].includes(slot.preset))
        check(slot.start === undefined && slot.end === undefined && slot.days === undefined && slot.name === undefined)
      } else {
        check(slot.kind === 'custom' && time(slot.start) && time(slot.end) && slot.preset === undefined)
        if (slot.name !== undefined) check(text(slot.name))
        if (slot.days !== undefined) list(slot.days, day => Number.isInteger(day) && day >= 0 && day <= 6)
      }
      return true
    })
    return true
  })
  if (config.roles !== undefined) {
    row(config.roles, ['list'])
    const roles = new Set()
    list(config.roles.list, role => {
      row(role, ['id', 'chain'])
      check(text(role.id) && /^[a-z0-9-]{1,32}$/.test(role.id) && role.id !== 'inherit' && !roles.has(role.id) && ids.has(role.chain))
      roles.add(role.id)
      return true
    })
  }
  return config
}

// Preserve the worker's role definitions, even when a Hub pointer is cleared.
export function withLocalRoles(config, local) {
  const routes = new Map((config.roles?.list ?? []).map(r => [r.id, r.chain]))
  const list = (local?.roles?.list ?? []).map(role => {
    const copy = { ...role }
    delete copy.chain
    if (routes.has(role.id)) copy.chain = routes.get(role.id)
    routes.delete(role.id)
    return copy
  })
  for (const [id, chain] of routes) list.push({ id, chain, persona: '' })
  return list.length ? { ...config, roles: { list } } : config
}
