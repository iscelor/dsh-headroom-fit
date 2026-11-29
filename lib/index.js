/**
 * dsh-headroom-fit —— 按真实模型能力推导压缩余量，并派生带 modelPolicies 的预设。
 *
 * 设计要点：
 *  1. 不写死任何模型数值。窗口、输出预留从 ctx.llm 的适配器问出来；
 *     比例、保留比、默认余量从预设里现存的 compaction-basic 配置读。
 *  2. 不改预设的组合本身，而是克隆一份、只在 compaction-basic 里加 modelPolicies，
 *     注册成 `<id><suffix>` 的新预设；卸载时注销，原预设不动。
 *  3. 不写用户的 selectedDefault。
 *  4. 适配器/配置变动时重建，不需要重启；已开的会话按 DSH 语义保留旧版本。
 *
 * @module dsh-headroom-fit
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, planRoute, thresholdFor } from './plan.js'

export const name = 'dsh-headroom-fit'

/** 依赖：需要 llm 枚举模型、loader 读预设、agentPresets 注册派生预设。 */
export const inject = ['llm', 'loader', 'agentPresets']

const PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'
const COMPACTION_PLUGIN = '@deepseek-ai/dsh-compaction-basic'
const GROUP_PLUGIN = 'cordis:group'

/** 最近一次扫描的结果，面板直接读它。 */
const state = {
  rows: [],
  presets: [],
  scannedAt: null,
  error: null,
}

/** 派生预设的注册句柄：presetId -> disposer。 */
const registered = new Map()

function readConfig(rawConfig, key, fallback) {
  const raw = rawConfig?.[key]
  const value = raw && typeof raw.get === 'function' ? raw.get() : raw
  return value === undefined ? fallback : value
}

/**
 * 从 loader 里读出所有 agent preset 声明（含 profile 覆盖）。
 * @param {object} loader ctx.loader
 * @returns {Array<{ rowId: string, id: string, name?: string, description?: string, order?: number, plugins: any[] }>}
 */
function readPresetDeclarations(loader) {
  const out = []
  for (const entry of loader?.entries?.() ?? []) {
    const options = entry?.options
    if (options?.name !== PRESET_PLUGIN) continue
    const id = options.config?.id
    const plugins = options.config?.plugins
    if (typeof id !== 'string' || !Array.isArray(plugins)) continue
    out.push({
      rowId: options.id,
      id,
      name: options.config.name,
      description: options.config.description,
      order: options.config.order,
      plugins,
    })
  }
  return out
}

/**
 * 在预设组合里定位压缩后端那一行。
 *
 * 不能只认 stock 包名：`dsh-live-compact` 这类插件会在预设加载时把
 * `@deepseek-ai/dsh-compaction-basic` 换成自己的引擎（它监听 internal/config
 * 就地换 name）。只匹配包名时，被换过就找不到、插件整体失效。
 *
 * 稳定的是结构：`isolate.compaction: true` 的 cordis:group 里的第一个插件行
 * 就是压缩后端，叫什么都一样。包名匹配只用来在同等候选里优先挑 stock 那行。
 *
 * @param {any[]} plugins 预设的组合行
 * @returns {{ group: any, row: any, index: number } | null}
 */
function findCompactionRow(plugins) {
  let structural = null
  for (const group of plugins) {
    if (group?.name !== GROUP_PLUGIN || !Array.isArray(group?.config)) continue
    const rows = group.config.filter((row) => typeof row?.name === 'string' && row.name !== GROUP_PLUGIN && row?.group !== true)
    if (rows.length === 0) continue
    // 优先：未隔离的组里按包名命中 stock。
    const byName = group.config.findIndex((row) => row?.name === COMPACTION_PLUGIN)
    if (byName >= 0) return { group, row: group.config[byName], index: byName }
    // 其次：压缩隔离组里的第一行，不管它叫什么。
    if (group.isolate?.compaction === true && structural === null) {
      structural = { group, row: rows[0], index: group.config.indexOf(rows[0]) }
    }
  }
  return structural
}

/**
 * 读这份预设当前生效的压缩参数；读不到的项用 DSH 自己的默认值兜底。
 * @param {any} row compaction-basic 行
 * @returns {{ thresholdRatio: number, defaultHeadroom: number, defaultMaxTokens: number }}
 */
