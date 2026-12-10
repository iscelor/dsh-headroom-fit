import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpsAuto } from '../lib/ops-auto.js'

const ACTIVE = 2
const DISPOSED = 4
const INTEGRATION = 'dsh-ops/integration'

class FakeFiber {
  constructor({ parent, rawConfig, mount, activate } = {}) {
    this.parent = parent
    this.rawConfig = rawConfig
    this.state = activate ? 1 : ACTIVE
    this.children = new Set()
    this.disposers = []
    this.disposals = 0
    this.activate = activate
    parent?.children.add(this)
    this.ctx = {
      effect: (install) => this.disposers.push(install()),
      plugin: (plugin) => {
        assert.equal(this.state, ACTIVE, 'plugins can only mount under a live fiber')
        return mount(plugin, this)
      },
    }
  }

  async await() {
    try {
      await this.activate?.()
      if (this.state !== DISPOSED) this.state = ACTIVE
      return this
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  async dispose() {
    if (this.state === DISPOSED) return
    this.state = DISPOSED
    this.disposals++
    this.parent?.children.delete(this)
    await Promise.all([...this.children].map((child) => child.dispose()))
    for (const disposer of this.disposers.reverse()) await disposer()
  }
}

const executor = (mode, overrides) => ({
  moduleName: `@deepseek-ai/dsh-tool-executor-${mode}`, enabled: true, fiberState: ACTIVE, ...overrides,
})
const preset = (id, rows = [executor('native')], extra) => ({ id, rows, ...extra })
const scoped = (moduleName, enabled) => ({ moduleName, enabled, fiberState: enabled ? ACTIVE : DISPOSED })
const summarize = ({ rows }) => Object.fromEntries(rows.map(({ id, state, presentation }) => [id, presentation ? [state, presentation] : state]))

function setup(t, { enabled = true, withOps = true, withInventory = true } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'headroom-ops-test-'))
  const owner = new FakeFiber()
  const entries = [], imports = [], mounts = [], warnings = [], persisted = [], hooks = new Map()
  const h = {
    profile, owner, entries, imports, mounts, warnings, persisted, hooks,
    presets: [], inventoryReads: 0, entryReads: 0, agents: [],
  }
  h.api = { integration: (config) => config }
  const makeOps = (rawConfig) => new FakeFiber({ rawConfig, mount(config, parent) {
    const fiber = new FakeFiber({ parent, rawConfig: config, activate: () => h.activate?.(config) })
    mounts.push(fiber)
    return fiber
  } })
  const ops = (h.ops = makeOps())
  const opsEntry = (h.opsEntry = {
    options: { name: 'dsh-ops', config: {} },
    parent: { tree: { async import(name) { imports.push(name); return h.api } } },
    fiber: ops,
  })
  h.reloadOps = (config) => (opsEntry.fiber = makeOps(config))
  if (withOps) entries.push(opsEntry)
  const ctx = {
    loader: { *entries() { h.entryReads++; yield* entries } },
    agentPresets: {
      ...(withInventory && { async compositionInventory() {
        h.inventoryReads++
        return h.readInventory ? h.readInventory() : h.presets
      } }),
      composedPreset: (ctx) => ctx.composedPreset,
    },
    get: (key) => key === 'agents' ? { list: () => h.agents } : key === 'tools' ? h.tools : undefined,
    effect: owner.ctx.effect,
    on(event, fn, options) {
      hooks.set(event, { fn, options })
      owner.ctx.effect(() => () => hooks.delete(event))
    },
    logger: { warn: (...args) => warnings.push(args) },
  }
  h.registry = ctx.agentPresets
  h.auto = createOpsAuto(ctx, { profile, enabled, persist: async (value) => { persisted.push(value) } })
  t.after(async () => {
    try {
      await owner.dispose()
      await ops.dispose()
      await opsEntry.fiber.dispose()
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  })
  return h
}

test('disabled auto does not inspect the loader or inventory; toggling only persists changes', async (t) => {
  const h = setup(t, { enabled: false })
  h.presets = [preset('custom')]
  assert.deepEqual(await h.auto.report(), { enabled: false, state: 'off', rows: [] })
  assert.equal(h.entryReads, 0)
  assert.equal(h.inventoryReads, 0)
  assert.deepEqual(h.imports, [])
  assert.deepEqual(h.mounts, [])

  assert.deepEqual(summarize(await h.auto.setEnabled(true)), { custom: ['automatic', 'native'] })
  const [fiber] = h.mounts
  await h.auto.setEnabled(true)
  assert.equal(h.mounts.length, 1)
  const reads = h.inventoryReads
  assert.deepEqual(await h.auto.setEnabled(false), { enabled: false, state: 'off', rows: [] })
  assert.equal(h.inventoryReads, reads)
  assert.equal(fiber.state, DISPOSED)
  assert.deepEqual(h.persisted, [true, false])
})

test('missing, inactive and incompatible hosts never read preset inventory', async (t) => {
  await t.test('not installed, or installed without a loader entry', async (t) => {
    const h = setup(t, { withOps: false })
    assert.equal((await h.auto.refresh()).state, 'missing')
    const dir = join(h.profile, 'node_modules', 'dsh-ops')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"name":"dsh-ops"}')
    assert.equal((await h.auto.refresh()).state, 'inactive')
    assert.equal(h.inventoryReads, 0)
    assert.deepEqual(h.imports, [])
  })
  await t.test('disabled and disposed loader entries', async (t) => {
    const h = setup(t)
    h.opsEntry.options.disabled = true
    assert.equal((await h.auto.refresh()).state, 'inactive')
    h.opsEntry.options.disabled = false
    await h.ops.dispose()
    assert.equal((await h.auto.refresh()).state, 'inactive')
    assert.equal(h.inventoryReads, 0)
    assert.deepEqual(h.imports, [])
  })
  await t.test('multiple active OPS instances or a missing integration export', async (t) => {
    const h = setup(t)
    h.entries.push({ ...h.opsEntry, fiber: new FakeFiber() })
    assert.equal((await h.auto.refresh()).state, 'incompatible')
    assert.deepEqual(h.imports, [])
    await h.entries.pop().fiber.dispose()
    h.api = {}
    assert.equal((await h.auto.refresh()).state, 'incompatible')
    assert.deepEqual(h.imports, [INTEGRATION])
    assert.equal(h.inventoryReads, 0)
    assert.deepEqual(h.mounts, [])
  })
  await t.test('missing compositionInventory method', async (t) => {
    const h = setup(t, { withInventory: false })
    assert.equal((await h.auto.refresh()).state, 'incompatible')
    assert.deepEqual(h.mounts, [])
  })
})

