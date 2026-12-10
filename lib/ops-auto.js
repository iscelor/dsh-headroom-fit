import { createRequire } from 'node:module'
import { join } from 'node:path'

const OPS = 'dsh-ops'
const INTEGRATION = `${OPS}/integration`
const ACTIVE = 2 // Cordis FiberState.ACTIVE, also used by compositionInventory().
const BUILT_INS = new Set(['minimal', 'standard', 'ptc', 'ops-ptc', 'cordis'])
const EXECUTORS = new Map(['native', 'ptc'].map((mode) => [`@deepseek-ai/dsh-tool-executor-${mode}`, mode]))
const CONSUMER = /^dsh-ops(?:\/(?:integration|file|ptc|shell|discovery|mode-[\w-]+))?$/

function moduleName(entry) { return entry.options?.name }
function isOn(entry) { return !entry.disabled && entry.options?.disabled !== true }
function bindingOf(config, id) {
  const presets = config?.presets
  return presets && Object.hasOwn(presets, id) ? presets[id] : undefined
}

async function presentationOf(preset, registry, tools) {
  if (typeof registry.acquireScope === 'function' && typeof tools?.selectExecutor === 'function') {
    // A custom preset may inherit the host executor (as Inject's presets do).
    // Ask the exact scoped executor how it describes one inert capability.
    // No Agent, run_code execution, model request or tool registration is needed.
    try {
      const scope = await registry.acquireScope(preset.id)
      try {
        const executor = tools.selectExecutor(scope.key)
        const probe = { name: 'headroom_fit_probe', description: '', parameters: { type: 'object', properties: {} } }
        const { schemas } = executor.describe([probe])
        const ptc = executor.sections?.some(({ name }) => name === 'tools:ptc-only')
        if (schemas.length === 1 && schemas[0].name === 'run_code' && ptc) return 'ptc'
        if (schemas.length === 1 && schemas[0].name === probe.name && !ptc) return 'native'
      } finally { await scope[Symbol.asyncDispose]() }
    } catch { /* No usable scoped executor reported. Do not guess. */ }
    return undefined
  }
  const modes = new Set(preset.rows.filter((entry) => entry.enabled === true && entry.fiberState === ACTIVE)
    .map((entry) => EXECUTORS.get(entry.moduleName)).filter(Boolean))
  return modes.size === 1 ? modes.values().next().value : undefined
}

async function plan(preset, config, manual, registry, tools) {
  const { id, name, broken, rows } = preset
  const row = { id, ...(name && { name }) }
  const binding = bindingOf(config, id)
  if (binding !== undefined || manual.has(id)) {
    const off = (binding ?? manual.get(id))?.enabled === false
    return { ...row, state: off ? 'manual-off' : 'existing', reason: '保留手动设置' }
  }
  if (BUILT_INS.has(id)) return { ...row, state: 'skipped', reason: '由 OPS 内置模式管理' }
  if (broken) return { ...row, state: 'skipped', reason: '预设加载失败' }
  const explicit = rows.filter((entry) => CONSUMER.test(entry.moduleName))
  if (explicit.length) {
    return explicit.some((entry) => entry.enabled !== false)
      ? { ...row, state: 'existing', reason: '预设自行声明了 OPS 组件' }
      : { ...row, state: 'manual-off', reason: '预设已停用自己的 OPS 组件' }
  }
  const presentation = await presentationOf(preset, registry, tools)
  if (!presentation) return { ...row, state: 'skipped', reason: '未识别到可用的 Native / PTC 执行器' }
  return { ...row, state: 'automatic', presentation }
}

