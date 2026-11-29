/**
 * dsh-headroom-fit — 按真实窗口重算压缩余量，就地改写预设的压缩配置。
 *
 * 不新增预设：通过 loader 的 internal/config 钩子改压缩后端那一行的 config。
 * 冷启动时预设会在算完之前就被构造，所以策略要落盘，启动先同步读回来。
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, isLocalEndpoint, planRoute, thresholdFor } from './plan.js'

export const name = 'dsh-headroom-fit'
export const inject = ['llm', 'loader']

const PRESET = '@deepseek-ai/dsh-agent-preset'
const BACKEND = '@deepseek-ai/dsh-compaction-basic'
const GROUP = 'cordis:group'
const POLICY_FILE = 'dsh-headroom-fit.policies.json'
const PICK_FILE = 'dsh-headroom-fit.selection.json'

const dirs = () => [process.env.DSH_PROFILE_DIR, process.cwd()].filter(Boolean)

function readJson(name) {
  for (const d of dirs()) {
    try { return JSON.parse(readFileSync(join(d, name), 'utf8')) } catch {}
  }
  return null
}

function writeJson(name, value) {
  for (const d of dirs()) {
    try {
      const p = join(d, name)
      writeFileSync(p + '.tmp', JSON.stringify(value, null, 2))
      renameSync(p + '.tmp', p)
      return p
    } catch {}
  }
  return null
}

/**
 * 插件运行时状态。每次 apply() 建一份，避免多次挂载（测试、热重载）互相污染。
 */
function createState() {
  return {
    // 启动时同步从磁盘读回，异步算完再覆盖——预设可能在算完前就被构造。
    policies: readJson(POLICY_FILE)?.policies ?? [],
    picks: readJson(PICK_FILE) ?? {},
    panel: { rows: [], applied: [], error: null, pending: false },
  }
}

let rt = createState()

const cfg = (raw, key, fallback) => {
  const v = raw?.[key]?.get ? raw[key].get() : raw?.[key]
  return v === undefined ? fallback : v
}

/** 预设声明（含 profile 覆盖）。 */
function presets(loader) {
  const out = []
  for (const e of loader?.entries?.() ?? []) {
    const o = e?.options
    if (o?.name === PRESET && typeof o.config?.id === 'string' && Array.isArray(o.config.plugins)) {
      out.push({ id: o.config.id, plugins: o.config.plugins })
    }
  }
  return out
}

/** 压缩后端那一行：先认包名，认不出就取压缩隔离组的第一行。 */
function backendRow(plugins) {
  for (const g of plugins) {
    if (g?.name !== GROUP || !Array.isArray(g.config)) continue
    const hit = g.config.findIndex((r) => r?.name === BACKEND)
    if (hit >= 0) return { g, i: hit }
    if (g.isolate?.compaction === true && g.config.length > 0) return { g, i: 0 }
  }
  return null
}

/** provider → baseURL，用来判断本地。 */
function baseURLs(loader) {
  const map = new Map()
  const walk = (v) => {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (v.providers && typeof v.providers === 'object' && !Array.isArray(v.providers)) {
      for (const [k, e] of Object.entries(v.providers)) {
        const u = e?.baseURL ?? e?.baseUrl
        if (typeof u === 'string' && u) map.set(k, u)
      }
    }
    if (typeof v.baseURL === 'string' && v.baseURL) {
      if (typeof v.id === 'string') map.set(v.id, v.baseURL)
      if (typeof v.name === 'string') map.set(v.name, v.baseURL)
    }
    Object.values(v).forEach(walk)
  }
  for (const e of loader?.entries?.() ?? []) walk(e?.options?.config)
  return map
}

async function scan(llm, ratio, defaultHeadroom, urls, loader) {
  const rows = []
  // 清单读不出来的 provider：记下来，别把它的勾选当成「模型已消失」清掉。
  const unreadable = new Set()
  const known = baseURLs(loader)
  for (const p of llm?.listProviders?.() ?? []) {
    const url = p?.baseURL ?? p?.baseUrl ?? known.get(p?.id) ?? ''
    const local = isLocalEndpoint(url)
    let models = []
    try { models = await llm.listModels(p.id) } catch { unreadable.add(p.id); continue }
    for (const m of models) {
      let info
      try { info = await llm.resolveModelInfo(p.id, m.id) } catch { unreadable.add(p.id); continue }
      const key = `${p.id}/${m.id}`
      rows.push(planRoute({
        provider: p.id, model: m.id, modelName: m.name,
        window: info?.context?.contextWindow,
        output: info?.defaultMaxTokens ?? 0,
        ratio, defaultHeadroom, local,
        selected: Object.hasOwn(rt.picks, key) ? rt.picks[key] === true : local,
      }))
    }
  }
  return { rows, unreadable }
}