test('only exact active native/PTC executor modes mount, using the matching conservative config', async (t) => {
  const h = setup(t)
  h.presets = [
    preset('native-custom', [executor('native'), executor('ptc', { enabled: false })], { name: 'Native custom' }),
    preset('ptc-custom', [executor('ptc')]),
    preset('ambiguous', [executor('native'), executor('ptc')]),
    preset('inactive', [executor('ptc', { fiberState: DISPOSED })]),
    preset('disabled', [executor('native', { enabled: false })]),
    preset('not-exact', [executor('native/extra'), executor('ptc-extra')]),
    preset('other-executor', [executor('other')]),
    preset('broken', undefined, { broken: true }),
    ...['minimal', 'standard', 'ptc', 'ops-ptc', 'cordis'].map((id) => preset(id)),
  ]
  const result = await h.auto.refresh()
  assert.equal(result.state, 'running')
  assert.equal(result.rows[0].name, 'Native custom')
  assert.deepEqual(summarize(result), {
    'native-custom': ['automatic', 'native'], 'ptc-custom': ['automatic', 'ptc'],
    ambiguous: 'skipped', inactive: 'skipped', disabled: 'skipped', 'not-exact': 'skipped',
    'other-executor': 'skipped', broken: 'skipped', minimal: 'skipped', standard: 'skipped',
    ptc: 'skipped', 'ops-ptc': 'skipped', cordis: 'skipped',
  })
  assert.deepEqual(h.imports, [INTEGRATION])
  assert.deepEqual(h.mounts.map((fiber) => fiber.rawConfig), [
    { preset: 'native-custom', profile: 'native', files: true, residentTools: true, shell: false, hidePwsh: false, replaceOfficial: false, discovery: false },
    { preset: 'ptc-custom', profile: 'ptc', files: true, residentTools: true, shell: false, hidePwsh: false, replaceOfficial: false, discovery: false },
  ])
  assert.deepEqual([...h.ops.children], h.mounts)
  for (const fiber of h.mounts) assert.equal(fiber.state, ACTIVE)
})

