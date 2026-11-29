/**
 * dsh-headroom-fit —— 为本地模型按真实窗口重新计算压缩余量，直接改写预设的压缩配置。
 *
 * 设计要点：
 *  1. 不写死任何模型数值。窗口、输出预留从 ctx.llm 的适配器问出来；
 *     比例、默认余量从预设里现存的 compaction 配置读。
 *  2. 不注册新预设。通过 loader 的 `internal/config` 钩子在预设加载时
 *     就地改写压缩后端那一行，用户照常用原来的预设，不用记新名字。
 *  3. 只处理本地路由：云端窗口大到默认值本来就不影响阈值，改它没有意义。
 *  4. 不写用户的 selectedDefault。
 *
 * @module dsh-headroom-fit
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, isLocalEndpoint, planRoute, thresholdFor } from './plan.js'
import { loadSelection, routeKey, saveSelection } from './selection.js'

export const name = 'dsh-headroom-fit'

/** 依赖：需要 llm 枚举模型能力、loader 读预设并挂钩子。 */
export const inject = ['llm', 'loader']

const PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'
const COMPACTION_PLUGIN = '@deepseek-ai/dsh-compaction-basic'
const GROUP_PLUGIN = 'cordis:group'

/** 最近一次扫描的结果，面板与诊断文件直接读它。 */
const state = {
  rows: [],
  applied: [],
  selection: {},
  scannedAt: null,
  error: null,
  pending: false,
}

function readConfig(rawConfig, key, fallback) {
  const raw = rawConfig?.[key]
  const value = raw && typeof raw.get === 'function' ? raw.get() : raw
  return value === undefined ? fallback : value
}

/**
 * 从 loader 里读出所有 agent preset 声明（含 profile 覆盖）。
 * @param {object} loader ctx.loader
 * @returns {Array<{ rowId: string, id: string, name?: string, order?: number, plugins: any[] }>}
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
      order: options.config.order,
      plugins,
    })
  }
  return out
}

/**
 * 在预设组合里定位压缩后端那一行。
 *
 * 不能只认 stock 包名：其他压缩插件可能在预设加载时把
 * `@deepseek-ai/dsh-compaction-basic` 换成自己的引擎。稳定的判据是结构：
 * `isolate.compaction: true` 的 cordis:group 里的第一个插件行就是压缩后端。
 *
 * @param {any[]} plugins 预设的组合行
 * @returns {{ group: any, row: any, index: number } | null}
 */
function findCompactionRow(plugins) {
  for (const group of plugins) {
    if (group?.name !== GROUP_PLUGIN || !Array.isArray(group?.config)) continue
    const byName = group.config.findIndex((row) => row?.name === COMPACTION_PLUGIN)
    if (byName >= 0) return { group, row: group.config[byName], index: byName }
    if (group.isolate?.compaction === true && group.config.length > 0) {
      return { group, row: group.config[0], index: 0 }
    }
  }
  return null
}

/**
 * 读这份预设当前生效的压缩参数；读不到的项用 DSH 自己的默认值兜底。
 * @param {any} row 压缩后端行
 * @returns {{ thresholdRatio: number, defaultHeadroom: number, defaultMaxTokens: number }}
 */
function readCompactionSettings(row) {
  const config = row?.config ?? {}
  return {
    thresholdRatio: typeof config.thresholdRatio === 'number' ? config.thresholdRatio : DEFAULTS.thresholdRatio,
    defaultHeadroom: typeof config.headroomTokens === 'number' ? config.headroomTokens : DEFAULTS.headroomTokens,
    defaultMaxTokens: typeof config.maxTokens === 'number'
      ? config.maxTokens
      : typeof config.headroomTokens === 'number' ? config.headroomTokens : DEFAULTS.headroomTokens,
  }
}

/**
 * 枚举所有已注册路由，问每个模型要真实能力，只对**本地**路由判断是否介入。
 *
 * 只处理本地：窗口大到默认值本来就不影响时，改它毫无意义。判据由公式本身给出
 * （容量项 vs 比例项），不依赖任何手工阈值，也不依赖 provider 名字。
 *
 * @param {object} llm ctx.llm
 * @param {object} settings 从预设读到比例与默认值
 * @returns {Promise<object[]>} 面板行
 */
