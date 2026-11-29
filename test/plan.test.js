import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, thresholdFor, isCapped, deriveHeadroom, planRoute, isLocalEndpoint } from '../lib/plan.js'

test('thresholdFor 与手算一致', () => {
  const cases = [
    [131072, 16384, 65536, 0.8, 49152],
    [131072, 16384, 9830, 0.8, 104857],
    [1000000, 0, 65536, 0.8, 800000],
    [409600, 16384, 65536, 0.8, 327680],
  ]
  for (const [W, O, B, r, want] of cases) assert.equal(thresholdFor(W, O, B, r), want, `W=${W} B=${B}`)
})

test('deriveHeadroom 让容量项与比例项相等', () => {
  assert.equal(deriveHeadroom(131072, 16384, 0.8), 9830)
  assert.equal(deriveHeadroom(262144, 16384, 0.8), 36045)
  assert.equal(deriveHeadroom(1000000, 0, 0.8), 200000)
})

test('deriveHeadroom 负值归零且不越界', () => {
  assert.equal(deriveHeadroom(32768, 16384, 0.8), 0)
  assert.equal(deriveHeadroom(1000, 5000, 0.8), 0)
  // 保证容量项 > 0
  const B = deriveHeadroom(32768, 16384, 0.8)
  assert.ok(32768 - 16384 - B > 0)
})

test('isCapped 在分界点两侧翻转', () => {
  assert.equal(isCapped(400000, 16384, 0.8, 65536), true)
  assert.equal(isCapped(409600, 16384, 0.8, 65536), false)
  assert.equal(isCapped(500000, 16384, 0.8, 65536), false)
  assert.equal(isCapped(1000000, 0, 0.8, 65536), false)
})

test('isLocalEndpoint 不把域名误判成本地', () => {
  for (const u of ['https://fdic.gov', 'https://10.example.com', 'https://127.example.com',
    'https://fcbarcelona.com', 'https://api.deepseek.com', 'https://8.8.8.8']) {
    assert.equal(isLocalEndpoint(u), false, u)
  }
  for (const u of ['http://127.0.0.1:8080', 'http://10.1.2.3', 'http://192.168.0.1',
    'http://172.16.0.1', 'http://localhost:1234', 'http://box.local', 'http://[::1]:8080']) {
    assert.equal(isLocalEndpoint(u), true, u)
  }
  // 没地址按云端处理，不默认勾选
  assert.equal(isLocalEndpoint(''), false)
  assert.equal(isLocalEndpoint('not-a-url'), false)
})

test('planRoute 本地路由：勾选后注入', () => {
  const r = planRoute({
    provider: 'strata', model: 'local', window: 131072, output: 16384,
    ratio: 0.8, defaultHeadroom: 65536, selected: true, local: true,
  })
  assert.equal(r.status, 'injected')
  assert.equal(r.headroom, 9830)
  assert.equal(r.threshold, 104857)
})

test('planRoute 未勾选：保持默认', () => {
  const r = planRoute({
    provider: 'p', model: 'm', window: 131072, output: 16384,
    ratio: 0.8, defaultHeadroom: 65536, selected: false, local: true,
  })
  assert.equal(r.status, 'off')
  assert.equal(r.headroom, 65536)
  assert.equal(r.threshold, 49152)
})

test('planRoute 勾选但默认值无影响：no-effect', () => {
  const r = planRoute({
    provider: 'p', model: 'm', window: 1000000, output: 0,
    ratio: 0.8, defaultHeadroom: 65536, selected: true, local: false,
  })
  assert.equal(r.status, 'no-effect')
  assert.equal(r.headroom, 65536)
  assert.equal(r.threshold, 800000)
})

test('planRoute 输出预留占满窗口：invalid 而不是负数', () => {
  const r = planRoute({
    provider: 'p', model: 'm', window: 16000, output: 16384,
    ratio: 0.8, defaultHeadroom: 65536, selected: true, local: true,
  })
  assert.equal(r.status, 'invalid')
  assert.equal(r.threshold, null)
})

test('planRoute 缺少窗口：unknown', () => {
  const r = planRoute({ provider: 'p', model: 'm', window: undefined, output: 0, ratio: 0.8, defaultHeadroom: 65536, selected: true, local: true })
  assert.equal(r.status, 'unknown')
  assert.equal(r.threshold, null)
})
