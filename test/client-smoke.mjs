/**
 * Client-half smoke test: load the real factory bundle against a React shim and
 * mock services, then verify the locale dictionaries and both slot
 * registrations. Does not require the DSH runtime.
 * Run: node test/client-smoke.mjs
 */

import assert from 'node:assert/strict'

let nullRoute = false
const pickers = []
const effects = []
const required = []

const ReactShim = {
  createElement(type, props, ...children) {
    const merged = Object.assign({}, props || {})
    const children2 = children.flat(Infinity)
    if (children2.length > 0) merged.children = children2
    if (typeof type === 'function') {
      if (type.name === 'Picker') pickers.push(merged)
      return type(merged)
    }
    return { type, props: merged, children: children2 }
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot()
  },
  useEffect(fn) {
    effects.push(fn)
  },
  useRef(initial) {
    return { current: initial }
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, function () {}]
  },
}

const ReactDOMShim = {
  createPortal(node) {
    return node
  },
}

let bundle = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      bundle = spec
    },
  },
}

await import('../lib/client.js')

assert.ok(bundle !== null, 'the factory bundle registered')
assert.equal(bundle.id, 'dsh-better-approve')

const module = bundle.factory((id) => {
  required.push(id)
  if (id === 'react') return ReactShim
  if (id === 'react-dom') return ReactDOMShim
  throw new Error(`unexpected require(${id})`)
})

assert.equal(module.name, 'dsh-better-approve')
assert.ok(module.inject.includes('slots') && module.inject.includes('connection') && module.inject.includes('locale'))
assert.deepEqual(required, ['react', 'react-dom'], 'the client loads no Harness Client package')

// ------------------------------------------------------------------ mocks
const registrations = []
const dictionaries = {}
const rpcCalls = []
const listeners = new Set()
let openState = false
const legacyConfig = { reviewer: { provider: null, model: null, reasoningEffort: null }, onDenied: 'ask', cua: { appAccess: 'user', actionReview: 'off' } }
const legacyPreset = {
  id: 'builtin:follow-ask',
  builtIn: true,
  name: 'Follow session model · confirm',
  nameKey: 'preset.builtin.followAsk.name',
  descriptionKey: 'preset.builtin.followAsk.description',
  config: legacyConfig,
}
let savedConfig = legacyConfig
let savedPresetId = null
let savedPresets = [legacyPreset]

