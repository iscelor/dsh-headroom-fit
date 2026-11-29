import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../lib/index.js')
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

const STOCK = '@deepseek-ai/dsh-compaction-basic'

function preset(backend = STOCK) {
  return {
    options: {
      id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        plugins: [{ id: 'c', name: 'cordis:group', group: true, isolate: { compaction: true },
          config: [{ id: 'cb', name: backend }] }],
      },
    },
  }
}

function harness({ backend = STOCK, cloud = false, window = 131072, output = 16384 } = {}) {
  const disp = []
  const box = { hook: null }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    inject(n, cb) {
      if (n.includes('webServer')) {
        cb({ effect(f) { const d = f(); if (typeof d === 'function') disp.push(d); return d },
          webServer: { register() { return () => {} } },
          connection: { admit: () => ({}) } })
      }
    },
    effect(f) { const d = f(); if (typeof d === 'function') disp.push(d); return d },
    on(n, f) { if (n === 'internal/config') box.hook = f },
    off() {},
    loader: {
      entries: () => [
        { options: { id: 'llm', name: '@deepseek-ai/dsh-llm-pi-ai',
          config: { providers: { strata: { baseURL: 'http://127.0.0.1:8080/v1' } } } } },
        preset(backend),
      ],
    },
    llm: {
      listProviders: () => cloud ? [{ id: 'strata' }, { id: 'cloud' }] : [{ id: 'strata' }],
      listModels: async (p) => p === 'strata' ? [{ id: 'local' }] : [{ id: 'big' }],
      resolveModelInfo: async (p) => p === 'strata'
        ? { context: { contextWindow: window }, defaultMaxTokens: output }
        : { context: { contextWindow: 1000000 } },
    },
  }
  return { ctx, box, dispose() { for (const d of disp) { try { d() } catch {} } } }
}

/** 用临时 profile 目录跑一段，返回 helpers。 */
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

const rewriteTo = (hook, cfg) => hook({ entry: { options: { id: 'preset-standard' } } }, () => structuredClone(cfg))
const policiesOf = (out) => out?.plugins?.[0]?.config?.[0]?.config?.modelPolicies
const sampleCfg = () => ({ id: 'standard', plugins: [{ id: 'c', name: 'cordis:group', group: true,
  isolate: { compaction: true }, config: [{ id: 'cb', name: STOCK }] }] })

test('启动竞态：磁盘缓存让预设立即拿到策略', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.policies.json'), JSON.stringify({
    policies: [{ provider: 'strata', model: 'local', headroomTokens: 9830, maxTokens: 16384 }],
  }))
  const h = harness()
  mod.apply(h.ctx, {})
  // 不等异步扫描，立刻构造
  const early = policiesOf(rewriteTo(h.box.hook, sampleCfg()))
  assert.ok(Array.isArray(early) && early.length === 1, '必须从磁盘缓存读到策略')
  assert.equal(early[0].headroomTokens, 9830)
  h.dispose()
}))

test('异步扫描后覆盖缓存', () => withProfile(async (dir) => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const saved = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.policies.json'), 'utf8'))
  assert.equal(saved.policies[0].headroomTokens, 9830)
  assert.equal(saved.policies[0].maxTokens, 16384, '摘要上限应跟随路由的输出预留')
  h.dispose()
}))

test('只对勾选的本地模型生效', () => withProfile(async () => {
  const h = harness({ cloud: true })
  mod.apply(h.ctx, {})
  await tick(1500)
  const rep = mod.inspect()
  const local = rep.rows.find((r) => r.provider === 'strata')
  const cloud = rep.rows.find((r) => r.provider === 'cloud')
  assert.equal(local.selected, true)
  assert.equal(local.status, 'injected')
  assert.equal(cloud.selected, false)
  assert.equal(cloud.status, 'off')
  assert.deepEqual(rep.policies.map((p) => p.provider), ['strata'])
  h.dispose()
}))

test('勾选表优先于默认值', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({ 'cloud/big': true }))
  const h = harness({ cloud: true })
  mod.apply(h.ctx, {})
  await tick(1500)
  const cloud = mod.inspect().rows.find((r) => r.provider === 'cloud')
  assert.equal(cloud.selected, true, '用户的显式选择必须优先')
  h.dispose()
}))

test('模型消失后勾选记录被清理', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({
    'gone/x': true, 'strata/local': true,
  }))
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const saved = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.selection.json'), 'utf8'))
  assert.equal(saved['gone/x'], undefined)
  assert.equal(saved['strata/local'], true)
  h.dispose()
}))

test('模型清单读取失败的 provider 不清空勾选', () => withProfile(async (dir) => {
  writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'), JSON.stringify({ 'cloud/big': true }))
  const h = harness({ cloud: true })
  h.ctx.llm.listModels = async (p) => { if (p === 'cloud') throw new Error('not ready'); return [{ id: 'local' }] }
  mod.apply(h.ctx, {})
  await tick(1500)
  const saved = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.selection.json'), 'utf8'))
  assert.equal(saved['cloud/big'], true, '读取失败不等于模型消失')
  h.dispose()
}))

test('后端被第三方插件换名后仍然工作', () => withProfile(async () => {
  const h = harness({ backend: 'some-engine' })
  mod.apply(h.ctx, {})
  await tick(1500)
  const out = rewriteTo(h.box.hook, { id: 'standard', plugins: [{ id: 'c', name: 'cordis:group',
    group: true, isolate: { compaction: true }, config: [{ id: 'cb', name: 'some-engine' }] }] })
  const engine = out.plugins[0].config[0]
  assert.equal(engine.name, 'some-engine', '不改变后端是谁')
  assert.equal(policiesOf({ plugins: [{ config: [engine] }] })?.[0]?.provider, 'strata')
  h.dispose()
}))

test('改写不改原对象', () => withProfile(async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1500)
  const input = sampleCfg()
  const out = rewriteTo(h.box.hook, input)
  assert.notEqual(out, input)
  assert.equal(input.plugins[0].config[0].config, undefined, '原对象不应被污染')
  h.dispose()
}))

test('loader 早期为空时自动重试', () => withProfile(async () => {
  const h = harness()
  const real = h.ctx.loader.entries
  let ready = false
  h.ctx.loader.entries = () => ready ? real() : []
  mod.apply(h.ctx, {})
  await tick(300)
  assert.match(mod.inspect().error ?? '', /loader/, '第一轮应报 loader 未就绪')
  ready = true
  await tick(3000)
  assert.equal(mod.inspect().error, null, '重试后应成功')
  h.dispose()
}))

test('诊断文件写盘', () => withProfile(async (dir) => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(2500)
  const f = join(dir, 'dsh-headroom-fit.json')
  assert.ok(existsSync(f), '诊断文件应存在')
  const d = JSON.parse(readFileSync(f, 'utf8'))
  assert.equal(d.ok, true)
  assert.equal(d.rows.find((r) => r.provider === 'strata').threshold, 104857)
  h.dispose()
}))

test('前端 status 映射覆盖后端所有取值', async () => {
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
})
