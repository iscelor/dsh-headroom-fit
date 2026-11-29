import { test } from 'node:test'
import assert from 'node:assert/strict'

const STOCK = '@deepseek-ai/dsh-compaction-basic'
const GROUP = 'cordis:group'

/** 构造一份预设组合；compactionName 可换成任何后端名。 */
function preset(compactionName, { isolate = true } = {}) {
  return [{
    options: {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        order: 1,
        plugins: [
          { id: 'persona', name: '@deepseek-ai/dsh-persona' },
          {
            id: 'compaction',
            name: GROUP,
            group: true,
            ...(isolate ? { isolate: { compaction: true } } : {}),
            config: [
              { id: 'engine', name: compactionName },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
  }]
}

/** 建一个假 ctx：可指定 compaction 行名、register 延迟、registry 重复检查。 */
function harness({ compactionName = STOCK, registerDelay = 0, isolate = true } = {}) {
  const live = new Map()
  const events = []
  const handlers = new Map()
  const registered = []

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    inject() {},
    effect(fn) { return fn() },
    on(n, f) { handlers.set(n, f) },
    off(n) { handlers.delete(n) },
    loader: { entries: () => preset(compactionName, { isolate }) },
    llm: {
      listProviders: () => [{ id: 'strata' }],
      listModels: async () => [{ id: 'local' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 131072 }, defaultMaxTokens: 16384 }),
    },
    agentPresets: {
      async register(def) {
        if (registerDelay) await new Promise(r => setTimeout(r, registerDelay))
        if (live.has(def.id)) {
          events.push('REJECT ' + def.id)
          throw new Error('Duplicate agent preset: ' + def.id)
        }
        live.set(def.id, true)
        events.push('register ' + def.id)
        registered.push(def)
        return async () => { live.delete(def.id); events.push('dispose ' + def.id) }
      },
    },
  }
  return { ctx, live, events, handlers, registered }
}

const mod = await import('../lib/index.js')
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))

test('结构匹配：stock 后端仍然被找到', async () => {
  const { ctx, registered } = harness({ compactionName: STOCK })
  mod.apply(ctx, {})
  await tick(60)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'standard+')
  assert.equal(mod.inspect().error, null)
})

test('结构匹配：后端被 dsh-live-compact 换掉后仍然工作', async () => {
  const { ctx, registered } = harness({ compactionName: 'dsh-live-compact' })
  mod.apply(ctx, {})
  await tick(60)
  assert.equal(registered.length, 1, '换了后端名也必须能注册派生预设')
  assert.equal(registered[0].id, 'standard+')
  const group = registered[0].plugins.find(p => p.name === GROUP)
  const engine = group.config[0]
  assert.equal(engine.name, 'dsh-live-compact', '不改变原后端是谁')
  assert.deepEqual(engine.config.modelPolicies.map(p => p.provider + '/' + p.model), ['strata/local'])
  assert.equal(mod.inspect().error, null)
})

test('结构匹配：其他第三方后端名也能工作', async () => {
  const { ctx, registered } = harness({ compactionName: 'some-other-engine' })
  mod.apply(ctx, {})
  await tick(60)
  assert.equal(registered.length, 1)
  assert.equal(mod.inspect().error, null)
})

test('结构匹配：modelPolicies 写在第一个后端行上，不碰其余行', async () => {
  const { ctx, registered } = harness({ compactionName: 'dsh-live-compact' })
  mod.apply(ctx, {})
  await tick(60)
  const group = registered[0].plugins.find(p => p.name === GROUP)
  assert.ok(Array.isArray(group.config[0].config.modelPolicies))
  const other = group.config.find(r => r.name === '@deepseek-ai/dsh-command-compact')
  assert.equal(other.config, undefined, '其他行不应被写入 config')
})

test('并发同步不再撞 Duplicate，且最终有且只有一个派生预设', async () => {
  // register 慢到能把两次 sync 的窗口拉开
  const { ctx, handlers, live } = harness({ registerDelay: 30 })
  mod.apply(ctx, {})
  await tick(120)

  assert.deepEqual([...live.keys()], ['standard+'], '启动后应有一个派生预设')

  // 模拟 llm/adapters-updated 与 loader/volatile-update 几乎同时到达
  handlers.get('llm/adapters-updated')()
  handlers.get('loader/volatile-update')()

  await tick(400)
  assert.deepEqual([...live.keys()], ['standard+'], '并发结束后派生预设必须仍然存在')
  assert.equal(mod.inspect().error, null, '不应留下 Duplicate 错误')
})

test('连续多次触发最终收敛到一个派生预设', async () => {
  const { ctx, handlers, live } = harness({ registerDelay: 5 })
  mod.apply(ctx, {})
  await tick(80)

  for (let i = 0; i < 5; i++) {
    handlers.get('llm/adapters-updated')()
    handlers.get('loader/volatile-update')()
  }
  await tick(500)
  assert.deepEqual([...live.keys()], ['standard+'])
  assert.equal(mod.inspect().error, null)
})

test('禁用后注销全部派生预设', async () => {
  const { ctx, live } = harness()
  mod.apply(ctx, { enabled: true })
  await tick(60)
  assert.equal(live.size, 1)

  const disabled = harness()
  mod.apply(disabled.ctx, { enabled: false })
  await tick(60)
  assert.equal(disabled.live.size, 0, '禁用状态下不应注册任何预设')
  assert.equal(mod.inspect().error, '插件已禁用')
})

test('没有 compaction 组时给出明确错误而不是静默失效', async () => {
  const { ctx } = harness()
  ctx.loader.entries = () => [{
    options: {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'standard', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] },
    },
  }]
  mod.apply(ctx, {})
  await tick(60)
  assert.match(mod.inspect().error ?? '', /compaction/)
})

test('promoteToDefault 不再是配置项（避免假开关）', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const patch = readFileSync(root + 'cordis.patch.yml', 'utf8')
  assert.ok(!patch.includes('promoteToDefault'), 'patch 里不应再出现未实现的开关')
})

test('dsh.client 不再声明不存在的 ui-slots 包', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'))
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.inject, undefined, 'inject 只能列真实包；ui-slots 是前端静态模块，不是包')
})

test('诊断文件写到 DSH_PROFILE_DIR，内容可直接核对', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-test-'))
  process.env.DSH_PROFILE_DIR = dir
  try {
    const { ctx } = harness()
    mod.apply(ctx, {})
    // 插件在启动 3 秒后写盘
    await new Promise(r => setTimeout(r, 3400))

    const data = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.json'), 'utf8'))
    assert.equal(data.ok, true)
    assert.equal(data.error, null)
    assert.equal(data.presets.length, 1)
    assert.equal(data.presets[0].derived, 'standard+')

    const row = data.rows.find(r => r.provider === 'strata' && r.model === 'local')
    assert.ok(row, '诊断文件必须包含 strata/local 这一行')
    assert.equal(row.contextWindow, 131072)
    assert.equal(row.output, 16384)
    assert.equal(row.headroom, 9830)
    assert.equal(row.headroomSource, 'derived')
    assert.equal(row.threshold, 104857)
    assert.equal(row.status, 'injected')
    // 文件里不能出现任何会话内容或凭证类字段
    const text = JSON.stringify(data)
    assert.ok(!text.includes('apiKey') && !text.includes('Authorization'), '诊断文件不得包含凭证')
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
