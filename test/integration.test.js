import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../lib/index.js')
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const STOCK = '@deepseek-ai/dsh-compaction-basic'

function preset(backend = STOCK) {
  return {
    options: {
      id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'standard', order: 1, plugins: [{ id: 'c', name: 'cordis:group', group: true,
        isolate: { compaction: true }, config: [{ id: 'cb', name: backend }] }] },
    },
  }
}

/** 假 registry：复刻 Duplicate 检查，记录注册/注销。 */
function fakeRegistry() {
  const live = new Map()
  const events = []
  return {
    live,
    events,
    async register(def) {
      if (live.has(def.id)) { events.push('REJECT ' + def.id); throw new Error('Duplicate agent preset: ' + def.id) }
      live.set(def.id, def)
      events.push('register ' + def.id)
      return async () => { live.delete(def.id); events.push('dispose ' + def.id) }
    },
    policiesOf(id) {
      const d = live.get(id)
      if (!d) return null
      const g = d.plugins.find((p) => p.name === 'cordis:group')
      return g?.config?.[0]?.config?.modelPolicies ?? null
    },
  }
}

function harness({ backend = STOCK, cloud = false, window = 131072, output = 16384 } = {}) {
  const disp = []
  const reg = fakeRegistry()
  let ready = true
  // 真实 loader 里 Entry.options 是稳定引用，每次 entries() 返回同一批对象。
  // 测试也必须这样，否则原地改声明会被下一次调用覆盖掉。
  const entries = [
    { options: { id: 'llm', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { strata: { baseURL: 'http://127.0.0.1:8080/v1' } } } } },
    preset(backend),
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    inject() {},
    effect(f) { const d = f(); if (typeof d === 'function') disp.push(d); return d },
    on() {}, off() {},
    agentPresets: reg,
    loader: { entries: () => (ready ? entries : []) },
    llm: {
      listProviders: () => cloud ? [{ id: 'strata' }, { id: 'workbuddy' }] : [{ id: 'strata' }],
      listModels: async (p) => p === 'strata' ? [{ id: 'local' }] : [{ id: 'deepseek-v4.1-flash' }],
      resolveModelInfo: async (p) => p === 'strata'
        ? { context: { contextWindow: window }, defaultMaxTokens: output }
        : { context: { contextWindow: 1000000 } },
    },
  }
  return { ctx, reg, entries, setReady(v) { ready = v }, dispose() { for (const d of disp) { try { d() } catch {} } } }
}

async function withProfile(fn) {
  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-'))
  process.env.DSH_PROFILE_DIR = dir
  try { return await fn(dir) } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

const sampleCfg = () => ({ id: 'standard', plugins: [{ id: 'c', name: 'cordis:group', group: true,
  isolate: { compaction: true }, config: [{ id: 'cb', name: STOCK }] }] })

test('真实落地：注册的预设里带 modelPolicies', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)

  const p = h.reg.policiesOf('standard')
  assert.ok(Array.isArray(p) && p.length === 1, '必须把 modelPolicies 注册进去')
  assert.equal(p[0].provider, 'strata')
  assert.equal(p[0].headroomTokens, 9830)
  assert.equal(p[0].maxTokens, 16384, '摘要上限跟随路由输出预留')
  h.dispose()
}))

test('改 loader 原始声明：运行时克隆的预设也能拿到策略', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)

  // dsh-inject 这类插件从 loader 的 options.config.plugins 克隆预设，
  // 所以原始声明本身必须被改写，否则它克隆出来的副本没有 modelPolicies。
  const entry = h.entries.find((e) => e.options?.id === 'preset-standard')
  const group = entry.options.config.plugins.find((p) => p.name === 'cordis:group')
  const mp = group?.config?.[0]?.config?.modelPolicies
  assert.ok(Array.isArray(mp) && mp.length === 1, '原始声明必须带 modelPolicies')
  assert.equal(mp[0].provider, 'strata')
  assert.equal(mp[0].headroomTokens, 9830)
  h.dispose()
}))

test('模拟 dsh-inject：从 loader 克隆后注册，也带策略', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)

  // 复刻 dsh-inject 的 declaredAgentPlugins：从 loader 读 standard 的 plugins
  const entry = h.entries.find((e) => e.options?.id === 'preset-standard')
  const cloned = structuredClone(entry.options.config.plugins)
  await h.reg.register({ id: 'inject-companion', plugins: cloned })

  const p = h.reg.policiesOf('inject-companion')
  assert.ok(Array.isArray(p) && p.length === 1, 'inject-companion 这类克隆预设必须有策略')
  assert.equal(p[0].headroomTokens, 9830)
  h.dispose()
}))

