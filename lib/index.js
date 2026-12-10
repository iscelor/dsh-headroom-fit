import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, isLocalEndpoint, planRoute } from './plan.js'
import { createOpsAuto } from './ops-auto.js'

export const name = 'dsh-headroom-fit'
export const inject = ['llm', 'loader', 'agentPresets']

const PICKS = 'dsh-headroom-fit.selection.json'
const CACHE = 'dsh-headroom-fit.policies.json'
const OPS_AUTO = 'dsh-headroom-fit.ops.json'
const EVENTS = ['llm/adapters-updated', 'loader/volatile-update', 'settings/document-updated']
const routeKey = ({ provider, model }) => `${provider}/${model}`

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? fallback } catch { return fallback }
}

function writeJson(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2))
  renameSync(path + '.tmp', path)
}

async function jsonBody(req) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > 65536) return { status: 413, message: 'request too large' }
      chunks.push(buffer)
    }
    return { data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { status: 400, message: 'bad json' }
  }
}

function registerRoute(ctx, path, handle) {
  return ctx.webServer.register({
    kind: 'exact', path: `/dsh-headroom-fit/${path}`,
    async handler(req, res) {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      try {
        const rejection = ctx.connection.admit({ headers: req.headers })?.rejection
        if (rejection) return send(typeof rejection === 'number' ? rejection : rejection.status ?? 403, { ok: false, message: 'request rejected' })
      } catch (cause) {
        return send(500, { ok: false, message: String(cause?.message ?? cause) })
      }
      if (req.method === 'GET') return handle(undefined, send, true)
      if (req.method !== 'POST') return send(405, { ok: false, message: 'method not allowed' })
      const { data, status, message } = await jsonBody(req)
      if (status) return send(status, { ok: false, message })
      return handle(data, send, false)
    },
  })
}

function baseURLs(loader) {
  const map = new Map()
  const seen = new WeakSet()
  function walk(value) {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    for (const [key, provider] of Object.entries(value.providers ?? {})) {
      const url = provider?.baseURL ?? provider?.baseUrl
      if (typeof url === 'string' && url) map.set(key, url)
    }
    const url = value.baseURL ?? value.baseUrl
    const id = value.id ?? value.name
    if (typeof url === 'string' && typeof id === 'string') map.set(id, url)
    Object.values(value).forEach(walk)
  }
  for (const entry of loader.entries()) walk(entry.options?.config)
  return map
}

function routePlan(route, config, original = {}) {
  return planRoute({
    ...route,
    ratio: original.thresholdRatio ?? config.thresholdRatio,
    defaultHeadroom: original.headroomTokens ?? config.headroomTokens,
  })
}

// Cordis can return a new caller-bound proxy on each service lookup, while the
// preset registry returns the original instance. Key overlays by the original.
const ORIGINAL = Symbol.for('cordis.original')
const engineIdentity = (engine) => engine?.[ORIGINAL] ?? engine

function backendOf(engine) {
  const config = engine?.config
  if (!Array.isArray(config?.modelPolicies) || !Number.isFinite(config.thresholdRatio) ||
      !Number.isFinite(config.headroomTokens) || typeof engine.ctx?.effect !== 'function') return
  const prototype = Object.getPrototypeOf(engine)
  if (prototype?.constructor?.name === 'BasicCompactionEngine') return 'basic'
  if (prototype?.constructor?.name === 'SpineCompactionEngine' &&
      Object.getPrototypeOf(prototype)?.constructor?.name === 'BasicCompactionEngine') return 'live-compact'
}

function overlayPolicies(routes, config) {
  const policies = [...config.modelPolicies]
  const owned = new Map()
  for (const route of routes.values()) {
    const index = policies.findIndex((policy) => policy.provider === route.provider && policy.model === route.model)
    const original = policies[index]
    const row = routePlan(route, config, original)
    if (row.status !== 'injected') continue
    const replacement = Object.freeze({
      ...original,
      provider: row.provider,
      model: row.model,
      headroomTokens: row.headroom,
      maxTokens: row.output || original?.maxTokens || config.maxTokens,
    })
    if (index < 0) policies.push(replacement)
    else policies[index] = replacement
    owned.set(replacement, { original, threshold: row.threshold })
  }
  return { policies: Object.freeze(policies), owned }
}

