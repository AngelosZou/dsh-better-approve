/**
 * dsh-go native panel checks. Run: node test/dshgo.test.mjs
 *
 * Boots installDshGo against a fake bridge and an in-memory betterApprove
 * service, then drives the generated v2 view and its actions.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDshGo } from '../lib/dshgo.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

// --------------------------------------------------------- manifest shape
const manifest = pkg.dshGo
assert.equal(manifest.v, 1)
assert.equal(manifest.contributes.panels.find(p => p.id === 'review')?.title.zh, '自动审查')
assert.equal(manifest.contributes['composer.actions'].find(a => a.id === 'review-settings')?.effect.page, 'panel:review')
assert.equal(manifest.contributes['composer.tools'].find(t => t.id === 'open-review')?.panel, 'review')
const ids = Object.values(manifest.contributes).flat().map(item => item.id)
assert.equal(new Set(ids).size, ids.length, 'native contribution ids are unique')

// --------------------------------------------------------------- harness
const empty = () => ({
  reviewer: { provider: null, model: null, reasoningEffort: null },
  onDenied: 'ask',
  optimizeReviewRequest: true,
  cua: { appAccess: 'user', actionReview: 'off' },
})
let config = empty()
let presetId = null
const presets = [
  {
    id: 'builtin:follow-ask',
    builtIn: true,
    name: 'Follow session model · confirm',
    nameKey: 'preset.builtin.followAsk.name',
    descriptionKey: 'preset.builtin.followAsk.description',
    config: empty(),
  },
  {
    id: 'builtin:follow-deny',
    builtIn: true,
    name: 'Follow session model · reject',
    nameKey: 'preset.builtin.followDeny.name',
    descriptionKey: 'preset.builtin.followDeny.description',
    config: { ...empty(), onDenied: 'deny' },
  },
]
const service = {
  async status() {
    return {
      sessionId: 's-1',
      preset: 'auto',
      active: true,
      approvalPolicy: 'ask',
      config,
      presetId,
      presets: presets.map(preset => ({ ...preset })),
      sessionRoute: { provider: 'p', model: 'm1', reasoningEffort: null },
    }
  },
  providers: () => [{ id: 'p', name: 'Provider P' }],
  models: async () => [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two' }],
  efforts: async () => ({ efforts: [{ id: 'low', name: 'Low' }], defaultEffort: null }),
  async save(_sessionId, next, id) {
    config = JSON.parse(JSON.stringify(next))
    presetId = id ?? null
    return service.status()
  },
  async savePreset(input) {
    const saved = {
      id: input.id ?? 'p-test',
      builtIn: false,
      name: input.name,
      description: input.description ?? '',
      config: JSON.parse(JSON.stringify(input.config)),
    }
    const at = presets.findIndex(preset => preset.id === saved.id)
    if (at >= 0) presets[at] = saved
    else presets.push(saved)
    return { preset: saved, presets: presets.map(preset => ({ ...preset })) }
  },
  async deletePreset(id) {
    const at = presets.findIndex(preset => preset.id === id)
    if (at >= 0) presets.splice(at, 1)
    return { presets: presets.map(preset => ({ ...preset })) }
  },
  async applyPreset(_sessionId, id) {
    const preset = presets.find(candidate => candidate.id === id)
    if (!preset) throw new Error('missing preset')
    config = JSON.parse(JSON.stringify(preset.config))
    presetId = preset.id
    return service.status()
  },
  async reset() {
    config = empty()
    presetId = null
    return service.status()
  },
}

let panel
const cleanups = []
const bridge = {
  v: 1,
  panel(id, definition) {
    assert.equal(id, 'review')
    panel = definition
    return () => { panel = undefined }
  },
  refresh() {},
}
const ctx = {
  logger: { warn() {} },
  get(name) { return name === 'dshGo' ? bridge : undefined },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
    return () => {}
  },
}

installDshGo(ctx, service)
assert.ok(panel, 'the panel is registered')
assert.equal(typeof panel.view, 'function')
assert.equal(typeof panel.data, 'function')

const scope = { sessionId: 's-1' }
const view = await panel.view(scope, { locale: 'zh-CN' })
assert.equal(view.v, 2)
assert.equal(view.title, '自动审查设置')
const options = id => view.children.find(child => child.type === 'options' && child.id === id)
assert.equal(options('setPolicy').selected, 'ask')

// Every action id referenced by the view has a handler.
const actionsIn = (node, found = new Set()) => {
  if (Array.isArray(node)) return node.reduce((all, item) => actionsIn(item, all), found)
  if (node && typeof node === 'object') {
    if (node.action) found.add(typeof node.action === 'string' ? node.action : node.action.id)
    for (const value of Object.values(node)) actionsIn(value, found)
  }
  return found
}
for (const action of actionsIn(view)) assert.equal(typeof panel.actions[action], 'function', `handler for ${action}`)

// Change and persist the denied-call policy.
assert.deepEqual(await panel.actions.setPolicy(scope, { value: { value: 'deny' } }), { refresh: true })
const saved = await panel.actions.save(scope, {})
assert.equal(saved.toast, '已保存')
assert.equal(config.onDenied, 'deny')

// Picking a preset applies it immediately.
const picked = await panel.actions.pickPreset(scope, { value: { presetId: 'builtin:follow-ask' } })
assert.match(picked.toast, /已应用/)
assert.equal(presetId, 'builtin:follow-ask')
assert.equal(config.onDenied, 'ask')

// Save a custom preset through the form shape, then apply and delete it.
const created = await panel.actions.savePreset(scope, {
  value: { values: { 'data.presetName': 'Native test', 'data.presetDesc': 'from the dsh-go panel' } },
})
assert.match(created.toast, /预设已保存/)
assert.equal(presets.find(preset => preset.id === 'p-test').name, 'Native test')
const afterSavePreset = await panel.view(scope, { locale: 'zh-CN' })
const presetRows = afterSavePreset.children.filter(child => child.type === 'list').at(-1).items
assert.equal(presetRows.find(row => row.trailing)?.title, 'Native test')
assert.deepEqual(await panel.actions.deletePreset(scope, { value: { confirmed: false } }), undefined)
assert.match((await panel.actions.deletePreset(scope, { value: { confirmed: true } })).toast, /已删除/)
assert.equal(presets.some(preset => preset.id === 'p-test'), false)

// Reset returns to the empty configuration and clears the Session record.
await panel.actions.reset(scope, {})
assert.deepEqual(config, empty())
assert.equal(presetId, null)

for (const dispose of cleanups) dispose()
console.log('dshgo.test.mjs: ok')
