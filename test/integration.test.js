import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLocalEndpoint } from '../lib/plan.js'

const STOCK = '@deepseek-ai/dsh-compaction-basic'
const GROUP = 'cordis:group'

/** 构造一份 provider 声明（用来提供 baseURL）。 */
function providerRow(providers) {
  return { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } } }
}

/** 构造一份 preset 声明；backend 可换成任何后端名。 */
function presetRow(backend = STOCK) {
  return {
    options: {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: presetConfig(backend),
    },
  }
}

/** 构造 preset 的纯 config（rewriteNode 实际接收的形状）。 */
function presetConfig(backend = STOCK, id = 'standard') {
  return {
    id,
    order: 1,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      {
        id: 'compaction',
        name: GROUP,
        group: true,
        isolate: { compaction: true },
        config: [
          { id: 'engine', name: backend },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        ],
      },
    ],
  }
}

const LOCAL_W = 131072
const CLOUD_W = 1000000

/**
 * 建一个假 ctx。loaderReady=false 时 entries() 返回空，模拟加载早期。
 */
function harness({ backend = STOCK, loaderReady = true, providers = ['strata', 'workbuddy'] } = {}) {
  const disposers = []
  let ready = loaderReady
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    inject() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on() {}, off() {},
    loader: {
      entries: () => {
        if (!ready) return []
        return [
          providerRow({ strata: { baseURL: 'http://127.0.0.1:8080/v1' } }),
          presetRow(backend),
        ]
      },
    },
    llm: {
      listProviders: () => providers.map(id => ({ id, name: id })),
      listModels: async (p) => p === 'strata' ? [{ id: 'local' }] : [{ id: 'deepseek-v4.1-flash' }],
      resolveModelInfo: async (p) => p === 'strata'
        ? { context: { contextWindow: LOCAL_W }, defaultMaxTokens: 16384 }
        : { context: { contextWindow: CLOUD_W } },
    },
  }
  return {
    ctx,
    setReady(v) { ready = v },
    disposeAll() { for (const f of disposers) { try { f() } catch {} } },
  }
}

const mod = await import('../lib/index.js')
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))

test('isLocalEndpoint 识别本地与云端', () => {
  const local = ['http://127.0.0.1:8080/v1', 'http://localhost:1234', 'http://192.168.1.5:8000',
    'http://10.0.0.2', 'http://172.16.0.1', 'http://[::1]:8080', 'http://foo.local']
  const cloud = ['https://api.deepseek.com', 'https://example.com/v1', 'https://8.8.8.8']
  for (const u of local) assert.equal(isLocalEndpoint(u), true, u + ' 应判定为本地')
  for (const u of cloud) assert.equal(isLocalEndpoint(u), false, u + ' 应判定为云端')
  // 读不到地址时不猜成云端，但也不当成本地去改（见 resolveProviderEndpoint）
  assert.equal(isLocalEndpoint(''), true)
})

test('默认只处理本地：云端标 off 且不写入策略', async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1200)
  const rep = mod.inspect()

  const local = rep.rows.find(r => r.provider === 'strata')
  const cloud = rep.rows.find(r => r.provider === 'workbuddy')

  assert.equal(local.status, 'injected')
  assert.equal(local.isLocal, true)
  assert.equal(local.selected, true, '本地默认勾选')
  assert.equal(local.headroom, 9830)
  assert.equal(local.threshold, 104857)

  assert.equal(cloud.status, 'off', '云端默认不勾选')
  assert.equal(cloud.isLocal, false)
  assert.equal(cloud.selected, false)
  assert.equal(cloud.headroom, 65536, '云端保持 DSH 默认')

  const policies = mod.currentPolicies()
  assert.equal(policies.length, 1, '策略表只应有本地那一条')
  assert.equal(policies[0].provider, 'strata')

  h.disposeAll()
})

