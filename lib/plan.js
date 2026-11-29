/**
 * 压缩余量的核心计算：与 @deepseek-ai/dsh-compaction-basic 的公式逐字对齐。
 *
 * 阈值 = floor(min(W × thresholdRatio, W − O − B))
 *   W = 上下文窗口（适配器报的真值）
 *   O = 输出预留（请求头 maxTokens ?? 适配器 defaultMaxTokens ?? 0）
 *   B = headroomTokens
 *
 * 本文件不含任何"某个模型应该用多少"的写死值：B 是解出来的，
 * 判据是算出来的，只有 DSH 自己的默认常量（0.8 / 0.16 / 65536）作为缺省兜底。
 */

/** 与 compaction-basic 一致的缺省值。仅在配置里读不到时使用。 */
export const DEFAULTS = Object.freeze({
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  headroomTokens: 65536,
})

/**
 * 与 compaction-basic 的 resolveCompactSpec 同式的阈值。
 * @param {number} contextWindow 上下文窗口
 * @param {number} reservedOutput 输出预留 O
 * @param {number} headroomTokens 余量 B
 * @param {number} thresholdRatio 比例
 * @returns {number} 触发阈值（整数 token）
 */
export function thresholdFor(contextWindow, reservedOutput, headroomTokens, thresholdRatio) {
  const messageBudget = contextWindow - reservedOutput
  const pressureBudget = messageBudget - headroomTokens
  return Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
}

/**
 * 默认余量（65536）是否已经开始压缩阈值。
 *
 * 判据来自公式本身：容量项 W − O − 65536 小于比例项 W × ratio 时，
 * 默认值就成了天花板。等价于 W × (1 − ratio) < 65536 + O。
 *
 * @param {number} contextWindow 上下文窗口
 * @param {number} reservedOutput 输出预留
 * @param {number} thresholdRatio 比例
 * @param {number} defaultHeadroom DSH 的默认余量
 * @returns {{ affected: boolean, ratioCap: number, capacityCap: number, loss: number }}
 */
export function defaultHeadroomImpact(contextWindow, reservedOutput, thresholdRatio, defaultHeadroom) {
  const ratioCap = Math.floor(contextWindow * thresholdRatio)
  const capacityCap = contextWindow - reservedOutput - defaultHeadroom
  const affected = capacityCap < ratioCap
  return {
    affected,
    ratioCap,
    capacityCap,
    // 被默认值吃掉多少可用窗口（正数表示有损失）
    loss: affected ? ratioCap - Math.max(0, capacityCap) : 0,
  }
}

/**
 * 推导"刚好不浪费窗口"的余量：让容量项与比例项相等。
 *
 *   W − O − B = W × ratio   =>   B = round(W × (1 − ratio)) − O
 *
 * 下界 0（不能为负），且必须让容量项保持为正：B ≤ W − O − 1。
 *
 * @param {number} contextWindow 上下文窗口
 * @param {number} reservedOutput 输出预留
 * @param {number} thresholdRatio 比例
 * @returns {number} 推导出的 headroomTokens
 */
export function deriveHeadroom(contextWindow, reservedOutput, thresholdRatio) {
  const raw = Math.round(contextWindow * (1 - thresholdRatio)) - reservedOutput
  const ceiling = contextWindow - reservedOutput - 1
  if (ceiling <= 0) return 0
  return Math.max(0, Math.min(raw, ceiling))
}

/**
 * 一条路由的完整推导结果。面板的每一列都从这里来。
 * @param {object} input
 * @param {string} input.provider provider 路由键
 * @param {string} input.model 模型 id
 * @param {string} [input.modelName] 展示名
 * @param {number|undefined} input.contextWindow 适配器报的窗口
 * @param {number|undefined} input.defaultMaxTokens 适配器报的输出默认上限
 * @param {number|undefined} input.reservedOutput 请求 envelope 上的 maxTokens
 * @param {number} input.thresholdRatio 比例
 * @param {number} input.defaultHeadroom DSH 默认余量
 * @returns {object} 面板行
 */