export function createOpsAuto(ctx, { profile, enabled = false, persist, intervalMs = 20_000 }) {
  let alive = true
  let status = { state: 'off', rows: [] }
  let queue = Promise.resolve(), timer, wake, pending, apiCache
  let loaderRevision = 0
  const owned = new Map()
  const snapshot = () => ({ enabled, ...status })
  const error = () => ({ state: 'error', rows: [], message: '自动同步失败，请查看 DSH 日志。' })
  const warn = (cause) => ctx.logger?.warn?.('dsh-headroom-fit: OPS 自动接入 %s', String(cause?.message ?? cause))
  const enqueue = (task) => {
    const turn = queue.then(() => alive ? task() : snapshot())
    queue = turn.catch(() => {})
    return turn
  }
  async function release(id) {
    const lease = owned.get(id)
    if (!lease) return
    owned.delete(id)
    try { await lease.fiber.dispose() } catch (cause) { warn(cause) }
  }
  async function clear() { await Promise.all([...owned.keys()].map(release)) }

  function hostState() {
    const entries = [...ctx.loader.entries()]
    const relevant = entries.filter((entry) => moduleName(entry) === OPS && !entry.options?.group)
    if (!relevant.length) {
      try { createRequire(join(profile, 'package.json')).resolve(`${OPS}/package.json`) }
      catch { return { state: 'missing', message: '未安装 dsh-ops。' } }
      return { state: 'inactive', message: '已安装 dsh-ops，但当前配置未加载。' }
    }
    const active = relevant.filter((entry) => isOn(entry) && entry.fiber?.state === ACTIVE)
    if (active.length !== 1) return active.length
      ? { state: 'incompatible', message: '发现多个运行中的 OPS 实例，为避免重复接入已跳过。' }
      : { state: 'inactive', message: 'dsh-ops 未启用或尚未加载完成。' }
    const entry = active[0]
    const config = entry.fiber.rawConfig ?? entry.options.config
    const manual = new Map()
    for (const other of entries) {
      if (moduleName(other) !== INTEGRATION) continue
      const chosen = other.fiber?.rawConfig ?? other.options.config
      if (typeof chosen?.preset === 'string') manual.set(chosen.preset, isOn(other) ? chosen : { enabled: false })
    }
    return { state: 'running', entry, config, manual }
  }

  async function loadApi(entry) {
    const tree = entry.parent?.tree
    if (typeof tree?.import !== 'function' || typeof entry.fiber?.ctx?.plugin !== 'function') return undefined
    const key = entry.moduleNamespace ?? entry.fiber
    if (apiCache?.key !== key || (apiCache.retryAt && Date.now() >= apiCache.retryAt)) {
      // Resolve from the active OPS entry, not from Headroom Fit's package.
      try {
        const api = await tree.import(INTEGRATION)
        apiCache = { key, api: typeof api?.integration === 'function' ? api : undefined }
      } catch (cause) {
        warn(cause)
        apiCache = { key, retryAt: Date.now() + 60_000 }
      }
    }
    return apiCache.api
  }

  async function reconcile() {
    if (!enabled) { await clear(); return { state: 'off', rows: [] } }
    const host = hostState()
    if (!host.entry) { await clear(); return { ...host, rows: [] } }
    const { entry, config, manual } = host
    const registry = ctx.agentPresets
    const revision = loaderRevision, parent = entry.fiber
    const current = () => alive && revision === loaderRevision && parent === entry.fiber && parent.state === ACTIVE
    const api = await loadApi(entry)
    if (!api || typeof registry?.compositionInventory !== 'function') {
      await clear()
      return { state: 'incompatible', rows: [], message: '当前 DSH / OPS 缺少接入或预设清单接口。' }
    }
    const inventory = await registry.compositionInventory()
    if (!Array.isArray(inventory) || inventory.some((row) => typeof row?.id !== 'string' || !Array.isArray(row.rows))) {
      await clear()
      return { state: 'incompatible', rows: [], message: '当前 DSH 的预设清单格式不兼容。' }
    }
    if (!current()) return { state: 'checking', rows: [] }
    const tools = ctx.get?.('tools')
    const rows = await Promise.all(inventory.map((preset) => plan(preset, config, manual, registry, tools)))
    if (!current()) return { state: 'checking', rows: [] }
    const wanted = new Map(rows.filter((row) => row.state === 'automatic').map((row) => [row.id, row]))
    for (const [id, lease] of owned) {
      if (lease.parent !== parent || lease.fiber.state !== ACTIVE || wanted.get(id)?.presentation !== lease.presentation) await release(id)
    }
    for (const [id, row] of wanted) {
      if (!current()) break
      if (owned.has(id)) continue
      try {
        // Parent the lease to the running OPS row: an OPS reload disposes it
        // before applying the new manual config, independently of our polling.
        const fiber = parent.ctx.plugin(api.integration({
          preset: id, profile: row.presentation, files: true, residentTools: true,
          shell: false, hidePwsh: false, replaceOfficial: false, discovery: false,
        }))
        owned.set(id, { fiber, parent, presentation: row.presentation, api })
        await fiber.await()
        if (fiber.state !== ACTIVE) throw new Error('OPS integration fiber did not activate')
      } catch (cause) {
        await release(id)
        warn(cause)
        row.state = 'failed'
        row.reason = '挂载失败；官方工具保持原样。'
      }
    }
    return current() ? { state: 'running', rows } : { state: 'checking', rows: [] }
  }

  async function sync() {
    try { status = await reconcile() }
    catch (cause) { await clear(); warn(cause); status = error() }
    return snapshot()
  }

  async function verify() {
    if (status.state !== 'running' || !owned.size) return snapshot()
    const agents = ctx.get?.('agents')?.list?.() ?? []
    const samples = new Map()
    for (const agent of agents) {
      const id = ctx.agentPresets.composedPreset?.(agent.ctx)
      if (owned.has(id)) samples.set(id, agent)
    }
    const rows = [...status.rows]
    const check = async (row) => {
      const agent = samples.get(row.id), lease = owned.get(row.id)
      if (!agent || !lease || typeof lease.api.diagnose !== 'function') return row
      try {
        const result = await lease.api.diagnose(agent.ctx, agent)
        if (lease.fiber.state !== ACTIVE) return { ...row, state: 'skipped', reason: 'OPS 绑定正在变更。' }
        if (result?.state === 'ready' && result.tools?.some((name) => /^ops_(?:inspect_local_file|glob|grep|read_files)$/.test(name))) {
          return { ...row, state: 'verified' }
        }
        const reason = result?.issues?.some((issue) => issue.code === 'RUNTIME_UNAVAILABLE')
          ? '会话中的 OPS 文件运行时不可用。' : '会话尚未发布可用的 OPS 文件工具。'
        return { ...row, reason }
      } catch { return { ...row, reason: '会话工具检查暂未完成。' } }
    }
    for (let start = 0; alive && start < rows.length; start += 4) {
      const batch = await Promise.all(rows.slice(start, start + 4).map(check))
      rows.splice(start, batch.length, ...batch)
    }
    return { ...snapshot(), rows }
  }

  function refresh() {
    return pending ??= enqueue(sync).finally(() => { pending = undefined })
  }
  function schedule() {
    if (!alive || !enabled || wake) return
    // Inventory may wait for the Loader to settle; never await it from a
    // Loader activation callback or in a plugin disposer.
    wake = setTimeout(() => { wake = undefined; void refresh() }, 150)
    wake.unref?.()
  }
  function watch() {
    clearInterval(timer)
    if (!alive || !enabled) return
    timer = setInterval(() => { void refresh() }, intervalMs)
    timer.unref?.()
    schedule()
  }

  for (const event of ['loader/config-update', 'settings/document-updated', 'agent-preset/selected']) {
    ctx.on(event, schedule, { global: true })
  }
  ctx.on('loader/patch-context', async (entry, next) => {
    const name = moduleName(entry)
    if (!enabled || (name !== INTEGRATION && name !== OPS)) return next()
    loaderRevision++
    if (name === INTEGRATION) await release(entry.options.config?.preset)
    try { return await next() } finally { schedule() }
  }, { global: true, prepend: true })
  ctx.effect(() => () => {
    alive = false
    clearTimeout(wake)
    clearInterval(timer)
    return clear()
  })
  if (enabled) status = { state: 'checking', rows: [] }
  watch()
  return {
    refresh,
    async report() { await refresh(); return enqueue(verify) },
    setEnabled(value) {
      return enqueue(async () => {
        if (value !== enabled) {
          await persist(value)
          if (!alive) return snapshot()
          enabled = value
          watch()
        }
        return sync()
      })
    },
  }
}