function readCompactionSettings(row) {
  const config = row?.config ?? {}
  return {
    thresholdRatio: typeof config.thresholdRatio === 'number' ? config.thresholdRatio : DEFAULTS.thresholdRatio,
    // DSH 在既没配 headroomTokens 也没配 maxTokens 时解析成 65536。
    defaultHeadroom: typeof config.headroomTokens === 'number' ? config.headroomTokens : DEFAULTS.headroomTokens,
    defaultMaxTokens: typeof config.maxTokens === 'number'
      ? config.maxTokens
      : typeof config.headroomTokens === 'number' ? config.headroomTokens : DEFAULTS.headroomTokens,
  }
}

/**
 * 枚举所有已注册路由，问每个模型要真实能力，算出该不该介入。
 * @param {object} llm ctx.llm
 * @param {object} settings 从预设读到比例与默认值
 * @returns {Promise<object[]>} 面板行
 */
async function scanRoutes(llm, settings) {
  const providers = llm?.listProviders?.() ?? []
  const rows = []
  for (const provider of providers) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    let models = []
    try {
      models = await llm.listModels(providerId)
    } catch (error) {
      rows.push({
        provider: providerId,
        model: '(catalog)',
        modelName: provider?.name ?? providerId,
        contextWindow: undefined,
        contextSource: 'unavailable',
        output: 0,
        outputSource: 'unset',
        headroom: null,
        headroomSource: 'unavailable',
        threshold: null,
        percent: null,
        status: 'unknown',
        reason: `模型清单读取失败：${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    for (const model of models) {
      const modelId = model?.id
      if (typeof modelId !== 'string' || modelId === '') continue
      let info
      try {
        info = await llm.resolveModelInfo(providerId, modelId)
      } catch (error) {
        rows.push({
          provider: providerId,
          model: modelId,
          modelName: model?.name ?? modelId,
          contextWindow: undefined,
          contextSource: 'unavailable',
          output: 0,
          outputSource: 'unset',
          headroom: null,
          headroomSource: 'unavailable',
          threshold: null,
          percent: null,
          status: 'unknown',
          reason: `能力解析失败：${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }
      rows.push(planRoute({
        provider: providerId,
        model: modelId,
        modelName: model?.name ?? modelId,
        contextWindow: info?.context?.contextWindow,
        defaultMaxTokens: info?.defaultMaxTokens,
        reservedOutput: undefined,
        thresholdRatio: settings.thresholdRatio,
        defaultHeadroom: settings.defaultHeadroom,
      }))
    }
  }
  return rows
}

/**
 * 把需要介入的路由编译成 modelPolicies。
 *
 * 关键细节：一旦给某条策略设了 headroomTokens，DSH 会让它的 maxTokens
 * 也变成同一个值（config.ts 的解析规则）。那会顺带把摘要输出上限压小，
 * 属于隐式副作用，所以这里显式写回原本生效的 maxTokens。
 *
 * @param {object[]} rows 面板行
 * @param {number} inheritedMaxTokens 这份预设原本生效的摘要上限
 * @returns {object[]} modelPolicies
 */
function buildModelPolicies(rows, inheritedMaxTokens) {
  const policies = []
  for (const row of rows) {
    if (row.status !== 'injected') continue
    if (typeof row.headroom !== 'number') continue
    policies.push({
      provider: row.provider,
      model: row.model,
      headroomTokens: row.headroom,
      maxTokens: inheritedMaxTokens,
    })
  }
  return policies
}

/**
 * 克隆组合并注入 modelPolicies；返回新组合，原对象不动。
 * @param {any[]} plugins 原组合
 * @param {object[]} policies modelPolicies
 * @returns {{ plugins: any[], found: boolean }}
 */
function composeWithPolicies(plugins, policies) {
  const cloned = structuredClone(plugins)
  const found = findCompactionRow(cloned)
  if (found === null) return { plugins: cloned, found: false }
  const row = found.row
  row.config = { ...(row.config ?? {}), modelPolicies: policies }
  return { plugins: cloned, found: true }
}

/**
 * 一次完整同步：扫描 → 算 → 注册派生预设。幂等，可重复调用。
 *
 * 调用方必须经 {@link makeScheduler} 排队：registry 的 `register()` 会以
 * 「Duplicate agent preset」拒绝同 id 的第二次注册，两次 sync 交错时
 * 后一次先 dispose 再 register，前一次的 register 还在飞行中，结果两边都失败、
 * 派生预设被清空。
 *
 * @param {object} ctx 插件上下文
 * @param {object} rawConfig 插件配置
 */
async function sync(ctx, rawConfig) {
  const enabled = readConfig(rawConfig, 'enabled', true)
  if (!enabled) {
    for (const [presetId, dispose] of registered) {
      registered.delete(presetId)
      try { await dispose() } catch { /* 尽力注销 */ }
    }
    state.rows = []
    state.presets = []
    state.error = '插件已禁用'
    return
  }
  if (typeof ctx.agentPresets?.register !== 'function') {
    state.error = 'agentPresets 服务不可用，无法注册派生预设'
    return
  }
  const suffix = String(readConfig(rawConfig, 'derivedSuffix', '+'))
  const declarations = readPresetDeclarations(ctx.loader)
  if (declarations.length === 0) {
    state.error = 'loader 里没有读到任何 agent preset 声明'
    return
  }

  // 用第一个带 compaction 行的预设作为参数与参照来源（通常就是 standard）。
  let settings = null
  for (const scope of declarations) {
    const found = findCompactionRow(scope.plugins)
    if (found !== null) {
      settings = readCompactionSettings(found.row)
      break
    }
  }
  if (settings === null) {
    state.error = '预设里没有找到 compaction 组，无法确定参数'
    return
  }

  const rows = await scanRoutes(ctx.llm, settings)
  const policies = buildModelPolicies(rows, settings.defaultMaxTokens)

  state.rows = rows
  state.scannedAt = new Date().toISOString()
  state.error = null
  state.thresholdRatio = settings.thresholdRatio
  state.defaultHeadroom = settings.defaultHeadroom
  state.defaultMaxTokens = settings.defaultMaxTokens

  const wanted = new Map()
  const presetInfo = []
  for (const scope of declarations) {
    const found = findCompactionRow(scope.plugins)
    if (found === null) continue
    const derivedId = `${scope.id}${suffix}`
    const { plugins } = composeWithPolicies(scope.plugins, policies)
    presetInfo.push({
      source: scope.id,
      derived: derivedId,
      injected: policies.length,
      thresholdRatio: settings.thresholdRatio,
    })

    const existing = registered.get(derivedId)
    if (existing !== undefined) {
      // 已注册：内容可能变了，注销后重注册（DSH 不支持原地改声明）。
      registered.delete(derivedId)
      try { await existing() } catch { /* 忽略注销失败 */ }
    }

    try {
      const dispose = await ctx.agentPresets.register({
        id: derivedId,
        name: `${scope.name ?? scope.id} + headroom`,
        description: `由 dsh-headroom-fit 派生：在 ${scope.id} 的组合上按模型真实能力注入压缩余量。`,
        order: scope.order,
        plugins,
      })
      registered.set(derivedId, dispose)
      wanted.set(derivedId, true)
    } catch (error) {
      state.error = `注册派生预设 ${derivedId} 失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  // 清理不再需要的派生预设。
  for (const [presetId, dispose] of [...registered]) {
    if (wanted.has(presetId)) continue
    registered.delete(presetId)
    try { await dispose() } catch { /* 忽略 */ }
  }

  state.presets = presetInfo
}

/** 面板数值：把状态整理成客户端可直接渲染的形状。 */
function report(ctx) {
  return {
    ok: state.error === null,
    error: state.error,
    scannedAt: state.scannedAt,
    parameters: {
      thresholdRatio: state.thresholdRatio,
      defaultHeadroom: state.defaultHeadroom,
      defaultMaxTokens: state.defaultMaxTokens,
    },
    presets: state.presets,
    rows: state.rows,
    defaults: DEFAULTS,
  }
}

/**
 * 串行化 sync：同一时刻只跑一个，期间到来的请求合并成「结束后再跑一次」。
 *
 * 没有这把锁时，`llm/adapters-updated` 与 `loader/volatile-update` 挨着到会并发
 * 进入 sync：两次都判断「已注册 → 先注销」，然后两次都去 register，registry 以
 * Duplicate 拒绝后者，且两边各自 dispose 一次，最终派生预设被清空。
 *
 * @param {object} ctx 插件上下文
 * @param {object} rawConfig 插件配置
 * @returns {{ run: (why: string) => void, pending: () => boolean }}
 */
function makeScheduler(ctx, rawConfig) {
  let running = false
  let queued = false
  let stopped = false

  const runOnce = async (why) => {
    try {
      await sync(ctx, rawConfig)
    } catch (error) {
      state.error = `${why} 同步失败：${error instanceof Error ? error.message : String(error)}`
      ctx.logger?.warn?.(`dsh-headroom-fit: ${state.error}`)
    }
  }

  const drain = async (why) => {
    if (running || stopped) {
      queued = true
      return
    }
    running = true
    try {
      await runOnce(why)
      // 期间若又有请求，串行补跑一次，保证最终状态反映最后一次输入。
      while (queued && !stopped) {
        queued = false
        await runOnce('补跑')
      }
    } finally {
      running = false
    }
  }

  return {
    run(why) { void drain(why) },
    pending() { return running || queued },
    stop() { stopped = true },
  }
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} rawConfig 本插件的配置
 */
export function apply(ctx, rawConfig = {}) {
  let disposed = false

  // 面板数据通道：设置页客户端用 fetch 读它。
  ctx.inject(['webServer', 'connection'], (child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/dsh-headroom-fit/report',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, message: 'method not allowed' }))
          return
        }
        // 与 dsh-inject 一致：只接受通过 Connection 信任校验的请求。
        try {
          const admission = child.connection?.admit?.({ headers: req.headers })
          if (admission?.rejection) {
            res.writeHead(admission.rejection.status ?? 403, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, message: admission.rejection.message ?? 'request rejected' }))
            return
          }
        } catch {
          // 没有 admit 能力时照常返回只读报告：内容不含凭证。
        }
        const body = JSON.stringify(report(ctx))
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
        res.end(body)
      },
    }))
  })

  const scheduler = makeScheduler(ctx, rawConfig)
  const resync = (why) => {
    if (disposed) return
    scheduler.run(why)
  }

  // 启动即算一次；适配器或配置变动时重算，无需重启。
  ctx.effect(() => {
    resync('启动')
    const onAdapters = () => resync('llm/adapters-updated')
    const onVolatile = () => resync('loader/volatile-update')
    ctx.on?.('llm/adapters-updated', onAdapters)
    ctx.on?.('loader/volatile-update', onVolatile)
    ctx.on?.('settings/document-updated', onVolatile)
    return () => {
      disposed = true
      scheduler.stop()
      ctx.off?.('llm/adapters-updated', onAdapters)
      ctx.off?.('loader/volatile-update', onVolatile)
      ctx.off?.('settings/document-updated', onVolatile)
      for (const [presetId, dispose] of registered) {
        registered.delete(presetId)
        try { void dispose() } catch { /* 忽略 */ }
      }
    }
  })

  // 诊断：把推导结果落到文件，避免依赖 logger 是否被宿主转发。
  ctx.effect(() => {
    const timer = setTimeout(() => {
      try {
        writeDiagnostics(state, ctx)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-headroom-fit: 诊断写入失败 ${error instanceof Error ? error.message : String(error)}`)
      }
      for (const row of state.rows) {
        if (row.status !== 'injected') continue
        ctx.logger?.info?.(
          `dsh-headroom-fit: ${row.provider}/${row.model} W=${row.contextWindow} O=${row.output} `
          + `B=${row.headroom} threshold=${row.threshold} (${row.percent === null ? 'n/a' : (row.percent * 100).toFixed(1) + '%'})`,
        )
      }
    }, 3000)
    return () => clearTimeout(timer)
  })
}

/**
 * 把当前推导写到 `<profile>/dsh-headroom-fit.json`，便于外部直接核对。
 *
 * 不写进 DSH 自己的日志：logger 未必被转发到磁盘上的桌面日志，而这份报告是
 * 用户要拿去看的确定性证据。文件只含数值与路由，不含会话内容或凭证。
 *
 * @param {object} snapshot 当前状态
 * @param {object} ctx 插件上下文（用于取 profile 目录）
 */
function writeDiagnostics(snapshot, ctx) {
  const body = JSON.stringify(report(ctx), null, 2)
  // 候选目录：profile 目录（DSH_PROFILE_DIR）优先，其次 cwd。
  const dirs = []
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir !== '') dirs.push(profileDir)
  dirs.push(process.cwd())
  for (const dir of dirs) {
    try {
      const target = join(dir, 'dsh-headroom-fit.json')
      writeFileSync(target, body, 'utf8')
      return target
    } catch {
      // 试下一个目录
    }
  }
  return null
}

/** 供测试或外部读取当前状态。 */
export function inspect() {
  return report({})
}

export { thresholdFor, planRoute }
