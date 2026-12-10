import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { apply } from '../lib/index.js'

const policy = { provider: 'strata', model: 'local', headroomTokens: 9830, maxTokens: 16384 }

class BasicCompactionEngine {
  constructor(modelPolicies = [], thresholdRatio = 0.8) {
    this.config = Object.freeze({ thresholdRatio, headroomTokens: 65536, maxTokens: 65536, modelPolicies: Object.freeze(modelPolicies) })
    this.ctx = { effect() {} }
  }
}

class SpineCompactionEngine extends BasicCompactionEngine {}
class OtherCompactionEngine extends BasicCompactionEngine {}

function setup({ cached, picks = {}, enabled = true, root, fallbackEngine, output = 16384 } = {}) {
  const previous = process.env.DSH_PROFILE_DIR
  const profile = mkdtempSync(join(tmpdir(), 'headroom-'))
  process.env.DSH_PROFILE_DIR = profile
  const selection = join(profile, 'dsh-headroom-fit.selection.json')
  writeFileSync(selection, JSON.stringify(picks))
  if (cached) writeFileSync(join(profile, 'dsh-headroom-fit.policies.json'), JSON.stringify({ routes: cached }))
  const hooks = new Map()
  const dispose = []
  const engines = new Map()
  const handlers = new Map()
  let admission
  let closed = false
  const llm = {
    listProviders: () => [{ id: 'strata' }, { id: 'cloud' }],
    listModels: async () => [{ id: 'local' }],
    resolveModelInfo: async () => ({ context: { contextWindow: 131072 }, defaultMaxTokens: output }),
  }
  const ctx = {
    root,
    llm,
    loader: { entries: () => [{ options: { config: { providers: { strata: { baseURL: 'http://127.0.0.1:8080/v1' } } } } }] },
    agentPresets: {
      serviceFor: (agent, key) => key === 'compaction' ? engines.get(agent.preset) : undefined,
      composedPreset: (ctx) => ctx.preset,
    },
    effect(fn) { dispose.push(fn()) },
    on(event, fn, options) { hooks.set(event, { fn, options }) },
    inject(_services, fn) {
      fn({
        effect: (init) => init(),
        webServer: { register: (route) => { handlers.set(route.path, route.handler) } },
        connection: { admit: () => typeof admission === 'function' ? admission() : admission },
      })
    },
  }
  apply(ctx, { enabled })
  if (previous === undefined) delete process.env.DSH_PROFILE_DIR
  else process.env.DSH_PROFILE_DIR = previous
  return {
    llm, engines, selection, hooks, profile,
    async step(preset, event = 'agent/pre-step', next = () => engines.get(preset)?.config) {
      return hooks.get(event).fn({ agent: { preset, ctx: { preset, get: () => fallbackEngine?.() } } }, next)
    },
    async request(method, data, admit, path = 'report') {
      admission = admit
      const req = Readable.from(data === undefined ? [] : [Buffer.from(JSON.stringify(data))])
      req.method = method
      let status
      let body
      req.headers = {}
      await handlers.get(`/dsh-headroom-fit/${path}`)(req, { writeHead(code) { status = code }, end(text) { body = JSON.parse(text) } })
      return { status, body }
    },
    close() {
      if (closed) return
      closed = true
      dispose.forEach((fn) => fn())
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

test('separate OPS endpoint admits requests and persists only the opt-in', async (t) => {
  const h = setup({ enabled: false })
  t.after(h.close)
  const request = (method, data, admit) => h.request(method, data, admit, 'ops')
  assert.deepEqual((await request('GET')).body, { enabled: false, state: 'off', rows: [] })
  assert.equal((await request('POST', { enabled: true }, { rejection: 401 })).status, 401)
  assert.equal((await request('POST', { enabled: true }, { rejection: { status: 403 } })).status, 403)
  assert.equal((await request('POST', { enabled: 'yes' })).status, 400)
  assert.equal((await request('POST', { enabled: true, presets: [] })).status, 400)
  assert.equal((await request('DELETE')).status, 405)
  const on = await request('POST', { enabled: true })
  assert.equal(on.status, 200)
  assert.equal(on.body.enabled, true)
  assert.equal(on.body.state, 'missing')
  const path = join(h.profile, 'dsh-headroom-fit.ops.json')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { enabled: true })
  assert.deepEqual((await request('POST', { enabled: false })).body, { enabled: false, state: 'off', rows: [] })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { enabled: false })
  assert.equal((await h.request('GET')).body.enabled, false)
})

test('the selected preset uses its mounted engine and each backend retains its settings', async (t) => {
  const h = setup()
  t.after(h.close)
  const existing = { provider: 'strata', model: 'local', summarizationModel: 'summary' }
  h.engines.set('standard', new BasicCompactionEngine([existing]))
  h.engines.set('inject-companion', new BasicCompactionEngine([existing], 0.75))

  assert.deepEqual(h.hooks.get('agent/pre-step').options, { global: true, prepend: true })
  assert.deepEqual((await h.step('standard')).modelPolicies, [{ ...existing, ...policy }])
  assert.deepEqual((await h.step('inject-companion', 'agent/request')).modelPolicies, [
    { ...existing, ...policy, headroomTokens: 16384 },
  ])
  const report = (await h.request('GET')).body
  assert.deepEqual(report.applied, ['standard', 'inject-companion'])
  assert.equal(report.rows.find((row) => row.provider === 'cloud').selected, false)
})

test('Live Compact gets the existing selection; the panel distinguishes previews from applied routes', async (t) => {
  const h = setup({ picks: { 'strata/local': true } })
  t.after(h.close)
  const live = new SpineCompactionEngine()
  const original = live.config
  const unknown = new OtherCompactionEngine()
  h.engines.set('standard', live)
  h.engines.set('unknown', unknown)
  const row = (report, provider) => report.rows.find((r) => r.provider === provider)

  const preview = row((await h.request('GET')).body, 'strata')
  assert.equal(preview.threshold, 104857)
  assert.deepEqual(preview.appliedTo, [])
  assert.deepEqual((await h.step('unknown')).modelPolicies, [])
  assert.deepEqual((await h.step('standard', 'agent/request-error')).modelPolicies, [policy])
  const after = (await h.request('GET')).body
  assert.deepEqual(row(after, 'strata').appliedTo, [
    { scope: 'preset', preset: 'standard', backend: 'live-compact', headroom: 9830, threshold: 104857 },
  ])
  assert.deepEqual(row(after, 'cloud').appliedTo, [])
  const off = await h.request('POST', { key: 'strata/local', selected: false })
  assert.deepEqual(row(off.body, 'strata').appliedTo, [])
  assert.equal(live.config, original)
})

test('host and preset receive independent overlays before routing continues and both restore on deselection', async (t) => {
  const host = new SpineCompactionEngine([], 0.75)
  const preset = new SpineCompactionEngine()
  const hostBase = host.config
  const presetBase = preset.config
  const h = setup({ root: { get: () => host }, output: 8192 })
  t.after(h.close)
  h.engines.set('unrestricted', preset)
  const expected = { ...policy, maxTokens: 8192 }
  await h.step('unrestricted', 'agent/request', () => {
    assert.deepEqual(host.config.modelPolicies, [{ ...expected, headroomTokens: 24576 }])
    assert.deepEqual(preset.config.modelPolicies, [{ ...expected, headroomTokens: 18022 }])
  })
  const report = (await h.request('GET')).body
  assert.deepEqual(report.rows.find((r) => r.provider === 'strata').appliedTo, [
    { scope: 'host', backend: 'live-compact', headroom: 24576, threshold: 98304 },
    { scope: 'preset', preset: 'unrestricted', backend: 'live-compact', headroom: 18022, threshold: 104857 },
  ])
  assert.deepEqual(report.rows.find((r) => r.provider === 'cloud').appliedTo, [])
  await h.request('POST', { key: 'strata/local', selected: false })
  assert.equal(host.config, hostBase)
  assert.equal(preset.config, presetBase)
})

test('host aliases through fresh Cordis proxies install only one overlay and unload cleanly', async (t) => {
  const host = new BasicCompactionEngine()
  const original = host.config
  let subscriptions = 0
  host.ctx.effect = () => { subscriptions++ }
  const proxy = () => new Proxy(host, {
    get: (target, prop, receiver) => prop === Symbol.for('cordis.original') ? target : Reflect.get(target, prop, receiver),
  })
  const h = setup({ root: { get: proxy }, fallbackEngine: proxy })
  t.after(h.close)
  await h.step('standard')
  await h.step('standard', 'agent/request-error')
  assert.equal(subscriptions, 1)
  assert.deepEqual(host.config.modelPolicies, [policy])
  const report = (await h.request('GET')).body
  assert.deepEqual(report.rows.find((r) => r.provider === 'strata').appliedTo, [
    { scope: 'host', backend: 'basic', headroom: 9830, threshold: 104857 },
  ])
  h.close()
  assert.equal(host.config, original)
})

test('Live Compact unload keeps unrelated changes and restores only its owned policy', async (t) => {
  const h = setup()
  t.after(h.close)
  const existing = { provider: 'strata', model: 'local', headroomTokens: 32000 }
  const live = new SpineCompactionEngine([existing])
  h.engines.set('standard', live)
  await h.step('standard')
  const foreign = { provider: 'cloud', model: 'local', maxTokens: 42 }
  live.config = Object.freeze({ ...live.config, retainTokens: 1234, modelPolicies: [...live.config.modelPolicies, foreign] })
  h.close()
  assert.equal(live.config.retainTokens, 1234)
  assert.deepEqual(live.config.modelPolicies, [existing, foreign])
})

test('replacement instances receive the strategy after the old engine is disposed', async (t) => {
  const h = setup()
  t.after(h.close)
  const old = new SpineCompactionEngine()
  let disposeEngine
  old.ctx.effect = (fn) => { disposeEngine = fn() }
  h.engines.set('standard', old)
  await h.step('standard')
  disposeEngine()
  h.engines.set('standard', new SpineCompactionEngine([], 0.75))
  assert.deepEqual((await h.step('standard')).modelPolicies, [{ ...policy, headroomTokens: 16384 }])
  const report = (await h.request('GET')).body
  assert.deepEqual(report.rows.find((r) => r.provider === 'strata').appliedTo, [
    { scope: 'preset', preset: 'standard', backend: 'live-compact', headroom: 16384, threshold: 98304 },
  ])
})

test('changing selection restores the original overrides immediately and persists the choice', async (t) => {
  const h = setup()
  t.after(h.close)
  const existing = { provider: 'strata', model: 'local', headroomTokens: 32000 }
  const engine = new BasicCompactionEngine([existing])
  h.engines.set('standard', engine)
  await h.step('standard')
  assert.deepEqual(engine.config.modelPolicies, [policy])
  const off = await h.request('POST', { key: 'strata/local', selected: false })
  assert.equal(off.status, 200)
  assert.deepEqual(engine.config.modelPolicies, [existing])
  assert.deepEqual(JSON.parse(readFileSync(h.selection)), { 'strata/local': false })
  await h.request('POST', { selection: { 'strata/local': true } })
  assert.deepEqual(engine.config.modelPolicies, [policy])
})

const installedEngine = process.env.DSH_HEADROOM_FIT_SMOKE_ENGINE

test('installed Live Compact honors the new pressure threshold on both host and preset', { skip: !installedEngine }, async (t) => {
  const { default: Engine } = await import(pathToFileURL(installedEngine).href)
  let host
  let root = { get: () => host }
  if (process.versions.electron && process.resourcesPath) {
    const cordis = join(process.resourcesPath, 'app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js')
    const { Context } = await import(pathToFileURL(cordis).href)
    root = new Context()
  }
  const h = setup({ root, output: 8192 })
  t.after(h.close)
  let pressure = 0
  let reached = 0
  const makeEngine = () => new Engine({
    llm: h.llm,
    get: (key) => key === 'toolResultPruner' ? {
      pruneSession() {
        reached++
        pressure = 0 // Stop before selecting a summary range or calling any model.
      },
    } : undefined,
    effect() {},
    reflect: { provide() {} },
    tokenMeter: { measure: () => ({ totalTokens: pressure }) },
  }, { auto: false }, undefined, { deferActivation: true })
  host = makeEngine()
  root.reflect?.provide('compaction', host)
  const preset = makeEngine()
  h.engines.set('unrestricted', preset)
  const header = { config: { provider: 'strata', model: 'local', maxTokens: 8192 } }
  const agent = { session: { seq: 0 } }
  const check = async (engine, tokens, expected) => {
    pressure = tokens
    const before = reached
    assert.equal(await engine.compactPressure(agent, header, new AbortController().signal, false), null)
    assert.equal(reached - before, expected, `pressure ${tokens}`)
  }

  for (const engine of [host, preset]) {
    await check(engine, 57343, 0)
    await check(engine, 57344, 1)
  }
  await h.step('unrestricted', 'agent/pre-step', async () => {
    for (const engine of [host, preset]) {
      assert.deepEqual(engine.config.modelPolicies, [{ ...policy, headroomTokens: 18022, maxTokens: 8192 }])
      for (const tokens of [57344, 59917, 104856]) await check(engine, tokens, 0)
      await check(engine, 104857, 1)
    }
  })
  await h.request('POST', { key: 'strata/local', selected: false })
  for (const engine of [host, preset]) await check(engine, 57344, 1)
})

test('a failed model listing retains cached capacity and the existing selection', async (t) => {
  const cached = [{ provider: 'strata', model: 'local', window: 131072, output: 16384, local: true, selected: true }]
  const h = setup({ cached, picks: { 'strata/local': true } })
  t.after(h.close)
  h.llm.listModels = async () => { throw Error('temporarily unavailable') }
  h.engines.set('standard', new BasicCompactionEngine())
  assert.deepEqual((await h.step('standard')).modelPolicies, [policy])
  assert.deepEqual(JSON.parse(readFileSync(h.selection)), { 'strata/local': true })
})

test('disabled mode and authenticated settings endpoints', async (t) => {
  const h = setup({ enabled: false })
  t.after(h.close)
  h.engines.set('standard', new BasicCompactionEngine())
  assert.deepEqual((await h.step('standard')).modelPolicies, [])
  assert.equal((await h.request('POST', { selection: { 'strata/local': 'true' } })).status, 400)
  assert.equal((await h.request('GET', undefined, { rejection: {} })).status, 403)
  assert.equal((await h.request('GET', undefined, () => { throw Error('auth unavailable') })).status, 500)
})

test('unloading restores the backend configuration', async () => {
  const h = setup()
  const engine = new BasicCompactionEngine()
  const original = engine.config
  h.engines.set('standard', engine)
  await h.step('standard')
  assert.notEqual(engine.config, original)
  h.close()
  assert.equal(engine.config, original)
})

test('stale cache choices yield to the persisted selection during startup', async (t) => {
  const cached = [{ provider: 'strata', model: 'local', window: 131072, output: 16384, local: true, selected: true }]
  const h = setup({ cached, picks: { 'strata/local': false } })
  t.after(h.close)
  h.llm.listProviders = () => []
  h.engines.set('standard', new BasicCompactionEngine())
  assert.deepEqual((await h.step('standard')).modelPolicies, [])
})

test('malformed cache does not prevent a fresh scan', async (t) => {
  const h = setup({ cached: { unexpected: true } })
  t.after(h.close)
  h.engines.set('standard', new BasicCompactionEngine())
  assert.deepEqual((await h.step('standard')).modelPolicies, [policy])
})

test('concurrent writes preserve disjoint selections across refreshes', async (t) => {
  const h = setup()
  t.after(h.close)
  await h.step('standard')
  const results = await Promise.all([
    h.request('POST', { key: 'strata/local', selected: false }),
    h.request('POST', { key: 'cloud/local', selected: true }),
  ])
  assert.deepEqual(results.map(({ status }) => status), [200, 200])
  assert.deepEqual(JSON.parse(readFileSync(h.selection)), { 'strata/local': false, 'cloud/local': true })
})
