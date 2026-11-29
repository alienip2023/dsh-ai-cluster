import { after, before } from 'node:test'
import { clearTimeout, setTimeout } from 'node:timers'

// In-memory fixtures have no socket keeping production's unref'ed timers alive.
let keepAlive
before(() => { keepAlive = setTimeout(() => {}, 30_000) })
after(() => { clearTimeout(keepAlive) })