test('不注册新预设：直接改写 config', async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1200)

  const input = [presetConfig()]
  const out = mod.rewriteNode(input)
  assert.notEqual(out, input, '命中时必须返回新对象')
  const cb = out[0].plugins[1].config[0]
  assert.deepEqual(cb.config.modelPolicies.map(p => p.provider + '/' + p.model), ['strata/local'])
  assert.equal(cb.config.modelPolicies[0].headroomTokens, 9830)
  assert.equal(cb.config.modelPolicies[0].maxTokens, 65536)
  // 原对象不被污染
  assert.equal(input[0].plugins[1].config[0].config, undefined)

  h.disposeAll()
})

test('改写覆盖所有预设，包括 inject 之类的运行时预设', async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1200)

  const input = [presetConfig(STOCK, 'standard'), presetConfig(STOCK, 'inject-companion')]
  const out = mod.rewriteNode(input)
  for (const row of out) {
    const cb = row.plugins[1].config[0]
    assert.ok(Array.isArray(cb.config?.modelPolicies) && cb.config.modelPolicies.length === 1,
      row.id + ' 也必须被写入策略')
  }

  h.disposeAll()
})

test('钩子挂在 internal/config 上，不是某个预设 id', async () => {
  // 动态预设（inject-*）由 registry 建成 PresetTree extends EntryTree，
  // 配置解析走 cordis fiber 的 internal/config waterfall，与来源树无关。
  // 所以只要钩子挂在这个事件上，任何预设都会被覆盖——这条测试锁定该前提。
  const h = harness()
  const subscribed = []
  h.ctx.on = (n, f, opts) => { subscribed.push({ n, opts }) }
  mod.apply(h.ctx, {})
  await tick(400)

  const hook = subscribed.find(s => s.n === 'internal/config')
  assert.ok(hook, '必须订阅 internal/config')
  assert.deepEqual(hook.opts, { global: true }, '必须是 global，否则只能拦到自己 fiber 的配置')
  h.disposeAll()
})

test('后端被其他压缩插件换名后仍然工作', async () => {
  const h = harness({ backend: 'some-other-engine' })
  mod.apply(h.ctx, {})
  await tick(1200)

  const rep = mod.inspect()
  assert.equal(rep.error, null)
  assert.equal(rep.applied[0].backend, 'some-other-engine')

  const input = [presetConfig('some-other-engine')]
  const out = mod.rewriteNode(input)
  const cb = out[0].plugins[1].config[0]
  assert.equal(cb.name, 'some-other-engine', '不改变后端是谁')
  assert.equal(cb.config.modelPolicies.length, 1)

  h.disposeAll()
})

test('loader 早期为空时按退避重试，就绪后成功', async () => {
  const h = harness({ loaderReady: false })
  mod.apply(h.ctx, {})
  await tick(300)
  assert.match(mod.inspect().error ?? '', /等待 loader 就绪/)

  h.setReady(true)
  await tick(2500)
  const rep = mod.inspect()
  assert.equal(rep.error, null, '重试后应成功')
  assert.ok(rep.rows.length > 0)
  assert.equal(rep.applied.length, 1)

  h.disposeAll()
})

test('没有压缩组时给出明确错误', async () => {
  const h = harness()
  h.ctx.loader.entries = () => [{
    options: {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'standard', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] },
    },
  }]
  mod.apply(h.ctx, {})
  await tick(400)
  assert.match(mod.inspect().error ?? '', /compaction/)
  h.disposeAll()
})

test('缺少 provider baseURL 时按云端处理，不误判成本地', async () => {
  const h = harness()
  // 把 provider 声明里 strata 的 baseURL 去掉
  const base = h.ctx.loader.entries
  h.ctx.loader.entries = () => {
    const rows = base()
    rows[0] = { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {} } } }
    return rows
  }
  mod.apply(h.ctx, {})
  await tick(1200)
  const rep = mod.inspect()
  const local = rep.rows.find(r => r.provider === 'strata')
  assert.equal(local.isLocal, false, '读不到地址时既不算本地，也不去改')
  assert.equal(mod.currentPolicies().length, 0, '此时不写任何策略')
  h.disposeAll()
})