test('重复 sync 不会撞 Duplicate', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const first = [...h.reg.events]
  // 触发第二次同步
  const rep = mod.inspect()
  assert.equal(rep.error, null)
  h.dispose()
  assert.ok(!first.some((e) => e.startsWith('REJECT')), '不应出现 Duplicate')
}))

test('内容没变时不重复注册', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const count1 = h.reg.events.filter((e) => e.startsWith('register')).length
  await tick(2500)   // 定时器会再 sync 一次
  const count2 = h.reg.events.filter((e) => e.startsWith('register')).length
  assert.equal(count1, count2, 'sig 未变时不应重新注册')
  h.dispose()
}))

test('未勾选的云端不写入策略', () => withProfile(async () => {
  const h = harness({ cloud: true })
  mod.apply(h.ctx, {})
  await tick(1500)
  const p = h.reg.policiesOf('standard')
  assert.equal(p.length, 1, '只有本地那条')
  assert.equal(p[0].provider, 'strata')
  h.dispose()
}))

test('勾选表优先于默认', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({ 'workbuddy/deepseek-v4.1-flash': true }))
  const h = harness({ cloud: true })
  mod.apply(h.ctx, {})
  await tick(1500)
  const row = mod.inspect().rows.find((r) => r.provider === 'workbuddy')
  assert.equal(row.selected, true)
  h.dispose()
}))

test('模型消失后勾选被清理', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({ 'gone/x': true, 'strata/local': true }))
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const saved = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.selection.json'), 'utf8'))
  assert.equal(saved['gone/x'], undefined)
  assert.equal(saved['strata/local'], true)
  h.dispose()
}))

test('清单读取失败不清空勾选', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({ 'workbuddy/deepseek-v4.1-flash': true }))
  const h = harness({ cloud: true })
  h.ctx.llm.listModels = async (p) => { if (p === 'workbuddy') throw new Error('not ready'); return [{ id: 'local' }] }
  mod.apply(h.ctx, {})
  await tick(1500)
  const saved = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.selection.json'), 'utf8'))
  assert.equal(saved['workbuddy/deepseek-v4.1-flash'], true)
  h.dispose()
}))

test('后端被换名仍能定位', () => withProfile(async () => {
  const h = harness({ backend: 'some-engine' })
  mod.apply(h.ctx, {})
  await tick(1500)
  const p = h.reg.policiesOf('standard')
  assert.ok(Array.isArray(p) && p.length === 1)
  const def = h.reg.live.get('standard')
  assert.equal(def.plugins[0].config[0].name, 'some-engine', '不改变后端是谁')
  h.dispose()
}))

test('loader 早期为空时重试', () => withProfile(async () => {
  const h = harness()
  h.setReady(false)
  mod.apply(h.ctx, {})
  await tick(300)
  assert.match(mod.inspect().error ?? '', /loader/)
  h.setReady(true)
  await tick(3000)
  assert.equal(mod.inspect().error, null)
  h.dispose()
}))

test('卸载时注销注册过的预设', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  assert.ok(h.reg.live.has('standard'))
  h.dispose()
  await tick(100)
  assert.equal(h.reg.live.size, 0, '卸载后应交还')
}))

test('前端 status 映射完整且无「说明」列', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const cli = readFileSync(root + 'lib/client.js', 'utf8')
  const back = readFileSync(root + 'lib/index.js', 'utf8') + readFileSync(root + 'lib/plan.js', 'utf8')

  const block = cli.slice(cli.indexOf('var STATE'), cli.indexOf('var num'))
  const defined = [...block.matchAll(/^\s{6}'?([\w-]+)'?:\s*\[/gm)].map((m) => m[1])
  const produced = new Set([...back.matchAll(/status:\s*'([\w-]+)'/g)].map((m) => m[1]))
  for (const s of produced) assert.ok(defined.includes(s), `status "${s}" 前端没有映射`)

  assert.ok(/type: 'checkbox'/.test(cli), '每行必须有勾选框')
  assert.ok(!/'说明'/.test(cli), '说明列已移除')
})