async function scanRoutes(llm, settings, loader, selection) {
  const providers = llm?.listProviders?.() ?? []
  const configured = collectConfiguredBaseURLs(loader)
  const rows = []
  for (const provider of providers) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    const { local, baseURL } = resolveProviderEndpoint(provider, configured)
    let models = []
    try {
      models = await llm.listModels(providerId)
    } catch (error) {
      rows.push(makeUnavailable(providerId, '(catalog)', provider?.name ?? providerId,
        `模型清单读取失败：${error instanceof Error ? error.message : String(error)}`))
      continue
    }
    for (const model of models) {
      const modelId = model?.id
      if (typeof modelId !== 'string' || modelId === '') continue
      let info
      try {
        info = await llm.resolveModelInfo(providerId, modelId)
      } catch (error) {
        rows.push(makeUnavailable(providerId, modelId, model?.name ?? modelId,
          `能力解析失败：${error instanceof Error ? error.message : String(error)}`))
        continue
      }
      const key = routeKey(providerId, modelId)
      // 用户显式选过就用用户的；没选过默认本地勾、云端不勾。
      const selected = Object.prototype.hasOwnProperty.call(selection, key)
        ? selection[key] === true
        : local
      rows.push(planRoute({
        provider: providerId,
        model: modelId,
        modelName: model?.name ?? modelId,
        contextWindow: info?.context?.contextWindow,
        defaultMaxTokens: info?.defaultMaxTokens,
        reservedOutput: undefined,
        thresholdRatio: settings.thresholdRatio,
        defaultHeadroom: settings.defaultHeadroom,
        selected,
        isLocal: local,
        baseURL,
      }))
    }
  }
  return rows
}

/**
 * 判断一个 provider 是不是本地。
 *
 * 元数据里没有 endpoint 时不能直接当作本地：像 dsh-connect-workbuddy 这种
 * 账号型适配器不暴露 baseURL，但它是云端。所以读不到地址时再看它在 profile
 * 补丁里的配置：有显式 baseURL 才据此判断；完全没有才按「不知道」处理，
 * 而「不知道」按**不处理**对待——宁可少改，也不要把云端当成小窗口模型去调。
 *
 * @param {object} provider listProviders() 的一项
 * @param {Map<string,string>} configured 从 loader 收集的 provider → baseURL
 * @returns {{ local: boolean, baseURL: string }}
 */
function resolveProviderEndpoint(provider, configured) {
  const id = typeof provider?.id === 'string' ? provider.id : ''
  for (const key of ['baseURL', 'baseUrl', 'url', 'endpoint']) {
    const value = provider?.[key]
    if (typeof value === 'string' && value !== '') return { local: isLocalEndpoint(value), baseURL: value }
  }
  const known = configured.get(id)
  if (typeof known === 'string' && known !== '') return { local: isLocalEndpoint(known), baseURL: known }
  // 没有地址：账号型适配器按云端处理，不猜它是本地小窗口。
  return { local: false, baseURL: '' }
}

/**
 * 从 loader 的 provider 声明里收集 provider → baseURL 映射。
 *
 * 覆盖两种写法：`providers: { name: { baseURL } }`，以及模型目录里
 * `providers: [{ id, baseURL }]`。
 *
 * @param {object} loader ctx.loader
 * @returns {Map<string,string>}
 */
