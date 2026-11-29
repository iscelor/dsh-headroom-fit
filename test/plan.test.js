import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, thresholdFor, defaultHeadroomImpact, deriveHeadroom, planRoute } from '../lib/plan.js'

test('DEFAULTS 与 compaction-basic 的缺省值一致', () => {
  assert.equal(DEFAULTS.thresholdRatio, 0.8)
  assert.equal(DEFAULTS.retainRatio, 0.16)
  assert.equal(DEFAULTS.headroomTokens, 65536)
})

test('thresholdFor 与手算逐例对齐', () => {
  const cases = [
    // [W, O, B, ratio, expected]
    [131072, 16384, 65536, 0.8, 49152],   // 容量项成为天花板
    [131072, 16384, 9830, 0.8, 104857],   // 推导后回到比例项
    [1000000, 0, 65536, 0.8, 800000],     // 比例项成为天花板
    [32768, 16384, 0, 0.8, 16384],        // 极窄窗口 + 零余量
    [409600, 16384, 65536, 0.8, 327680],  // 分界点：两项相等
    [262144, 16384, 65536, 0.8, 180224],  // 分界点以下：仍有损失
  ]
  for (const [W, O, B, ratio, expected] of cases) {
    assert.equal(thresholdFor(W, O, B, ratio), expected, `W=${W} O=${O} B=${B}`)
  }
})

test('thresholdFor 是取较小值：余量足够小时结果与余量无关', () => {
  const W = 1000000
  const ratio = 0.8
  const O = 0
  // 只要容量项（W−O−B）仍大于比例项，结果就恒等于比例项
  assert.equal(thresholdFor(W, O, 0, ratio), 800000)
  assert.equal(thresholdFor(W, O, 65536, ratio), 800000)
  assert.equal(thresholdFor(W, O, 134464, ratio), 800000)  // 容量项刚好 = 800000−65536... 仍大于
})

test('thresholdFor 在余量把容量项压到比例项以下时改由容量项决定', () => {
  const W = 1000000
  const ratio = 0.8
  const O = 0
  // 容量项 = 1000000 − 0 − 500000 = 500000 < 比例项 800000
  assert.equal(thresholdFor(W, O, 500000, ratio), 500000)
})

test('defaultHeadroomImpact 在分界点两侧正确翻转', () => {
  const ratio = 0.8
  const B = 65536
  const O = 16384
  // 分界点约在 W = 5 × (B + O) = 409600（受 floor 影响有 ±1 的抖动）

  const clearlyBelow = defaultHeadroomImpact(400000, O, ratio, B)
  const at = defaultHeadroomImpact(409600, O, ratio, B)
  const clearlyAbove = defaultHeadroomImpact(500000, O, ratio, B)

  assert.equal(clearlyBelow.affected, true, '分界点下方应判定受影响')
  assert.equal(at.affected, false, '分界点上应判定无影响')
  assert.equal(clearlyAbove.affected, false, '分界点上方应判定无影响')

  // 损失 = 比例项 − 容量项
  assert.equal(clearlyBelow.loss, clearlyBelow.ratioCap - clearlyBelow.capacityCap)
  assert.ok(clearlyBelow.loss > 0)
  assert.equal(at.loss, 0)
  assert.equal(clearlyAbove.loss, 0)
})

test('defaultHeadroomImpact 的 affected 与 loss > 0 始终一致', () => {
  for (let W = 50000; W <= 1200000; W += 25000) {
    const impact = defaultHeadroomImpact(W, 16384, 0.8, 65536)
    assert.equal(impact.affected, impact.loss > 0, `W=${W} affected 与 loss 不一致`)
  }
})

test('defaultHeadroomImpact 在大窗口下不产生损失', () => {
  const impact = defaultHeadroomImpact(1000000, 0, 0.8, 65536)
  assert.equal(impact.affected, false)
  assert.equal(impact.loss, 0)
  assert.equal(impact.ratioCap, 800000)
  assert.equal(impact.capacityCap, 934464)
})

test('deriveHeadroom 让容量项与比例项相等', () => {
  const cases = [
    [131072, 16384, 0.8, 9830],
    [262144, 16384, 0.8, 36045],
    [409600, 16384, 0.8, 65536],
    [1000000, 0, 0.8, 200000],
  ]
  for (const [W, O, ratio, expected] of cases) {
    assert.equal(deriveHeadroom(W, O, ratio), expected, `W=${W} O=${O}`)
  }
})

test('deriveHeadroom 在推导值为负时归零', () => {
  // W * 0.2 = 6553.6，减去 16384 输出预留后为负
  assert.equal(deriveHeadroom(32768, 16384, 0.8), 0)
  // 极端：窗口全部被输出预留吃掉
  assert.equal(deriveHeadroom(1000, 5000, 0.8), 0)
})