async function sync(ctx, raw) {
  if (!cfg(raw, 'enabled', true)) {
    rt.policies = []
    rt.panel.rows = rt.panel.applied = []
    rt.panel.error = '已禁用'
    rt.panel.pending = false
    return
  }
  const list = presets(ctx.loader)
  if (list.length === 0) {
    rt.panel.error = 'loader 还没就绪，稍后重试'
    rt.panel.pending = true
    return
  }
  const first = list.map((p) => backendRow(p.plugins)).find(Boolean)
  if (!first) {
    rt.panel.error = '预设里没有压缩后端，稍后重试'
    rt.panel.pending = true
    return
  }
  const c = first.g.config[first.i]?.config ?? {}
  const ratio = typeof c.thresholdRatio === 'number' ? c.thresholdRatio : DEFAULTS.thresholdRatio
  const defaultHeadroom = typeof c.headroomTokens === 'number' ? c.headroomTokens : DEFAULTS.headroomTokens
  // 摘要上限：只给 headroomTokens 时 DSH 会把它一起改小，所以要显式写回原值。
  const maxTokens = typeof c.maxTokens === 'number' ? c.maxTokens : defaultHeadroom

  const { rows, unreadable } = await scan(ctx.llm, ratio, defaultHeadroom, null, ctx.loader)
  // 摘要上限按每条路由自己的输出预留给：给大了会生成超长摘要，
  // 压缩小段内容时反而失败（summary is not smaller than the shadowed content）。
  rt.policies = rows.filter((r) => r.status === 'injected')
    .map((r) => ({
      provider: r.provider,
      model: r.model,
      headroomTokens: r.headroom,
      maxTokens: r.output > 0 ? r.output : maxTokens,
    }))

  // 清掉已不存在的模型的勾选；清单读不出的 provider 保留，读取失败 ≠ 模型消失。
  const live = new Set(rows.map((r) => `${r.provider}/${r.model}`))
  let dirty = false
  for (const k of Object.keys(rt.picks)) {
    if (live.has(k)) continue
    if (unreadable.has(k.slice(0, k.indexOf('/')))) continue
    delete rt.picks[k]
    dirty = true
  }
  if (dirty) writeJson(PICK_FILE, rt.picks)

  writeJson(POLICY_FILE, { policies: rt.policies, at: new Date().toISOString() })
  rt.panel.rows = rows
  rt.panel.applied = list.map((p) => {
    const b = backendRow(p.plugins)
    return { preset: p.id, backend: b ? b.g.config[b.i].name : '?', injected: rt.policies.length }
  })
  rt.panel.error = null
  rt.panel.pending = false
}

/** 递归找预设组合并写入 modelPolicies；不改原对象。 */
function rewrite(node) {
  if (rt.policies.length === 0 || !node || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    let changed = false
    const next = node.map((n) => { const o = rewrite(n); if (o !== n) changed = true; return o })
    return changed ? next : node
  }
  if (Array.isArray(node.plugins) && backendRow(node.plugins)) {
    const plugins = structuredClone(node.plugins)
    const b = backendRow(plugins)
    b.g.config[b.i] = {
      ...b.g.config[b.i],
      config: { ...(b.g.config[b.i].config ?? {}), modelPolicies: rt.policies.map((p) => ({ ...p })) },
    }
    return { ...node, plugins }
  }
  if (node.config && typeof node.config === 'object') {
    const out = rewrite(node.config)
    if (out !== node.config) return { ...node, config: out }
  }
  return node
}

const report = () => ({
  ok: rt.panel.error === null,
  error: rt.panel.error,
  rows: rt.panel.rows,
  applied: rt.panel.applied,
  picks: rt.picks,
  policies: rt.policies,
  hook: { calls: rt.panel.hookCalls ?? 0, changed: rt.panel.hookChanged ?? 0, shape: rt.panel.hookLastShape ?? null },
  defaults: DEFAULTS,
})

