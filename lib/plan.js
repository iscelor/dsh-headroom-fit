/**
 * 压缩余量的计算。与 @deepseek-ai/dsh-compaction-basic 的公式一致：
 *
 *   阈值 = floor(min(W × ratio, W − O − B))
 *   W = 上下文窗口，O = 输出预留，B = headroomTokens
 *
 * 目标是解出让容量项不再小于比例项的 B：
 *   W − O − B = W × ratio   =>   B = round(W × (1 − ratio)) − O
 */

export const DEFAULTS = { thresholdRatio: 0.8, headroomTokens: 65536 }

export function thresholdFor(W, O, B, ratio) {
  return Math.floor(Math.min(W * ratio, W - O - B))
}

/** 默认余量是否已经把阈值压低了。 */
export function isCapped(W, O, ratio, B) {
  return W - O - B < Math.floor(W * ratio)
}

export function deriveHeadroom(W, O, ratio) {
  const raw = Math.round(W * (1 - ratio)) - O
  return Math.max(0, Math.min(raw, W - O - 1))
}

/**
 * 一条路由的推导结果。
 * @param {{provider:string,model:string,modelName?:string,window?:number,output?:number,
 *          ratio:number,defaultHeadroom:number,selected:boolean,local:boolean}} i
 */
export function planRoute(i) {
  const { provider, model, modelName, window, output, ratio, defaultHeadroom, selected, local } = i
  const row = {
    provider, model, modelName: modelName ?? model,
    window, output,
    ratio, local, selected,
    headroom: null, threshold: null, percent: null, status: 'unknown', reason: '',
  }

  if (!(window > 0)) {
    row.reason = '拿不到上下文窗口'
    return row
  }
  // 窗口连输出预留都放不下：DSH 会拒绝压缩，别算出负数阈值。
  if (output >= window) {
    row.status = 'invalid'
    row.reason = `输出预留 ${output} ≥ 窗口 ${window}，没有消息预算`
    return row
  }

  const base = thresholdFor(window, output, defaultHeadroom, ratio)
  row.headroom = defaultHeadroom
  row.threshold = base
  row.percent = base / window

  if (!selected) {
    row.status = 'off'
    row.reason = local ? '未勾选' : '未勾选（云端）'
    return row
  }
  if (!isCapped(window, output, ratio, defaultHeadroom)) {
    row.status = 'no-effect'
    row.reason = '默认余量没有压低阈值，无需改动'
    return row
  }

  const B = deriveHeadroom(window, output, ratio)
  const th = thresholdFor(window, output, B, ratio)
  row.headroom = B
  row.threshold = th
  row.percent = th / window
  row.status = 'injected'
  row.reason = `默认 ${defaultHeadroom} 会把阈值压到 ${base}，改用 ${B}`
  return row
}

/**
 * 回环 / 私网 / 本地区域名算本地。
 *
 * 只对 IP 字面量判网段，域名只看后缀——早先用 startsWith('fd')、startsWith('10.')
 * 会把 fdic.gov、10.example.com 这类域名误判成本地。
 *
 * 没地址时返回 false：账号型 provider（如 workbuddy）不暴露 baseURL，但它是云端。
 * 判不出来就按云端处理（默认不勾选），用户要处理它自己勾上即可。
 */
export function isLocalEndpoint(baseURL) {
  const raw = String(baseURL ?? '').trim()
  if (raw === '') return false
  let host
  try {
    host = new URL(raw).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host.startsWith('[')) {
    const v6 = host.slice(1, -1)
    return v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6)
  }
  const v4 = /^(\d+)\.(\d+)\./.exec(host)
  if (v4) {
    const a = +v4[1], b = +v4[2]
    return a === 127 || a === 10 || a === 0
      || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
      || (a === 169 && b === 254)
  }
  return host === 'localhost' || /\.(localhost|local|internal)$/.test(host)
}