test('cold scope introspection detects inherited Native and PTC and releases every lease', async (t) => {
  const h = setup(t)
  h.presets = [preset('inherits-native', []), preset('inherits-ptc', []), preset('unknown'), preset('transport-only')]
  const released = []
  h.registry.acquireScope = async (id) => ({ key: id, [Symbol.asyncDispose]: async () => { released.push(id) } })
  h.tools = { selectExecutor(id) {
    if (id === 'inherits-native') return { describe: (tools) => ({ schemas: tools }) }
    if (id === 'unknown') throw new Error('missing executor')
    return {
      sections: id === 'inherits-ptc' ? [{ name: 'tools:ptc-only' }] : [],
      describe: () => ({ schemas: [{ name: 'run_code' }] }),
    }
  } }
  assert.deepEqual(summarize(await h.auto.refresh()), {
    'inherits-native': ['automatic', 'native'], 'inherits-ptc': ['automatic', 'ptc'],
    unknown: 'skipped', 'transport-only': 'skipped',
  })
  assert.deepEqual(released.sort(), h.presets.map(({ id }) => id).sort())
})

test('manual and scoped OPS declarations take precedence over an eligible executor', async (t) => {
  const h = setup(t)
  h.opsEntry.options.config = { presets: { 'manual-off': { enabled: true } } }
  h.ops.rawConfig = { presets: { 'manual-off': { enabled: false }, 'manual-on': {} } }
  h.entries.push(
    { options: { name: INTEGRATION, config: { preset: 'manual-entry' } } },
    { options: { name: INTEGRATION, config: { preset: 'disabled-entry' }, disabled: true } },
  )
  h.presets = [
    ...['manual-off', 'manual-on', 'manual-entry', 'disabled-entry'].map((id) => preset(id)),
    preset('scoped-on', [executor('native'), scoped('dsh-ops/file', true)]),
    preset('scoped-off', [executor('native'), scoped('dsh-ops/mode-custom', false), scoped('dsh-ops/ptc', false)]),
    preset('scoped-mixed', [executor('native'), scoped(INTEGRATION, false), scoped('dsh-ops/shell', true)]),
    preset('unrelated', [executor('native'), scoped('dsh-ops/not-a-component', false)]),
  ]
  assert.deepEqual(summarize(await h.auto.refresh()), {
    'manual-off': 'manual-off', 'manual-on': 'existing', 'manual-entry': 'existing', 'disabled-entry': 'manual-off',
    'scoped-on': 'existing', 'scoped-off': 'manual-off', 'scoped-mixed': 'existing', unrelated: ['automatic', 'native'],
  })
  assert.deepEqual(h.mounts.map((fiber) => fiber.rawConfig.preset), ['unrelated'])
})

test('reconciles added, deleted and renamed presets and changed modes without remounting unchanged leases', async (t) => {
  const h = setup(t)
  h.presets = [preset('keep'), preset('delete'), preset('old-id', undefined, { name: 'Old name' }), preset('switch')]
  await h.auto.refresh()
  const [keep, deleted, renamed, switched] = h.mounts
  h.presets = [preset('keep', undefined, { name: 'Renamed label' }), preset('new-id', undefined, { name: 'New name' }), preset('added'), preset('switch', [executor('ptc')])]
  const next = await h.auto.refresh()
  assert.deepEqual(summarize(next), {
    keep: ['automatic', 'native'], 'new-id': ['automatic', 'native'], added: ['automatic', 'native'], switch: ['automatic', 'ptc'],
  })
  assert.equal(next.rows.find((row) => row.id === 'new-id').name, 'New name')
  assert.equal(next.rows.find((row) => row.id === 'keep').name, 'Renamed label')
  assert.equal(keep.state, ACTIVE)
  for (const fiber of [deleted, renamed, switched]) assert.equal(fiber.state, DISPOSED)
  const newMounts = h.mounts.slice(4)
  assert.deepEqual(newMounts.map(({ rawConfig }) => [rawConfig.preset, rawConfig.profile]), [
    ['new-id', 'native'], ['added', 'native'], ['switch', 'ptc'],
  ])
  assert.deepEqual([...h.ops.children], [keep, ...newMounts])
})