export function apply(ctx, raw = {}) {
  // 每次挂载都重建状态：多次 apply（测试、热重载）不该互相污染。
  rt = createState()
  let dead = false
  let resync = async () => {}
  const flush = () => { if (!dead) writeJson('dsh-headroom-fit.json', report()) }

  // 面板数据 + 勾选写入
  ctx.inject(['webServer', 'connection'], (c) => {
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-headroom-fit/report',
      handler: (req, res) => {
        const send = (code, body) => {
          const b = JSON.stringify(body)
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(b) })
          res.end(b)
        }
        try {
          const a = c.connection?.admit?.({ headers: req.headers })
          if (a?.rejection) return send(a.rejection.status ?? 403, { ok: false, message: 'request rejected' })
        } catch (e) {
          return send(500, { ok: false, message: String(e?.message ?? e) })
        }
        if (req.method === 'GET') {
          resync('刷新').then(() => { flush(); send(200, report()) }, () => send(200, report()))
          return
        }
        if (req.method !== 'POST') return send(405, { ok: false, message: 'method not allowed' })

        let body = ''
        req.on('data', (d) => {
          body += d
          if (body.length > 65536) req.destroy()
        })
        req.on('end', () => {
          let patch
          try { patch = JSON.parse(body) } catch { return send(400, { ok: false, message: 'bad json' }) }
          const next = typeof patch?.key === 'string' && typeof patch?.selected === 'boolean'
            ? { [patch.key]: patch.selected }
            : (patch?.selection && typeof patch.selection === 'object' ? patch.selection : null)
          if (!next) return send(400, { ok: false, message: 'need {key,selected}' })
          Object.assign(rt.picks, next)
          const p = writeJson(PICK_FILE, rt.picks)
          if (!p) return send(500, { ok: false, message: '写入失败' })
          resync('勾选').then(() => { flush(); send(200, { ok: true, picks: rt.picks }) }, () => send(200, { ok: true, picks: rt.picks }))
        })
        req.on('error', () => send(400, { ok: false }))
      },
    }))
  })

  // 核心：预设加载时改写
  ctx.effect(() => {
    const h = (fiber, next) => {
      const c = next()
      if (dead) return c
      try {
        const out = rewrite(c)
        // 计数并记录形状，供面板显示——用来判断 hook 在真实环境里是否被调用。
        rt.panel.hookCalls = (rt.panel.hookCalls ?? 0) + 1
        if (out !== c) {
          rt.panel.hookChanged = (rt.panel.hookChanged ?? 0) + 1
          rt.panel.hookLastShape = Array.isArray(c) ? 'array' : typeof c
        } else if (rt.panel.hookLastShape === undefined) {
          rt.panel.hookLastShape = Array.isArray(c) ? 'array' : typeof c === 'object' ? Object.keys(c).slice(0, 5).join('+') : typeof c
        }
        return out
      } catch { return c }
    }
    ctx.on?.('internal/config', h, { global: true })
    return () => ctx.off?.('internal/config', h)
  })

  let busy = false
  let again = false
  resync = async () => {
    if (dead) return
    if (busy) { again = true; return }
    busy = true
    try {
      do { again = false; await sync(ctx, raw) } while (again && !dead)
    } catch (e) {
      rt.panel.error = String(e?.message ?? e)
    } finally { busy = false }
  }

  const retry = (n = 0) => {
    if (dead || !rt.panel.pending || n > 4) return
    setTimeout(() => { void resync(); retry(n + 1) }, 400 * 2 ** n).unref?.()
  }

  ctx.effect(() => {
    void resync(); retry()
    const on = () => void resync()
    for (const ev of ['llm/adapters-updated', 'loader/volatile-update', 'settings/document-updated']) ctx.on?.(ev, on)
    const t = setInterval(() => { flush(); if (!dead && rt.panel.pending) void resync() }, 2000)
    t.unref?.()
    return () => {
      dead = true
      clearInterval(t)
      for (const ev of ['llm/adapters-updated', 'loader/volatile-update', 'settings/document-updated']) ctx.off?.(ev, on)
    }
  })
}

export function inspect() { return report() }
export { thresholdFor, planRoute, rewrite }