export function planRoute(input) {
  const {
    provider, model, modelName,
    contextWindow, defaultMaxTokens, reservedOutput,
    thresholdRatio, defaultHeadroom,
    localOnly = true, isLocal = true,
  } = input

  // 输出预留与 DSH 同源：请求头 maxTokens 优先，其次适配器默认，最后 0。
  const output = reservedOutput ?? defaultMaxTokens ?? 0
  const outputSource = reservedOutput !== undefined
    ? 'envelope'
    : defaultMaxTokens !== undefined ? 'adapter' : 'unset'

  const base = {
    provider,
    model,
    modelName: modelName ?? model,
    contextWindow,
    contextSource: contextWindow === undefined ? 'unavailable' : 'adapter',
    output,
    outputSource,
    thresholdRatio,
    isLocal,
  }

  if (contextWindow === undefined || contextWindow <= 0) {
    return {
      ...base,
      headroom: null,
      headroomSource: 'unavailable',
      threshold: null,
      percent: null,
      status: 'unknown',
      reason: '没有上下文窗口，无法推导',
    }
  }

  const impact = defaultHeadroomImpact(contextWindow, output, thresholdRatio, defaultHeadroom)
  const proposed = deriveHeadroom(contextWindow, output, thresholdRatio)
  const threshold = thresholdFor(contextWindow, output, defaultHeadroom, thresholdRatio)
  const percent = contextWindow > 0 ? threshold / contextWindow : null

  // 只处理本地路由：云端窗口大，默认值本来就不影响阈值，改它没有意义。
  if (localOnly && !isLocal) {
    return {
      ...base,
      headroom: defaultHeadroom,
      headroomSource: 'default',
      proposedHeadroom: proposed,
      threshold,
      percent,
      status: 'cloud',
      reason: `云端路由，不处理（默认 ${defaultHeadroom}，阈值 ${threshold}）`,
      defaultHeadroomImpact: impact,
      effectiveThreshold: threshold,
      effectiveHeadroom: defaultHeadroom,
    }
  }

  // 需要介入才用推导值，否则沿用 DSH 默认，不制造无谓差异。
  const effective = impact.affected ? proposed : defaultHeadroom
  const effectiveThreshold = thresholdFor(contextWindow, output, effective, thresholdRatio)

  return {
    ...base,
    // headroom 列展示的是「当前真正生效的值」，来源标注它是推导的还是 DSH 默认。
    headroom: effective,
    headroomSource: impact.affected ? 'derived' : 'default',
    proposedHeadroom: proposed,
    threshold: effectiveThreshold,
    percent: contextWindow > 0 ? effectiveThreshold / contextWindow : null,
    status: impact.affected ? 'injected' : 'default',
    reason: impact.affected
      ? `容量项 ${impact.capacityCap} < 比例项 ${impact.ratioCap}；默认 ${defaultHeadroom} 会损失 ${impact.loss} token，改用推导值 ${proposed}`
      : `容量项 ${impact.capacityCap} ≥ 比例项 ${impact.ratioCap}；默认 ${defaultHeadroom} 无影响，保持不动`,
    defaultHeadroomImpact: impact,
    effectiveThreshold,
    effectiveHeadroom: effective,
  }
}

/**
 * 判断一个 endpoint 是不是本地/内网。
 *
 * 与 dsh-live-compact 同一套规则：回环、私网段、.local、无主机名都算本地；
 * 读不到地址也算本地（宁可多管一个，也不漏掉真正需要处理的本地模型）。
 *
 * @param {string} baseURL provider 的 endpoint
 * @returns {boolean}
 */
export function isLocalEndpoint(baseURL) {
  const raw = String(baseURL ?? '').trim()
  if (raw === '') return true
  let host = ''
  try {
    host = new URL(raw).hostname.toLowerCase()
  } catch {
    return true
  }
  if (host === '') return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  // IPv6 回环
  if (host === '::1' || host === '[::1]') return true
  if (host.startsWith('127.')) return true
  if (host.startsWith('10.')) return true
  if (host.startsWith('192.168.')) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  // 0.0.0.0 / IPv6 本地前缀
  if (host === '0.0.0.0') return true
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true
  return false
}