test('concurrent refresh calls coalesce around one inventory and repeated refreshes are idempotent', async (t) => {
  const h = setup(t)
  h.presets = [preset('custom')]
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  h.readInventory = () => { started.resolve(); return gate.promise }
  const first = h.auto.refresh()
  await started.promise
  const second = h.auto.refresh()
  assert.equal(h.inventoryReads, 1)
  assert.equal(h.mounts.length, 0)
  gate.resolve(h.presets)
  assert.deepEqual(await first, await second)
  assert.equal(h.inventoryReads, 1)
  assert.equal(h.mounts.length, 1)
  const [child] = h.mounts
  await h.auto.refresh()
  assert.equal(h.inventoryReads, 2)
  assert.deepEqual(h.imports, [INTEGRATION])
  assert.deepEqual([...h.ops.children], [child])
  assert.equal(h.mounts.length, 1)
  assert.equal(child.disposals, 0)
})

test('the OPS unload cascades immediately; automation owner unload disposes its current leases only', async (t) => {
  const h = setup(t)
  h.presets = [preset('custom')]
  await h.auto.refresh()
  const [oldLease] = h.mounts
  await h.ops.dispose()
  assert.equal(oldLease.state, DISPOSED)
  assert.equal(oldLease.disposals, 1)
  assert.deepEqual([...h.ops.children], [])
  assert.equal((await h.auto.refresh()).state, 'inactive')
  const replacement = h.reloadOps({})
  const unrelatedChild = new FakeFiber({ parent: replacement })
  await h.auto.refresh()
  const newLease = h.mounts[1]
  assert.equal(newLease.parent, replacement)
  assert.equal(newLease.state, ACTIVE)

  await h.owner.dispose()
  assert.equal(newLease.state, DISPOSED)
  assert.equal(newLease.disposals, 1)
  assert.equal(replacement.state, ACTIVE)
  assert.equal(unrelatedChild.state, ACTIVE)
  assert.deepEqual([...replacement.children], [unrelatedChild])
  assert.equal(h.hooks.size, 0)
  const reads = h.inventoryReads
  await h.auto.refresh()
  assert.equal(h.inventoryReads, reads)
  assert.equal(h.mounts.length, 2)
})

test('a manual integration loader patch releases the automatic child before the manual mount continues', async (t) => {
  const h = setup(t)
  h.presets = [preset('claimed'), preset('other')]
  await h.auto.refresh()
  const [claimed, other] = h.mounts
  const manual = { options: { name: INTEGRATION, config: { preset: 'claimed' } } }
  const hook = h.hooks.get('loader/patch-context')
  assert.deepEqual(hook.options, { global: true, prepend: true })
  assert.equal(await hook.fn(manual, () => {
    assert.equal(claimed.state, DISPOSED)
    assert.equal(other.state, ACTIVE)
    h.entries.push(manual)
    return 'next ran'
  }), 'next ran')
  assert.deepEqual(summarize(await h.auto.refresh()), { claimed: 'existing', other: ['automatic', 'native'] })
  assert.equal(h.mounts.length, 2)
})

test('a manual loader patch invalidates an inventory refresh that was already in flight', async (t) => {
  const h = setup(t)
  h.presets = [preset('claimed')]
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  h.readInventory = () => { started.resolve(); return gate.promise }
  const refresh = h.auto.refresh()
  await started.promise
  const manual = { options: { name: INTEGRATION, config: { preset: 'claimed' } } }
  await h.hooks.get('loader/patch-context').fn(manual, () => h.entries.push(manual))
  gate.resolve(h.presets)
  await refresh
  assert.deepEqual(h.mounts, [], 'the stale snapshot must not mount over the manual binding')
  assert.deepEqual(summarize(await h.auto.refresh()), { claimed: 'existing' })
})