test('package.json 不再声明 ui-slots 之外的假依赖', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'))
  assert.equal(pkg.dsh.client.platform, 'web')
  const patch = readFileSync(root + 'cordis.patch.yml', 'utf8')
  assert.ok(!patch.includes('promoteToDefault'), '不应再有未实现的开关')
})

test('诊断文件内容可直接核对', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-diag-'))
  process.env.DSH_PROFILE_DIR = dir
  try {
    const h = harness()
    mod.apply(h.ctx, {})
    await tick(1600)

    const data = JSON.parse(readFileSync(join(dir, 'dsh-headroom-fit.json'), 'utf8'))
    assert.equal(data.ok, true)
    assert.equal(data.applied[0].preset, 'standard')

    const row = data.rows.find(r => r.provider === 'strata')
    assert.equal(row.contextWindow, LOCAL_W)
    assert.equal(row.output, 16384)
    assert.equal(row.headroom, 9830)
    assert.equal(row.threshold, 104857)
    assert.equal(row.status, 'injected')

    const text = JSON.stringify(data)
    assert.ok(!text.includes('apiKey') && !text.includes('Authorization'), '诊断文件不得含凭证')
    h.disposeAll()
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('后端返回的每个 status 前端都有对应显示', async () => {
  // 曾经漏了 cloud，导致云端行全部显示成「未知」。这条防止再漏。
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))

  const clientSrc = readFileSync(root + 'lib/client.js', 'utf8')
  const backSrc = readFileSync(root + 'lib/index.js', 'utf8') + readFileSync(root + 'lib/plan.js', 'utf8')

  const metaBlock = clientSrc.slice(clientSrc.indexOf('var STATUS_META'), clientSrc.indexOf('function Source'))
  const defined = [...metaBlock.matchAll(/^\s{6}"?([\w-]+)"?:\s*\{/gm)].map(m => m[1])

  const produced = new Set()
  for (const m of backSrc.matchAll(/status:\s*'([a-z-]+)'/g)) produced.add(m[1])
  for (const m of backSrc.matchAll(/status = '([a-z-]+)'/g)) produced.add(m[1])

  for (const s of produced) {
    assert.ok(defined.includes(s), `status "${s}" 在后端会返回，但前端 STATUS_META 没有对应项，会显示成「未知」`)
  }
  assert.ok(/row\.isLocal\s*\?/.test(clientSrc), '模型列必须标出本地还是云端')
  assert.ok(/type:\s*"checkbox"/.test(clientSrc), '每行必须有勾选框')
})

test('isLocalEndpoint 不把域名误判成本地', () => {
  // 早先版本用 startsWith('fd')/startsWith('10.') 判断，把这些域名判成了本地。
  const mustBeCloud = [
    'https://fdic.gov', 'https://fcbarcelona.com', 'https://fe80xample.com',
    'https://10.example.com', 'https://127.example.com', 'https://fd-example.com/v1',
    'https://192.168.example.com', 'https://api.deepseek.com', 'https://8.8.8.8',
  ]
  for (const u of mustBeCloud) assert.equal(isLocalEndpoint(u), false, u + ' 必须是云端')

  const mustBeLocal = [
    'http://127.0.0.1:8080', 'http://10.1.2.3', 'http://192.168.0.1',
    'http://172.16.0.1', 'http://172.31.255.1', 'http://localhost:1234',
    'http://app.localhost', 'http://box.local', 'http://169.254.1.1', 'http://[::1]:8080',
  ]
  for (const u of mustBeLocal) assert.equal(isLocalEndpoint(u), true, u + ' 必须是本地')
})

test('勾选状态：默认本地勾、云端不勾', async () => {
  const h = harness()
  mod.apply(h.ctx, {})
  await tick(1200)
  const rep = mod.inspect()

  const local = rep.rows.find(r => r.provider === 'strata')
  const cloud = rep.rows.find(r => r.provider === 'workbuddy')
  assert.equal(local.selected, true, '本地默认勾选')
  assert.equal(cloud.selected, false, '云端默认不勾')
  assert.equal(local.status, 'injected')
  assert.equal(cloud.status, 'off', '未勾选时不处理')
  assert.equal(cloud.headroom, 65536, '未勾选时保持 DSH 默认')

  h.disposeAll()
})

test('勾选表写入后，被勾选的路由立即进入策略表', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-pick-'))
  process.env.DSH_PROFILE_DIR = dir
  try {
    // 预先写一份「勾选云端」的选择表
    writeFileSync(join(dir, 'dsh-headroom-fit.selection.json'),
      JSON.stringify({ 'workbuddy/deepseek-v4.1-flash': true }), 'utf8')

    const h = harness()
    mod.apply(h.ctx, {})
    await tick(1200)

    const rep = mod.inspect()
    const cloud = rep.rows.find(r => r.provider === 'workbuddy')
    assert.equal(cloud.selected, true, '用户的显式选择必须优先于默认')
    // 云端窗口 100 万，勾选后默认值本来就没影响，因此是 no-effect 而不是 injected。
    // 关键是「勾选被尊重」：状态不再是 off，headroom 仍是默认值。
    assert.equal(cloud.status, 'no-effect', '勾选生效但无需改值时标 no-effect')
    assert.equal(cloud.headroom, 65536, '无影响时保持默认，不制造差异')

    // 策略表里不含它——因为推导值等于默认值，写进去没有意义。
    const policies = mod.currentPolicies().map(p => p.provider + '/' + p.model)
    assert.ok(policies.includes('strata/local'), '本地那条仍然生效')

    h.disposeAll()
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('模型消失后，它的勾选记录被清理', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-prune-'))
  process.env.DSH_PROFILE_DIR = dir
  const file = join(dir, 'dsh-headroom-fit.selection.json')
  try {
    // 目录里有一个已经不存在的模型
    writeFileSync(file, JSON.stringify({
      'gone-provider/removed-model': true,
      'workbuddy/deepseek-v4.1-flash': true,
    }), 'utf8')

    const h = harness()
    mod.apply(h.ctx, {})
    await tick(1200)

    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved['gone-provider/removed-model'], undefined, '不存在的模型必须从选择表里删掉')
    assert.equal(saved['workbuddy/deepseek-v4.1-flash'], true, '仍存在的模型必须保留')

    h.disposeAll()
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('模型清单读取失败的 provider 不清空它的勾选', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-keep-'))
  process.env.DSH_PROFILE_DIR = dir
  const file = join(dir, 'dsh-headroom-fit.selection.json')
  try {
    writeFileSync(file, JSON.stringify({ 'workbuddy/deepseek-v4.1-flash': true }), 'utf8')

    const h = harness()
    // 让 workbuddy 的 listModels 抛错（模拟冷启动目录还没就绪）
    h.ctx.llm.listModels = async (p) => {
      if (p === 'workbuddy') throw new Error('catalog not ready')
      return [{ id: 'local' }]
    }
    mod.apply(h.ctx, {})
    await tick(1200)

    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved['workbuddy/deepseek-v4.1-flash'], true, '读取失败不等于模型消失，不能清掉用户的选择')

    h.disposeAll()
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('输出预留占满窗口时标记 invalid 而不是返回负数阈值', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const prev = process.env.DSH_PROFILE_DIR
  const dir = mkdtempSync(join(tmpdir(), 'hr-inv-'))
  process.env.DSH_PROFILE_DIR = dir
  try {
    const h = harness()
    h.ctx.llm.resolveModelInfo = async (p) => p === 'strata'
      ? { context: { contextWindow: 16000 }, defaultMaxTokens: 16384 }
      : { context: { contextWindow: CLOUD_W } }
    mod.apply(h.ctx, {})
    await tick(1200)

    const row = mod.inspect().rows.find(r => r.provider === 'strata')
    assert.equal(row.status, 'invalid')
    assert.equal(row.threshold, null, '不能返回负数或零阈值')
    assert.match(row.reason, /消息预算/)

    const policies = mod.currentPolicies().map(p => p.provider + '/' + p.model)
    assert.ok(!policies.includes('strata/local'), '无效路由不能进策略表')
    h.disposeAll()
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