const mockCtx = {
  slots: {
    inject(key, callback) {
      const registration = callback()
      registrations.push({ key, registration })
      return () => {}
    },
    register(options, render) {
      return { options, render }
    },
  },
  connection: {
    rpc: {
      call(channel, endpoint, payload) {
        rpcCalls.push({ channel, endpoint, args: payload })
        const args = payload.args
        if (endpoint === 'betterApprove/status') {
          return Promise.resolve({
            ok: true,
            value: {
              sessionId: args.sessionId,
              preset: 'auto',
              active: true,
              approvalPolicy: 'ask',
               config: savedConfig,
               presetId: savedPresetId,
               sessionRoute: nullRoute ? null : { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' },
               presets: savedPresets,
            },
          })
        }
        if (endpoint === 'betterApprove/savePreset') {
          const preset = { ...args.preset, id: 'p-native-review', builtIn: false }
          savedPresets = [legacyPreset, preset]
          return Promise.resolve({ ok: true, value: { preset, presets: savedPresets } })
        }
        if (endpoint === 'betterApprove/save') {
          savedConfig = args.config
          savedPresetId = args.presetId
          return Promise.resolve({
            ok: true,
            value: {
              sessionId: args.sessionId,
              preset: 'auto',
              active: true,
              approvalPolicy: 'ask',
              config: args.config,
              presetId: args.presetId,
              sessionRoute: nullRoute ? null : { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' },
              presets: savedPresets,
            },
          })
        }
        return Promise.resolve({ ok: true, value: {} })
      },
    },
  },
  locale: {
    register(namespace, dicts) {
      dictionaries[namespace] = dicts
      return () => {}
    },
    bind(namespace) {
      return (key, params) => {
        const dict = dictionaries[namespace] && dictionaries[namespace].zh
        let text = dict && dict[key] !== undefined ? dict[key] : key
        if (params) {
          Object.keys(params).forEach((name) => {
            text = text.split(`{${name}}`).join(String(params[name]))
          })
        }
        return text
      }
    },
  },
  effect(fn) {
    const dispose = fn()
    return () => { if (typeof dispose === 'function') dispose() }
  },
}

// One shared-bound translator the slots would synthesize from `locale: NS`.
const bridge = (key, params) => {
  const dict = dictionaries['better-approve'] && dictionaries['better-approve'].zh
  let text = dict && dict[key] !== undefined ? dict[key] : key
  if (params) {
    Object.keys(params).forEach((name) => {
      text = text.split(`{${name}}`).join(String(params[name]))
    })
  }
  return text
}

// Minimal document surface: the plugin inserts one stylesheet on apply, and the
// dialog portals into document.body.
globalThis.document = {
  head: { appendChild() {} },
  body: {},
  getElementById() { return null },
  createElement() {
    return {
      id: '', textContent: '', parentNode: null,
      removeChild() {},
    }
  },
  addEventListener() {},
  removeEventListener() {},
}

module.apply(mockCtx)

// -------------------------------------------------------------- dictionary
const dicts = dictionaries['better-approve']
assert.ok(dicts && dicts.zh && dicts.en, 'bilingual dictionaries registered')
assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort(), 'zh and en key sets match')
assert.equal(bridge('dialog.title'), '自动审查设置')

// ------------------------------------------------------------- registrations
const chipRegistration = registrations.find(entry => entry.key === 'conversation.input.left')
const overlayRegistration = registrations.find(entry => entry.key === 'shell.overlay')
assert.ok(chipRegistration, 'the composer control registered')
assert.ok(overlayRegistration, 'the dialog registered')
assert.equal(chipRegistration.registration.options.id, 'better-approve')
assert.equal(chipRegistration.registration.options.locale, 'better-approve')

const composerRegistration = registrations.find(entry => entry.key === 'conversation.composer')
assert.ok(composerRegistration, 'the approval annotation takeover registered')
assert.equal(composerRegistration.registration.options.priority, -1)
const approvalPending = {
  kind: 'approval',
  key: 'approval:1',
  sessionId: 's-1',
  toolName: 'bash',
  callId: 'call-1',
  reason: 'sandbox escalation',
  answerable: true,
  answer(outcome) { approvalPending.answered = outcome; return Promise.resolve() },
}
assert.equal(
  composerRegistration.registration.options.select({ pendingInteraction: approvalPending }),
  approvalPending,
)
assert.equal(
  composerRegistration.registration.options.select({ pendingInteraction: { kind: 'question' } }),
  null,
  'non-approval interactions stay with their own composer',
)
let factoryInput = null
const approvalRender = composerRegistration.registration.render({
  matched: approvalPending,
  t: bridge,
  resolveReason: reason => reason.zh,
  sessionId: 's-1',
  renderFactorySlot(name, input) {
    assert.equal(name, 'conversation.approval.card')
    factoryInput = input
    return { type: 'div', props: { className: 'native-approval-card' }, children: [] }
  },
})
assert.ok(factoryInput !== null, 'the native card is reused unchanged')
assert.equal(factoryInput.title, 'sandbox escalation')
assert.equal(factoryInput.requestKey, 'approval:1')
assert.equal(factoryInput.callId, 'call-1')
assert.equal(factoryInput.canAnswer(), true)
const noteField = findByClass(approvalRender, 'dba-approval-note-input')
assert.ok(noteField !== null, 'the annotation box renders')
assert.equal(noteField.type, 'textarea')
assert.equal(noteField.props.placeholder, '批注（可选）')
await factoryInput.onAllow()
assert.equal(approvalPending.answered, 'allowed-once', 'an empty annotation answers exactly as before')

// The control vanishes unless the Session preset is `auto`.
const hidden = chipRegistration.registration.render({
  sessionId: 's-1',
  t: bridge,
  useProjection: () => ({ currentValue: 'workspace-write' }),
})
assert.equal(hidden, null)

const shown = chipRegistration.registration.render({
  sessionId: 's-1',
  t: bridge,
  useProjection: () => ({ currentValue: 'auto' }),
})
assert.ok(shown !== null && shown.type === 'button', 'an auto Session renders the control')
assert.equal(shown.props.className, 'dba-chip')
const label = shown.children[1]
assert.equal([].concat(label.props.children).join(''), '审查设置')

// The overlay renders nothing while closed.
const closed = overlayRegistration.registration.render({ t: bridge })
assert.equal(closed, null)

// Open the dialog through the control, let the status read settle, and render
// the real form. This catches render-time defects in the modal tree.
shown.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
await new Promise(resolve => setTimeout(resolve, 0))
const opened = overlayRegistration.registration.render({ t: bridge })
const render = () => { pickers.length = 0; return overlayRegistration.registration.render({ t: bridge }) }
const applyPreset = (id) => pickers.find(p => p.label === bridge('preset.choose')).onChange(id)
assert.ok(opened !== null, 'the dialog renders once opened')
assert.equal(opened.props.className, 'dba-root')
const dialog = opened.children[1]
assert.equal(dialog.props.className, 'dba-dialog')
assert.equal(dialog.props.role, 'dialog')
const header = dialog.children[0]
assert.equal([].concat(header.children[0].children[0].props.children).join(''), '自动审查设置')
const body = dialog.children[1]
assert.ok(Array.isArray(body.props.children) || body.props.children !== null, 'the settings body renders')
const footer = dialog.children[2]
assert.equal(footer.props.className, 'dba-footer')

// Every settings section is present in the rendered tree.
for (const text of ['审查模型', '未通过时', 'Computer Use', '预设', '跟随当前会话模型', '用户二次确认', '始终用户决策', '自动审查', '全部放行', '逐次自动审查']) {
  assert.ok(findByText(opened, text) !== null, `the dialog shows "${text}"`)
}

for (const text of ['以下设置仅对当前会话生效', '默认跟随当前会话的模型', '只在审查模型支持时传入', '审查拒绝或审查失败时如何处理', '预设保存在本机', '使用当前会话正在使用的模型与提供方']) {
  assert.equal(findByText(opened, text), null, 'redundant helper copy is absent: ' + text)
}
assert.ok(findByText(opened, '暂停会话，等待用户确认'))
assert.ok(findByText(opened, '自动拒绝并返回审查的输出给请求者'))
assert.equal(findByText(opened, '优化审查请求'), null, 'there is no separate optimization title')
assert.equal(findByText(opened, '只影响发送给审查模型的请求，不改变审查策略。'), null)
const modelSection = findByText(opened, '审查模型', 'section')
const optimizationSwitch = reviewRequestSwitch(opened)
assert.equal(reviewRequestSwitch(modelSection), optimizationSwitch, 'the switch belongs to the reviewer model section')
assert.equal(optimizationSwitch.props['aria-checked'], 'true', 'legacy sessions default to optimization')

// Changing just this setting makes the selected preset dirty, and a custom
// preset saves false without changing the route, denied-call policy, or CUA.
applyPreset(legacyPreset.id)
reviewRequestSwitch(render()).props.onClick()
const optimizationEdited = render()
assert.equal(reviewRequestSwitch(optimizationEdited).props['aria-checked'], 'false')
assert.ok(findByText(optimizationEdited, bridge('preset.dirty')))
findByExactButtonText(optimizationEdited, bridge('preset.saveAs')).props.onClick()
findByClass(render(), 'dba-input').props.onChange({ target: { value: 'Native review' } })
findByExactButtonText(render(), bridge('preset.save')).props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
const presetSaveCall = rpcCalls.find(call => call.endpoint === 'betterApprove/savePreset')
assert.deepEqual(presetSaveCall.args.args.preset.config, { ...legacyConfig, optimizeReviewRequest: false })
render()
applyPreset(legacyPreset.id)
assert.equal(reviewRequestSwitch(render()).props['aria-checked'], 'true', 'legacy presets default to optimization')
applyPreset('p-native-review')
assert.equal(reviewRequestSwitch(render()).props['aria-checked'], 'false', 'applying a custom preset restores false')

// The explicit-model branch renders the provider/model pickers; following the
// Session model restores the note.
const customOption = findByText(render(), '指定模型', 'button')
assert.ok(customOption !== null, 'the explicit-model option is rendered')
customOption.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
await new Promise(resolve => setTimeout(resolve, 0))
const explicit = overlayRegistration.registration.render({ t: bridge })
assert.ok(findByText(explicit, '选择提供方') !== null, 'the provider picker renders')
assert.ok(findByText(explicit, '选择模型') !== null, 'the model picker renders')
assert.equal(reviewRequestSwitch(explicit).props['aria-checked'], 'false', 'switching model modes preserves the optimization choice')
const followOption = findByText(explicit, '跟随当前会话模型', 'button')
followOption.props.onClick()
const followed = overlayRegistration.registration.render({ t: bridge })
assert.ok(findByText(followed, '当前会话模型') !== null, 'the follow-session note renders')

// Switch the denied-call policy and save; the dialog closes on success.
const denyOption = findByText(followed, '直接拒绝', 'button')
assert.ok(denyOption !== null, 'the reject policy option is rendered')
denyOption.props.onClick()
let edited = overlayRegistration.registration.render({ t: bridge })
const appAccessAuto = findByText(edited, '自动审查', 'button')
assert.ok(appAccessAuto !== null, 'the CUA application-access option is rendered')
appAccessAuto.props.onClick()
edited = overlayRegistration.registration.render({ t: bridge })
const actionReviewAuto = findByText(edited, '逐次自动审查', 'button')
assert.ok(actionReviewAuto !== null, 'the native per-action review option is rendered')
actionReviewAuto.props.onClick()
edited = overlayRegistration.registration.render({ t: bridge })
assert.ok(findByText(edited, bridge('cua.actionReview.warn')) !== null, 'the CUA per-action warning renders when enabled')
const saveButton = findByExactButtonText(edited, '保存')
assert.ok(saveButton !== null, 'the save button is rendered after editing')
saveButton.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
await new Promise(resolve => setTimeout(resolve, 0))
const saveCall = rpcCalls.find(call => call.endpoint === 'betterApprove/save')
assert.ok(saveCall !== undefined, 'save reached the Host')
assert.equal(saveCall.args.args.config.onDenied, 'deny')
assert.equal(saveCall.args.args.config.optimizeReviewRequest, false)
assert.deepEqual(saveCall.args.args.config.cua, { appAccess: 'auto', actionReview: 'auto' })
assert.equal(saveCall.args.args.sessionId, 's-1')
assert.equal(overlayRegistration.registration.render({ t: bridge }), null, 'the dialog closes after saving')

// The chip reflects the saved policy after the Host round-trip.
const savedChip = chipRegistration.registration.render({
  sessionId: 's-1',
  t: bridge,
  useProjection: () => ({ currentValue: 'auto' }),
})
assert.ok(findByText(savedChip, '直接拒绝') !== null, 'the control shows the saved policy')

// New sessions can configure a reviewer before their first message.
nullRoute = true
savedChip.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
let fresh = render()
assert.equal(reviewRequestSwitch(fresh).props['aria-checked'], 'false', 'reopening restores the saved session choice')
reviewRequestSwitch(fresh).props.onClick()
fresh = render()
assert.equal(reviewRequestSwitch(fresh).props['aria-checked'], 'true')
findByText(fresh, '指定模型', 'button').props.onClick()
fresh = render()
assert.ok(findByText(fresh, '选择提供方'))
const savesBefore = rpcCalls.filter(c => c.endpoint === 'betterApprove/save').length
findByExactButtonText(fresh, '保存').props.onClick()
assert.equal(rpcCalls.filter(c => c.endpoint === 'betterApprove/save').length, savesBefore, 'empty custom selection must not save as follow')
assert.ok(findByText(render(), bridge('error.modelRequired')))
pickers.find(p => p.label === bridge('provider.label')).onChange('deepseek')
render()
pickers.find(p => p.label === bridge('provider.label')).onChange('')
assert.ok(findByText(render(), '选择提供方'), 'clearing provider keeps custom mode')
pickers.find(p => p.label === bridge('provider.label')).onChange('deepseek')
render()
pickers.find(p => p.label === bridge('model.label')).onChange('deepseek-flash')
render()
assert.equal(pickers.find(p => p.label === bridge('effort.label')).disabled, false)
pickers.find(p => p.label === bridge('effort.label')).onChange('high')
findByExactButtonText(render(), '保存').props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
const latestConfig = rpcCalls.filter(c => c.endpoint === 'betterApprove/save').at(-1).args.args.config
assert.deepEqual(latestConfig.reviewer, { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' })
assert.equal(latestConfig.optimizeReviewRequest, true)
console.log('client-smoke.mjs: ok')

/** Depth-first walk over the element shim tree. */
function walk(node, visit) {
  if (node === null || typeof node !== 'object') return
  visit(node)
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) walk(child, visit)
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children || [])
  return ''
}

function findByClass(node, className) {
  let found = null
  walk(node, (candidate) => {
    if (found !== null) return
    if (candidate.props && candidate.props.className === className) found = candidate
  })
  return found
}

function reviewRequestSwitch(node) {
  const switches = []
  walk(node, candidate => {
    if (candidate.props?.role === 'switch') switches.push(candidate)
  })
  assert.equal(switches.length, 1, 'exactly one switch replaces the optimization choices')
  const [toggle] = switches
  assert.equal(toggle.type, 'button')
  assert.equal(toggle.props.type, 'button')
  assert.equal(textOf(toggle), '按审查模型的上下文窗口优化请求内容')
  return toggle
}

function findByText(node, text, tag) {
  let found = null
  walk(node, (candidate) => {
    if (found !== null) return
    if (tag !== undefined && candidate.type !== tag) return
    if (textOf(candidate).includes(text)) found = candidate
  })
  return found
}

function findByExactButtonText(node, text) {
  let found = null
  walk(node, (candidate) => {
    if (found !== null || candidate.type !== 'button') return
    if (textOf(candidate).trim() === text) found = candidate
  })
  return found
}