test('deriveHeadroom 保证容量项为正', () => {
  const W = 32768
  const O = 16384
  const B = deriveHeadroom(W, O, 0.8)
  assert.equal(B, 0)
  assert.ok(W - O - B > 0, '容量项必须为正，否则 compaction-basic 会抛错')
})

test('planRoute 对真实本地路由给出注入结论', () => {
  const row = planRoute({
    provider: 'strata',
    model: 'local',
    contextWindow: 131072,
    defaultMaxTokens: 16384,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
    selected: true,
  })
  assert.equal(row.status, 'injected')
  assert.equal(row.headroomSource, 'derived')
  assert.equal(row.headroom, 9830)
  assert.equal(row.threshold, 104857)
  assert.equal(row.outputSource, 'adapter')
  assert.equal(row.percent, 104857 / 131072)
  assert.match(row.reason, /49152/)
  assert.match(row.reason, /55705/)
})

test('planRoute 未勾选时完全不处理', () => {
  const row = planRoute({
    provider: 'strata',
    model: 'local',
    contextWindow: 131072,
    defaultMaxTokens: 16384,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
    selected: false,
  })
  assert.equal(row.status, 'off')
  assert.equal(row.headroom, 65536, '未勾选时保持 DSH 默认')
  assert.equal(row.threshold, 49152)
})

test('planRoute 勾选了但默认值无影响时标 no-effect', () => {
  const row = planRoute({
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    contextWindow: 1000000,
    defaultMaxTokens: undefined,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
    selected: true,
  })
  assert.equal(row.status, 'no-effect')
  assert.equal(row.headroomSource, 'default')
  assert.equal(row.headroom, 65536, '不需要介入时应沿用 DSH 默认，不制造差异')
  assert.equal(row.threshold, 800000)
  assert.equal(row.output, 0)
  assert.equal(row.outputSource, 'unset', '适配器未声明时必须是 unset，不能拿目录值冒充')
})

test('planRoute 优先使用请求头 maxTokens 作为输出预留', () => {
  const row = planRoute({
    provider: 'p',
    model: 'm',
    contextWindow: 1000000,
    defaultMaxTokens: 8192,
    reservedOutput: 32768,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
  })
  assert.equal(row.output, 32768)
  assert.equal(row.outputSource, 'envelope')
})

test('planRoute 在缺少窗口时给出 unknown 而不是猜数', () => {
  const row = planRoute({
    provider: 'p',
    model: 'm',
    contextWindow: undefined,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
  })
  assert.equal(row.status, 'unknown')
  assert.equal(row.contextSource, 'unavailable')
  assert.equal(row.threshold, null)
  assert.equal(row.headroom, null)
  assert.equal(row.percent, null)
})

test('planRoute 尊重预设里读到的非默认比例', () => {
  const row = planRoute({
    provider: 'strata',
    model: 'local',
    contextWindow: 131072,
    defaultMaxTokens: 16384,
    thresholdRatio: 0.7,
    defaultHeadroom: 65536,
    selected: true,
  })
  // B* = round(131072 * 0.3) - 16384 = 39322 - 16384 = 22938
  assert.equal(row.headroom, 22938)
  // 阈值 = floor(min(131072*0.7, 131072-16384-22938)) = floor(min(91750.4, 91750)) = 91750
  assert.equal(row.threshold, 91750)
  assert.equal(row.status, 'injected')
})

test('planRoute 的 headroom 下限为 0 且阈值仍可计算', () => {
  const row = planRoute({
    provider: 'p',
    model: 'tiny',
    contextWindow: 32768,
    defaultMaxTokens: 16384,
    thresholdRatio: 0.8,
    defaultHeadroom: 65536,
    selected: true,
  })
  assert.equal(row.headroom, 0)
  assert.equal(row.threshold, 16384)
  assert.equal(row.status, 'injected')
})

test('planRoute 派生值总是不劣于默认值', () => {
  const cases = [
    [131072, 16384], [262144, 16384], [32768, 16384],
    [409600, 16384], [500000, 0], [1000000, 0], [200000, 8192],
  ]
  for (const [W, O] of cases) {
    const row = planRoute({
      provider: 'p', model: 'm', contextWindow: W, defaultMaxTokens: O,
      thresholdRatio: 0.8, defaultHeadroom: 65536, selected: true,
    })
    const withDefault = thresholdFor(W, O, 65536, 0.8)
    assert.ok(row.threshold >= withDefault, `W=${W} O=${O}：生效阈值不应低于沿用默认值时的阈值`)
  }
})

test('planRoute 输出预留占满窗口时标 invalid', () => {
  const row = planRoute({
    provider: 'p', model: 'm', contextWindow: 16000, defaultMaxTokens: 16384,
    thresholdRatio: 0.8, defaultHeadroom: 65536, selected: true,
  })
  assert.equal(row.status, 'invalid')
  assert.equal(row.threshold, null, '不能返回负数阈值')
  assert.match(row.reason, /没有消息预算/)
})
