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
 * @param {boolean} [input.selected] 用户是否勾选处理这条路由
 * @param {boolean} [input.isLocal] 端点是否本地（仅展示用）
 * @returns {object} 面板行
 */
export function planRoute(input) {
  const {
    provider, model, modelName,
    contextWindow, defaultMaxTokens, reservedOutput,
    thresholdRatio, defaultHeadroom,
    selected = false, isLocal = true,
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
    selected,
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

  // 容量项 <= 0 表示这个窗口连输出预留都放不下，DSH 会直接抛错。
  // 这种情况必须单独报出来，不能拿负数阈值继续算。
  const messageBudget = contextWindow - output
  if (messageBudget <= 0) {
    return {
      ...base,
      headroom: null,
      headroomSource: 'unavailable',
      threshold: null,
      percent: null,
      status: 'invalid',
      reason: `输出预留 ${output} 已占满 ${contextWindow} 的窗口，没有消息预算（DSH 会拒绝压缩）`,
    }
  }

  const defaultThreshold = thresholdFor(contextWindow, output, defaultHeadroom, thresholdRatio)
  const defaultPercent = defaultThreshold / contextWindow
  const impact = defaultHeadroomImpact(contextWindow, output, thresholdRatio, defaultHeadroom)
  const proposed = deriveHeadroom(contextWindow, output, thresholdRatio)

  // 用户没勾选：完全不处理，只展示当前默认值。
  if (!selected) {
    return {
      ...base,
      headroom: defaultHeadroom,
      headroomSource: 'default',
      proposedHeadroom: proposed,
      threshold: defaultThreshold,
      percent: defaultPercent,
      status: 'off',
      reason: isLocal
        ? '未勾选，保持 DSH 默认'
        : '未勾选（云端），保持 DSH 默认',
      defaultHeadroomImpact: impact,
      effectiveThreshold: defaultThreshold,
      effectiveHeadroom: defaultHeadroom,
    }
  }

  // 勾选了但默认值本来就没影响：不制造无谓差异。
  if (!impact.affected) {
    return {
      ...base,
      headroom: defaultHeadroom,
      headroomSource: 'default',
      proposedHeadroom: proposed,
      threshold: defaultThreshold,
      percent: defaultPercent,
      status: 'no-effect',
      reason: `已勾选，但容量项 ${impact.capacityCap} ≥ 比例项 ${impact.ratioCap}，默认值无影响`,
      defaultHeadroomImpact: impact,
      effectiveThreshold: defaultThreshold,
      effectiveHeadroom: defaultHeadroom,
    }
  }

  const threshold = thresholdFor(contextWindow, output, proposed, thresholdRatio)
  return {
    ...base,
    headroom: proposed,
    headroomSource: 'derived',
    proposedHeadroom: proposed,
    threshold,
    percent: threshold / contextWindow,
    status: 'injected',
    reason: `容量项 ${impact.capacityCap} < 比例项 ${impact.ratioCap}；默认 ${defaultHeadroom} 会损失 ${impact.loss} token，改用推导值 ${proposed}`,
    defaultHeadroomImpact: impact,
    effectiveThreshold: threshold,
    effectiveHeadroom: proposed,
  }
}

/**
 * 判断一个 endpoint 是不是本地/内网。
 *
 * 只对真正的 IP 字面量做网段判断；主机名只认 localhost / .localhost / .local。
 * 早先的版本用 startsWith('fd')、startsWith('10.') 之类判断，会把 fdic.gov、
 * 10.example.com 这类**域名**误判成本地——现在改成先解析成 IP 再看。
 *
 * 读不到地址时返回 true（不知道就当本地，交给用户勾选覆盖）。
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
  // IPv6 字面量在 URL.hostname 里带方括号
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1)
    if (v6 === '::1' || v6 === '0:0:0:0:0:0:0:1') return true
    if (/^f[cd][0-9a-f]{2}:/.test(v6)) return true   // fc00::/7 唯一本地
    if (/^fe[89ab][0-9a-f]:/.test(v6)) return true   // fe80::/10 链路本地
    return false
  }
  // IPv4 字面量
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 !== null) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (a === 127) return true            // 回环
    if (a === 10) return true             // 10/8
    if (a === 192 && b === 168) return true  // 192.168/16
    if (a === 172 && b >= 16 && b <= 31) return true  // 172.16/12
    if (a === 169 && b === 254) return true  // 链路本地
    if (a === 0) return true              // 0.0.0.0
    return false
  }
  // 主机名：只认明确的本地区域名
  if (host === 'localhost') return true
  if (host.endsWith('.localhost')) return true
  if (host.endsWith('.local')) return true
  if (host.endsWith('.internal')) return true
  return false
}