test('report only verifies an owned binding with an active session and diagnosed live OPS file tools', async (t) => {
  const h = setup(t)
  const sampled = ['live', 'lookalike', 'runtime-missing', 'diagnose-error']
  h.presets = [...sampled, 'unsampled', 'manual'].map((id) => preset(id))
  h.ops.rawConfig = { presets: { manual: {} } }
  h.agents = [...sampled, 'manual', 'unknown'].map((id) => ({ preset: 'not-the-composed-preset', ctx: { composedPreset: id } }))
  const calls = []
  h.api.diagnose = async (ctx, agent) => {
    calls.push([ctx, agent])
    switch (ctx.composedPreset) {
      case 'live': return { state: 'ready', tools: ['ops_read_files'] }
      case 'lookalike': return { state: 'ready', tools: ['ops_shell', 'ops_read_files_preview', 'read_files'] }
      case 'runtime-missing': return { state: 'unavailable', tools: ['ops_glob'], issues: [{ code: 'RUNTIME_UNAVAILABLE' }] }
      case 'diagnose-error': throw new Error('diagnostic failed')
      default: assert.fail('diagnose only runs for owned, sampled presets')
    }
  }
  assert.deepEqual(summarize(await h.auto.refresh()), {
    live: ['automatic', 'native'], lookalike: ['automatic', 'native'], 'runtime-missing': ['automatic', 'native'],
    'diagnose-error': ['automatic', 'native'], unsampled: ['automatic', 'native'], manual: 'existing',
  })
  assert.equal(calls.length, 0)
  const { rows } = await h.auto.report()
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
  assert.equal(byId.live.state, 'verified')
  for (const id of ['lookalike', 'runtime-missing', 'diagnose-error', 'unsampled']) assert.equal(byId[id].state, 'automatic')
  assert.equal(byId.manual.state, 'existing')
  assert.match(byId.lookalike.reason, /文件工具/)
  assert.match(byId['runtime-missing'].reason, /运行时/)
  assert.ok(byId['diagnose-error'].reason)
  assert.equal(byId.unsampled.reason, undefined)
  assert.deepEqual(calls, h.agents.slice(0, 4).map((agent) => [agent.ctx, agent]))
  assert.equal((await h.auto.refresh()).rows[0].state, 'automatic', 'verification is not cached as mounted state')
})

test('a live diagnostic cannot verify a lease that was unloaded while it ran', async (t) => {
  const h = setup(t)
  h.presets = [preset('live')]
  h.agents = [{ ctx: { composedPreset: 'live' } }]
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  h.api.diagnose = () => { started.resolve(); return gate.promise }
  const report = h.auto.report()
  await started.promise
  await h.ops.dispose()
  gate.resolve({ state: 'ready', tools: ['ops_glob'] })
  assert.equal((await report).rows[0].state, 'skipped')
})

test('a failed mount is isolated and retried without remounting healthy siblings', async (t) => {
  const h = setup(t)
  h.presets = [preset('before'), preset('failed', [executor('ptc')]), preset('after')]
  h.activate = ({ preset }) => { if (preset === 'failed') throw new Error('mount exploded') }
  const result = await h.auto.refresh()
  assert.equal(result.state, 'running')
  assert.deepEqual(result.rows.map(({ id, state }) => [id, state]), [
    ['before', 'automatic'], ['failed', 'failed'], ['after', 'automatic'],
  ])
  assert.ok(result.rows[1].reason)
  const [before, failed, after] = h.mounts
  assert.equal(failed.state, DISPOSED)
  assert.deepEqual([...h.ops.children], [before, after])
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0].join(' '), /mount exploded/)

  h.activate = undefined
  assert.deepEqual(summarize(await h.auto.refresh()), {
    before: ['automatic', 'native'], failed: ['automatic', 'ptc'], after: ['automatic', 'native'],
  })
  assert.equal(h.mounts.length, 4)
  assert.deepEqual([...h.ops.children], [before, after, h.mounts[3]])
})