function collectConfiguredBaseURLs(loader) {
  const out = new Map()
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    const id = typeof value.id === 'string' ? value.id : undefined
    const name = typeof value.name === 'string' ? value.name : undefined
    for (const key of ['baseURL', 'baseUrl']) {
      const url = value[key]
      if (typeof url === 'string' && url !== '') {
        if (id !== undefined) out.set(id, url)
        if (name !== undefined) out.set(name, url)
      }
    }
    const providers = value.providers
    if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
      for (const [key, entry] of Object.entries(providers)) {
        if (!entry || typeof entry !== 'object') continue
        for (const k of ['baseURL', 'baseUrl']) {
          const url = entry[k]
          if (typeof url === 'string' && url !== '') { out.set(key, url); break }
        }
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  for (const entry of loader?.entries?.() ?? []) visit(entry?.options?.config)
  return out
}

function makeUnavailable(provider, model, modelName, reason) {
  return {
    provider, model, modelName,
    contextWindow: undefined, contextSource: 'unavailable',
    output: 0, outputSource: 'unset',
    headroom: null, headroomSource: 'unavailable',
    threshold: null, percent: null, status: 'unknown', reason,
    isLocal: false,
  }
}

/**
 * 把需要介入的路由编译成 modelPolicies。
 *
 * 关键细节：一旦给某条策略设了 headroomTokens，DSH 会让它的 maxTokens 也变成
 * 同一个值（config.ts 的解析规则）。那会顺带把摘要输出上限压小，属于隐式副作用，
 * 所以这里显式写回原本生效的 maxTokens。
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
 * 就地改写一份预设组合里压缩后端的 config，注入 modelPolicies。
 *
 * 与「注册派生预设」不同，这里改的是预设自身的配置：用户仍然选 standard，
 * 无需记一个新名字。函数不修改入参，返回新组合。
 *
 * @param {any[]} plugins 原组合
 * @param {object[]} policies modelPolicies
 * @returns {{ plugins: any[], found: boolean, before: object|null }}
 */
function composeWithPolicies(plugins, policies) {
  const cloned = structuredClone(plugins)
  const found = findCompactionRow(cloned)
  if (found === null) return { plugins: cloned, found: false, before: null }
  const row = found.row
  const before = row.config ?? null
  // 深拷贝一份再写入：多个预设共享同一个数组引用时，下游若修改会互相污染。
  row.config = { ...before, modelPolicies: policies.map((p) => ({ ...p })) }
  return { plugins: cloned, found: true, before }
}

/** 当前生效的策略表，供 internal/config 钩子同步读取。 */
let activePolicies = []

/**
 * 一次完整同步：扫描 → 算 → 刷新策略表。幂等，可重复调用。
 *
 * 不再注册预设，所以没有并发注册冲突；但仍需串行，避免两次扫描交错把
 * 策略表写成旧值。
 *
 * @param {object} ctx 插件上下文
 * @param {object} rawConfig 插件配置
 */
async function sync(ctx, rawConfig) {
  const enabled = readConfig(rawConfig, 'enabled', true)
  if (!enabled) {
    activePolicies = []
    state.rows = []
    state.applied = []
    state.error = '插件已禁用'
    state.pending = false
    return
  }
  const declarations = readPresetDeclarations(ctx.loader)
  if (declarations.length === 0) {
    // 热重载那一刻 loader 可能还没结算完。标记 pending，由调用方稍后重试。
    state.error = 'loader 里没有读到任何 agent preset 声明（等待 loader 就绪后重试）'
    state.pending = true
    return
  }

  // 用第一个带压缩后端的预设作为参数来源（通常就是 standard）。
  let settings = null
  for (const scope of declarations) {
    const found = findCompactionRow(scope.plugins)
    if (found !== null) {
      settings = readCompactionSettings(found.row)
      break
    }
  }
  if (settings === null) {
    state.error = '预设里没有找到 compaction 组，无法确定参数（等待 loader 就绪后重试）'
    state.pending = true
    return
  }

  const { map: selection } = loadSelection()
  const rows = await scanRoutes(ctx.llm, settings, ctx.loader, selection)
  const policies = buildModelPolicies(rows, settings.defaultMaxTokens)

  // 清理失效勾选：模型被移除后，它的记录不该永远留在文件里。
  // 只删「当前路由表里不存在」的键；拿不到模型清单的 provider 不参与判断，
  // 否则一次读取失败就会把用户的勾选全清掉。
  const live = new Set(rows.map((row) => routeKey(row.provider, row.model)))
  const unreadable = new Set(rows.filter((row) => row.model === '(catalog)').map((row) => row.provider))
  let pruned = false
  for (const key of Object.keys(selection)) {
    const slash = key.indexOf('/')
    if (slash <= 0) continue
    const provider = key.slice(0, slash)
    if (unreadable.has(provider)) continue
    if (!live.has(key)) { delete selection[key]; pruned = true }
  }
  if (pruned) saveSelection(selection)

  activePolicies = policies
  state.rows = rows
  state.selection = selection
  state.scannedAt = new Date().toISOString()
  state.error = null
  state.pending = false
  state.thresholdRatio = settings.thresholdRatio
  state.defaultHeadroom = settings.defaultHeadroom
  state.defaultMaxTokens = settings.defaultMaxTokens
  state.applied = []
  for (const scope of declarations) {
    const found = findCompactionRow(scope.plugins)
    if (found === null) continue
    state.applied.push({
      preset: scope.id,
      backend: found.row.name,
      injected: policies.length,
      thresholdRatio: settings.thresholdRatio,
    })
  }
}

/** 面板数值：把状态整理成客户端可直接渲染的形状。 */
function report() {
  return {
    ok: state.error === null,
    error: state.error,
    scannedAt: state.scannedAt,
    parameters: {
      thresholdRatio: state.thresholdRatio,
      defaultHeadroom: state.defaultHeadroom,
      defaultMaxTokens: state.defaultMaxTokens,
    },
    applied: state.applied,
    rows: state.rows,
    selection: state.selection ?? {},
    defaults: DEFAULTS,
  }
}

/**
 * 改写一个 loader 配置节点里的预设组合。
 *
 * `internal/config` 是 waterfall：拿到下游解析好的 config，返回改写后的版本。
 * 节点形状不固定（可能直接就是 plugins 数组、也可能是 `{config:{plugins}}`、
 * 还可能是 `{id,name,config}` 的 Loader 行），所以逐层递归找「带 plugins 数组
 * 且其中含压缩后端」的那一层，改完原样向上返回。
 *
 * @param {any} node 配置节点
 * @returns {any} 改写后的节点（未命中时返回原值）
 */
function rewriteNode(node) {
  if (activePolicies.length === 0) return node
  if (Array.isArray(node)) {
    let changed = false
    const next = node.map((item) => {
      const out = rewriteNode(item)
      if (out !== item) changed = true
      return out
    })
    return changed ? next : node
  }
  if (!node || typeof node !== 'object') return node

  // 命中：这一层就是预设组合（plugins 里有压缩后端）。
  if (Array.isArray(node.plugins) && findCompactionRow(node.plugins) !== null) {
    const { plugins } = composeWithPolicies(node.plugins, activePolicies)
    return { ...node, plugins }
  }

  // 向下找：config 可能是数组（group）或对象。
  if (Array.isArray(node.config)) {
    const out = rewriteNode(node.config)
    return out === node.config ? node : { ...node, config: out }
  }
  if (node.config && typeof node.config === 'object') {
    const out = rewriteNode(node.config)
    return out === node.config ? node : { ...node, config: out }
  }
  return node
}

/**
 * 读一个 JSON 请求体，限制大小避免内存被打满。
 * @param {import('node:http').IncomingMessage} req 请求
 * @returns {Promise<any>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolve(undefined); return }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/**
 * 把请求体规范化成选择表补丁。
 * 支持 `{key, selected}` 单条，或 `{selection: {key: bool}}` 批量。
 * @param {any} payload 请求体
 * @returns {Record<string,boolean>|null} 补丁，非法时为 null
 */
function normalizeSelectionPatch(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (typeof payload.key === 'string' && payload.key !== '' && typeof payload.selected === 'boolean') {
    return { [payload.key]: payload.selected }
  }
  const bulk = payload.selection
  if (bulk && typeof bulk === 'object' && !Array.isArray(bulk)) {
    const patch = {}
    for (const [key, value] of Object.entries(bulk)) {
      if (typeof key === 'string' && key !== '' && typeof value === 'boolean') patch[key] = value
    }
    return Object.keys(patch).length > 0 ? patch : null
  }
  return null
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} rawConfig 本插件的配置
 */
export function apply(ctx, rawConfig = {}) {
  let disposed = false
  // 声明提前，供 HTTP handler 里的刷新/勾选变更回调使用。
  let resyncAfterSelection = () => {}
  let resync = async () => {}

  // 面板数据通道：GET 读报告，POST 改勾选。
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
        // 鉴权：admit() 明确拒绝时不放行。它自己抛异常时按「服务不可用」处理，
        // 返回 500 而不是静默放行——写接口不能在没有鉴权的情况下执行。
        try {
          const admission = child.connection?.admit?.({ headers: req.headers })
          if (admission?.rejection) {
            res.writeHead(admission.rejection.status ?? 403, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, message: admission.rejection.message ?? 'request rejected' }))
            return
          }
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, message: `admission unavailable: ${error instanceof Error ? error.message : String(error)}` }))
          return
        }

        if (req.method === 'GET') {
          // 面板每次打开都重新扫描一次，模型增删能立刻反映，不用等事件。
          // 扫描失败也不影响返回上次的结果：report() 读的是 state。
          resync('面板刷新').then(() => {
            const body = JSON.stringify(report())
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
            res.end(body)
          }).catch((error) => {
            const body = JSON.stringify({ ok: false, message: `refresh failed: ${error instanceof Error ? error.message : String(error)}` })
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
            res.end(body)
          })
          return
        }

        // POST：读取 { key, selected } 或 { selection: {...} }，落盘后立即重算。
        readJsonBody(req).then(async (payload) => {
          const patch = normalizeSelectionPatch(payload)
          if (patch === null) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, message: '需要 {key, selected} 或 {selection:{...}}' }))
            return
          }
          const { map } = loadSelection()
          Object.assign(map, patch)
          const written = saveSelection(map)
          if (written === null) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, message: '选择表写入失败' }))
            return
          }
          // 勾选变化要让策略表立刻生效，不等下一次事件。
          void resyncAfterSelection()
          const body = JSON.stringify({ ok: true, path: written, selection: map })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
          res.end(body)
        }).catch((error) => {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, message: String(error && error.message ? error.message : error) }))
        })
      },
    }))
  })

  // 核心：预设加载时就地改写，不注册新预设。
  // 这是 waterfall —— 必须返回改写后的 config，且只改我们认得的那种行。
  ctx.effect(() => {
    const handler = (fiber, next) => {
      const config = next()
      if (disposed || activePolicies.length === 0) return config
      try {
        return rewriteNode(config)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-headroom-fit: 改写预设失败 ${error instanceof Error ? error.message : String(error)}`)
        return config
      }
    }
    ctx.on?.('internal/config', handler, { global: true })
    return () => ctx.off?.('internal/config', handler)
  })

  let running = false
  let queued = false
  resync = async (why) => {
    if (disposed) return
    if (running) { queued = true; return }
    running = true
    try {
      await sync(ctx, rawConfig)
      while (queued && !disposed) {
        queued = false
        await sync(ctx, rawConfig)
      }
    } catch (error) {
      state.error = `${why} 同步失败：${error instanceof Error ? error.message : String(error)}`
      ctx.logger?.warn?.(`dsh-headroom-fit: ${state.error}`)
    } finally {
      running = false
    }
  }
  resyncAfterSelection = () => resync('勾选更新')

  /**
   * 加载早期 loader 可能还没结算出预设声明。留下 pending 时按退避重试；
   * 正常启动第一次就成功，不会走到这里。
   * @param {number} attempt 已重试次数
   */
  const retryIfPending = (attempt = 0) => {
    if (disposed || !state.pending || attempt >= 5) return
    setTimeout(() => {
      if (disposed || !state.pending) return
      void resync(`重试#${attempt + 1}`)
      retryIfPending(attempt + 1)
    }, 500 * 2 ** attempt).unref?.()
  }

  ctx.effect(() => {
    void resync('启动')
    retryIfPending()
    const onAdapters = () => void resync('llm/adapters-updated')
    const onVolatile = () => void resync('loader/volatile-update')
    ctx.on?.('llm/adapters-updated', onAdapters)
    ctx.on?.('loader/volatile-update', onVolatile)
    ctx.on?.('settings/document-updated', onVolatile)
    return () => {
      disposed = true
      ctx.off?.('llm/adapters-updated', onAdapters)
      ctx.off?.('loader/volatile-update', onVolatile)
      ctx.off?.('settings/document-updated', onVolatile)
    }
  })

  // 诊断：把推导结果落到文件，避免依赖 logger 是否被宿主转发。
  // 内容变了才写，避免每秒无谓重写同一份文件。
  let lastBody = null
  ctx.effect(() => {
    const flush = () => {
      if (disposed) return
      try {
        const body = JSON.stringify(report(), null, 2)
        if (body === lastBody) return
        lastBody = body
        writeDiagnostics(body)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-headroom-fit: 诊断写入失败 ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const timer = setInterval(flush, 1000)
    timer.unref?.()
    flush()
    return () => clearInterval(timer)
  })

  // 推导完成后打一次日志，便于在宿主日志里 grep。
  let logged = false
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (disposed || logged || state.rows.length === 0) return
      logged = true
      for (const row of state.rows) {
        if (row.status !== 'injected') continue
        ctx.logger?.info?.(
          `dsh-headroom-fit: ${row.provider}/${row.model} W=${row.contextWindow} O=${row.output} `
          + `B=${row.headroom} threshold=${row.threshold} (${row.percent === null ? 'n/a' : (row.percent * 100).toFixed(1) + '%'})`,
        )
      }
    }, 1000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
}

/**
 * 把报告写到 `<profile>/dsh-headroom-fit.json`，便于外部直接核对。
 *
 * 不写进 DSH 自己的日志：logger 未必被转发到磁盘上的桌面日志，而这份报告是
 * 用户要拿去看的确定性证据。文件只含数值与路由，不含会话内容或凭证。
 *
 * @param {string} body 已序列化的报告
 * @returns {string|null} 写入路径
 */
function writeDiagnostics(body) {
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
  return report()
}

/** 供测试：直接读当前策略表。 */
export function currentPolicies() {
  return activePolicies
}

export { thresholdFor, planRoute, findCompactionRow, rewriteNode, composeWithPolicies }
