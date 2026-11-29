import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, isLocalEndpoint, planRoute } from './plan.js'

export const name = 'dsh-headroom-fit'
export const inject = ['llm', 'loader', 'agentPresets']

const PICKS = 'dsh-headroom-fit.selection.json'
const CACHE = 'dsh-headroom-fit.policies.json'
const EVENTS = ['llm/adapters-updated', 'loader/volatile-update', 'settings/document-updated']
const routeKey = ({ provider, model }) => `${provider}/${model}`

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? fallback } catch { return fallback }
}

function writeJson(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2))
  renameSync(path + '.tmp', path)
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

function policiesFor(routes, config) {
  const policies = new Map(config.modelPolicies.map((policy) => [routeKey(policy), policy]))
  for (const route of routes.values()) {
    const key = routeKey(route)
    const original = policies.get(key)
    const row = routePlan(route, config, original)
    if (row.status === 'injected') {
      policies.set(key, {
        ...original,
        provider: row.provider,
        model: row.model,
        headroomTokens: row.headroom,
        maxTokens: row.output || original?.maxTokens || config.maxTokens,
      })
    }
  }
  return [...policies.values()]
}

export function apply(ctx, config = {}) {
  const profile = process.env.DSH_PROFILE_DIR ?? process.cwd()
  const file = (name) => join(profile, name)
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
  const applied = new Set()
  let error = null
  let active = true
  let queue = Promise.resolve()

  function report() {
    const backend = engines.values().next().value?.original
    return {
      ok: error === null,
      enabled: enabled(),
      error,
      rows: [...routes.values()].map((route) => {
        const original = backend?.modelPolicies.find((policy) => routeKey(policy) === routeKey(route))
        const row = routePlan({ ...route, selected: enabled() && route.selected }, backend ?? DEFAULTS, original)
        return { ...row, selected: route.selected }
      }),
      applied: [...applied],
      picks,
    }
  }

  const enabled = () => (config.enabled?.get?.() ?? config.enabled) !== false

  function applyToEngine(engine, state) {
    const { original } = state
    const modelPolicies = enabled() ? policiesFor(routes, original) : original.modelPolicies
    if (JSON.stringify(engine.config.modelPolicies) === JSON.stringify(modelPolicies)) return
    engine.config = Object.freeze({ ...original, modelPolicies: Object.freeze(modelPolicies.map(Object.freeze)) })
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
    routes = next
    for (const [engine, state] of engines) applyToEngine(engine, state)
    if (changed) writeJson(file(CACHE), { routes: [...routes.values()] })
  }

  function schedule(action = refresh) {
    queue = queue.then(action).catch((cause) => { error = String(cause?.message ?? cause) })
    return queue
  }

  async function attach({ agent }, next) {
    await queue
    try {
      if (!active || !enabled()) return next()
      const registry = ctx.agentPresets
      const engine = registry.serviceFor(agent, 'compaction') ?? agent.ctx.get('compaction')
      if (engine?.constructor?.name === 'BasicCompactionEngine' && Array.isArray(engine.config?.modelPolicies)) {
        if (!engines.has(engine)) {
          const state = { original: engine.config }
          // DSH freezes the resolved policy table and reads it from this field on demand.
          applyToEngine(engine, state)
          engines.set(engine, state)
          engine.ctx.effect(() => () => engines.delete(engine))
        }
        applied.add(registry.composedPreset(agent.ctx) ?? '(默认)')
      }
    } catch (cause) {
      error = String(cause?.message ?? cause)
    }
    return next()
  }

  for (const event of ['agent/pre-step', 'agent/request', 'agent/request-error']) {
    ctx.on(event, attach, { global: true, prepend: true })
  }
  for (const event of EVENTS) ctx.on(event, () => { void schedule() }, { global: true })
  void schedule()
  ctx.effect(() => () => {
    active = false
    for (const [engine, { original }] of engines) engine.config = original
    engines.clear()
  })

  ctx.inject(['webServer', 'connection'], (c) => {
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-headroom-fit/report',
      async handler(req, res) {
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(body))
        }
        try {
          const admission = c.connection.admit({ headers: req.headers })
          if (admission?.rejection) return send(admission.rejection.status ?? 403, { ok: false, message: 'request rejected' })
        } catch (cause) {
          return send(500, { ok: false, message: String(cause?.message ?? cause) })
        }

        if (req.method === 'GET') {
          await schedule(async () => { error = null; await refresh() })
          return send(200, report())
        }
        if (req.method !== 'POST') return send(405, { ok: false, message: 'method not allowed' })
        let patch
        try {
          const chunks = []
          let size = 0
          for await (const chunk of req) {
            size += chunk.length
            if (size > 65536) return send(413, { ok: false, message: 'request too large' })
            chunks.push(chunk)
          }
          patch = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return send(400, { ok: false, message: 'bad json' })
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
      },
    }))
  })
}