function withoutOverlay(config, state) {
  if (state.installed && config === state.installed) return state.base
  if (!state.owned?.size || !Array.isArray(config?.modelPolicies)) return config
  if (config.modelPolicies === state.installed.modelPolicies) {
    return Object.freeze({ ...config, modelPolicies: state.base.modelPolicies })
  }
  // Another writer can replace the table or a row. Only undo rows we still own by identity.
  if (!config.modelPolicies.some((policy) => state.owned.has(policy))) return config
  const policies = config.modelPolicies.flatMap((policy) => {
    if (!state.owned.has(policy)) return [policy]
    const { original } = state.owned.get(policy)
    return original ? [original] : []
  })
  return Object.freeze({ ...config, modelPolicies: Object.freeze(policies) })
}

export function apply(ctx, config = {}) {
  const profile = process.env.DSH_PROFILE_DIR ?? process.cwd()
  const file = (name) => join(profile, name)
  const ops = createOpsAuto(ctx, {
    profile,
    enabled: readJson(file(OPS_AUTO), {}).enabled === true,
    persist: (enabled) => writeJson(file(OPS_AUTO), { enabled }),
  })
  let picks = readJson(file(PICKS), {})
  const cached = readJson(file(CACHE), {}).routes
  let routes = new Map()
  if (Array.isArray(cached)) {
    for (const route of cached) {
      if (typeof route?.provider !== 'string' || typeof route?.model !== 'string') continue
      const key = routeKey(route)
      routes.set(key, { ...route, selected: picks[key] ?? route.local })
    }
  }
  const engines = new Map()
  let error = null
  let active = true
  let queue = Promise.resolve()

  function report() {
    const first = engines.entries().next().value
    const preview = (first && withoutOverlay(first[0].config, first[1])) ?? DEFAULTS
    return {
      ok: error === null,
      enabled: enabled(),
      error,
      rows: [...routes.values()].map((route) => {
        const matches = (policy) => policy.provider === route.provider && policy.model === route.model
        const row = routePlan({ ...route, selected: enabled() && route.selected }, preview, preview.modelPolicies?.find(matches))
        const appliedTo = []
        for (const [engine, state] of engines) {
          const policy = engine.config?.modelPolicies?.find(matches)
          const owned = state.owned?.get(policy)
          if (!owned) continue
          const details = { backend: state.backend, headroom: policy.headroomTokens, threshold: owned.threshold }
          if (state.host) appliedTo.push({ scope: 'host', ...details })
          for (const preset of state.presets) appliedTo.push({ scope: 'preset', preset, ...details })
        }
        return { ...row, selected: route.selected, appliedTo }
      }),
      applied: [...new Set([...engines.values()].flatMap((state) => [...state.presets]))],
      picks,
    }
  }

  const enabled = () => (config.enabled?.get?.() ?? config.enabled) !== false

  function applyToEngine(engine, state) {
    const current = engine.config
    const on = enabled() && Boolean(backendOf(engine))
    if (current === (state.installed ?? state.base) && routes === state.routes && on === state.on) return
    const base = withoutOverlay(current, state)
    const next = on ? overlayPolicies(routes, base) : null
    const installed = next?.owned.size ? Object.freeze({ ...base, modelPolicies: next.policies }) : base
    if (installed !== current) engine.config = installed
    state.base = base
    state.installed = next?.owned.size ? installed : undefined
    state.owned = next?.owned
    state.routes = routes
    state.on = on
  }

  async function refresh() {
    if (!active) return
    const urls = baseURLs(ctx.loader)
    const providers = ctx.llm.listProviders()
    const next = providers.length ? new Map() : new Map(routes)
    for (const provider of providers) {
      const { id } = provider
      const local = isLocalEndpoint(provider.baseURL ?? provider.baseUrl ?? urls.get(id))
      const previous = [...routes.values()].filter((route) => route.provider === id)
      const retain = (route) => {
        if (!route) return
        const key = routeKey(route)
        next.set(key, { ...route, selected: picks[key] ?? local })
      }
      let models
      try { models = await ctx.llm.listModels(id) } catch {
        previous.forEach(retain)
        continue
      }
      for (const model of models) {
        const key = `${id}/${model.id}`
        let info
        try { info = await ctx.llm.resolveModelInfo(id, model.id) } catch {
          retain(routes.get(key))
          continue
        }
        next.set(key, {
          provider: id, model: model.id, modelName: model.name,
          window: info?.context?.contextWindow, output: info?.defaultMaxTokens ?? 0,
          local, selected: picks[key] ?? local,
        })
      }
    }
    if (!active) return
    const changed = JSON.stringify([...routes.values()]) !== JSON.stringify([...next.values()])
    if (changed) routes = next
    for (const [engine, state] of engines) applyToEngine(engine, state)
    if (changed) writeJson(file(CACHE), { routes: [...routes.values()] })
  }

  function schedule(action = refresh) {
    queue = queue.then(action).catch((cause) => { error = String(cause?.message ?? cause) })
    return queue
  }

  function attachEngine(engine, scope, preset) {
    const backend = backendOf(engine)
    if (!backend) return
    const previous = engines.get(engine)
    const state = previous ?? { backend, host: false, presets: new Set() }
    // DSH and Live Compact read the frozen policy table from config on demand.
    applyToEngine(engine, state)
    if (!previous) {
      engines.set(engine, state)
      engine.ctx.effect(() => () => engines.delete(engine))
    }
    if (scope === 'host') state.host = true
    else state.presets.add(preset)
  }

  function tryAttach(callback) {
    try { callback() } catch (cause) { error = String(cause?.message ?? cause) }
  }

  async function attach({ agent }, next) {
    await queue
    if (!active || !enabled()) return next()
    let host
    tryAttach(() => {
      host = engineIdentity((ctx.root ?? ctx).get?.('compaction'))
      attachEngine(host, 'host')
    })
    tryAttach(() => {
      const registry = ctx.agentPresets
      const engine = engineIdentity(registry.serviceFor(agent, 'compaction') ?? agent.ctx.get('compaction'))
      // A mounted preset does not exclude the host's automatic pressure hooks.
      // The fallback can also resolve to the same host engine; register it once.
      if (engine !== host) attachEngine(engine, 'preset', registry.composedPreset(agent.ctx) ?? '(默认)')
    })
    return next()
  }

  for (const event of ['agent/pre-step', 'agent/request', 'agent/request-error']) {
    ctx.on(event, attach, { global: true, prepend: true })
  }
  for (const event of EVENTS) ctx.on(event, () => { void schedule() }, { global: true })
  void schedule()
  ctx.effect(() => () => {
    active = false
    for (const [engine, state] of engines) {
      const current = engine.config
      const base = withoutOverlay(current, state)
      if (base !== current) engine.config = base
    }
    engines.clear()
  })

  ctx.inject(['webServer', 'connection'], (c) => {
    c.effect(() => registerRoute(c, 'report', async (patch, send, read) => {
      if (read) {
        await schedule(async () => { error = null; await refresh() })
        return send(200, report())
      }
      const selection = typeof patch?.key === 'string' && typeof patch.selected === 'boolean'
        ? { [patch.key]: patch.selected }
        : patch?.selection
      if (!selection || Array.isArray(selection) || typeof selection !== 'object'
          || !Object.entries(selection).every(([key, value]) => key.includes('/') && typeof value === 'boolean')) {
        return send(400, { ok: false, message: 'invalid selection' })
      }
      await schedule(async () => {
        error = null
        const next = { ...picks, ...selection }
        writeJson(file(PICKS), next)
        picks = next
        await refresh()
      })
      return send(error ? 500 : 200, { ...report(), message: error })
    }))
    c.effect(() => registerRoute(c, 'ops', async (patch, send, read) => {
      if (!read && (typeof patch?.enabled !== 'boolean' || Object.keys(patch).length !== 1)) {
        return send(400, { ok: false, message: 'invalid OPS setting' })
      }
      try {
        return send(200, read ? await ops.report() : await ops.setEnabled(patch.enabled))
      } catch {
        return send(500, { ok: false, message: read ? '读取 OPS 状态失败。' : '保存 OPS 设置失败。' })
      }
    }))
  })
}
