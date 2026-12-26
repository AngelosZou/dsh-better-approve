/**
 * dsh-better-approve — dsh-go native panel.
 *
 * The dsh-go app does not render the Web Client half. This module registers a
 * native panel through the dsh-go bridge (`ctx.dshGo`) and edits the same
 * Session settings and presets through the `betterApprove` service exposed by
 * the Host half. There is no second store and no second validation path.
 *
 * @module dsh-better-approve/dshgo
 */

const PANEL_ID = 'review'
const VIEW_TITLE = { zh: '自动审查设置', en: 'Auto review settings' }

// ---------------------------------------------------------------- helpers

const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))
const clip = (value, max) => {
  const s = text(value)
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s
}
const errText = (error) => String(error && error.message ? error.message : error).replace(/^better-approve:\s*/, '')

function normalizeConfig(input) {
  const config = {
    reviewer: { provider: null, model: null, reasoningEffort: null },
    onDenied: 'ask',
    optimizeReviewRequest: true,
    cua: { appAccess: 'user', actionReview: 'off' },
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return config
  const reviewer = input.reviewer && typeof input.reviewer === 'object' ? input.reviewer : {}
  const textOrNull = (value) => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  }
  config.reviewer.provider = textOrNull(reviewer.provider)
  config.reviewer.model = textOrNull(reviewer.model)
  config.reviewer.reasoningEffort = textOrNull(reviewer.reasoningEffort)
  if ((config.reviewer.provider === null) !== (config.reviewer.model === null)) {
    config.reviewer.provider = null
    config.reviewer.model = null
  }
  config.onDenied = input.onDenied === 'deny' ? 'deny' : 'ask'
  config.optimizeReviewRequest = input.optimizeReviewRequest !== false
  const cua = input.cua && typeof input.cua === 'object' ? input.cua : {}
  config.cua.appAccess = cua.appAccess === 'auto' ? 'auto' : 'user'
  config.cua.actionReview = cua.actionReview === 'auto' ? 'auto' : 'off'
  return config
}

function toItems(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    let id = ''
    let label = ''
    if (typeof item === 'string') {
      id = item
      label = item
    } else if (item && typeof item === 'object') {
      id = typeof item.id === 'string' ? item.id : (typeof item.value === 'string' ? item.value : '')
      label = typeof item.name === 'string' && item.name ? item.name : id
    }
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: label || id })
  }
  return out
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`${label} timed out`))
    }, ms)
    Promise.resolve(promise).then((value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }, (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

// ---------------------------------------------------------------- plugin

export function installDshGo(ctx, serviceApi) {
  const states = new Map()
  const modelCache = new Map()
  const effortCache = new Map()

  const api = () => (serviceApi && typeof serviceApi === 'object' ? serviceApi : null)

  const statusKey = (status) => JSON.stringify({
    config: normalizeConfig(status?.config),
    presetId: status?.presetId ?? null,
  })

  const ensureState = (sessionId) => {
    let state = states.get(sessionId)
    if (!state) {
      state = { status: null, config: null, presetId: null, mode: 'follow', baseKey: '', error: '', form: { name: '', desc: '' } }
      states.set(sessionId, state)
      if (states.size > 200) {
        const oldest = states.keys().next().value
        if (oldest !== undefined && oldest !== sessionId) states.delete(oldest)
      }
    }
    return state
  }

  const resetDraft = (state, status) => {
    state.status = status
    state.config = normalizeConfig(status?.config)
    state.presetId = status?.presetId ?? null
    state.mode = state.config.reviewer.provider && state.config.reviewer.model ? 'custom' : 'follow'
    state.baseKey = statusKey(status)
    state.error = ''
  }

  const loadState = async (service, scope) => {
    const sessionId = scope && typeof scope.sessionId === 'string' ? scope.sessionId : ''
    if (!sessionId) throw new Error('需要会话上下文')
    const status = await withTimeout(service.status(sessionId), 1800, 'status')
    const state = ensureState(sessionId)
    if (statusKey(status) !== state.baseKey) resetDraft(state, status)
    else state.status = status
    return { sessionId, state, status }
  }

  const modelList = async (service, provider) => {
    const hit = modelCache.get(provider)
    if (hit && Date.now() - hit.at < 60_000) return hit
    try {
      const raw = await withTimeout(service.models(provider), 1800, 'models')
      const value = toItems(raw)
      const entry = { at: Date.now(), value, error: '' }
      modelCache.set(provider, entry)
      return entry
    } catch (error) {
      return { at: 0, value: [], error: errText(error) }
    }
  }

  const effortList = async (service, provider, model) => {
    const key = `${provider}/${model}`
    const hit = effortCache.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit
    try {
      const raw = await withTimeout(service.efforts(provider, model), 1800, 'efforts')
      const value = {
        efforts: toItems(raw?.efforts),
        defaultEffort: raw?.defaultEffort ?? null,
        error: raw?.error ? text(raw.error) : '',
      }
      const entry = { at: Date.now(), value, error: '' }
      effortCache.set(key, entry)
      return entry
    } catch (error) {
      return { at: 0, value: { efforts: [], defaultEffort: null, error: '' }, error: errText(error) }
    }
  }

  const presetName = (preset, en) => {
    if (preset?.nameKey === 'preset.builtin.followAsk.name') return en ? 'Follow session model · confirm' : '跟随会话模型 · 用户二次确认'
    if (preset?.nameKey === 'preset.builtin.followDeny.name') return en ? 'Follow session model · reject' : '跟随会话模型 · 直接拒绝'
    return text(preset?.name) || text(preset?.id)
  }
  const presetDescription = (preset, en) => {
    if (preset?.descriptionKey === 'preset.builtin.followAsk.description') {
      return en ? 'Review with the Session model; ask me when a call is denied.' : '审查与当前会话使用同一模型；拒绝时由你手动确认。'
    }
    if (preset?.descriptionKey === 'preset.builtin.followDeny.description') {
      return en ? 'Review with the Session model; reject immediately and return the result.' : '审查与当前会话使用同一模型；拒绝时直接阻止并返回结果。'
    }
    return text(preset?.description)
  }

  const sameConfig = (left, right) => JSON.stringify(normalizeConfig(left)) === JSON.stringify(normalizeConfig(right))

  // ------------------------------------------------------------ view

  async function buildView(scope, caps) {
    const en = String(caps?.locale || '').toLowerCase().startsWith('en')
    const L = (zh, english) => (en ? english : zh)
    const root = (children) => ({ v: 2, type: 'stack', title: L(VIEW_TITLE.zh, VIEW_TITLE.en), children })
    const header = (value) => ({ type: 'text', text: value, style: { size: 'subtitle', weight: 'semibold' } })
    const sub = (value) => ({ type: 'text', text: value, tone: 'muted' })

    const service = api()
    if (!service) {
      return root([
        { type: 'callout', tone: 'warn', text: L('dsh-better-approve 未启用或未加载，无法读取自动审查设置。', 'dsh-better-approve is not enabled or loaded.') },
      ])
    }
    const sessionId = scope && typeof scope.sessionId === 'string' ? scope.sessionId : ''
    if (!sessionId) {
      return root([
        { type: 'callout', tone: 'info', text: L('需要会话上下文：请从对话详情页的「插件」页签打开这个面板。', 'Open this panel from a Session (Plugins tab).') },
      ])
    }

    let status
    try {
      status = await withTimeout(service.status(sessionId), 1800, 'status')
    } catch (error) {
      return root([{ type: 'callout', tone: 'bad', text: L('读取设置失败：', 'Could not load settings: ') + clip(errText(error), 120) }])
    }

    const state = ensureState(sessionId)
    if (statusKey(status) !== state.baseKey) resetDraft(state, status)
    else state.status = status

    // providers / models / efforts
    let providers = []
    try {
      providers = toItems(await withTimeout(Promise.resolve(service.providers()), 1200, 'providers'))
    } catch { providers = [] }

    const custom = state.mode === 'custom'
    const reviewer = state.config.reviewer
    const sessionRoute = status.sessionRoute && status.sessionRoute.provider && status.sessionRoute.model
      ? { provider: String(status.sessionRoute.provider), model: String(status.sessionRoute.model) }
      : null
    const route = custom
      ? (reviewer.provider && reviewer.model ? { provider: reviewer.provider, model: reviewer.model } : null)
      : sessionRoute

    let models = []
    let modelsError = ''
    if (custom && reviewer.provider) {
      const loaded = await modelList(service, reviewer.provider)
      models = loaded.value
      modelsError = loaded.error
    }
    let efforts = []
    let effortsError = ''
    if (route) {
      const loaded = await effortList(service, route.provider, route.model)
      efforts = loaded.value.efforts
      effortsError = loaded.error || loaded.value.error
    }

    const children = []
    children.push({ type: 'text', text: L(`权限预设：${text(status.preset) || '—'} · 审批策略：${text(status.approvalPolicy) || '—'}`, `Permission preset: ${text(status.preset) || '—'} · Approval: ${text(status.approvalPolicy) || '—'}`), tone: 'muted' })
    if (status.active === false) {
      children.push({ type: 'callout', tone: 'info', text: L('当前会话未启用自动审查；设置会在下次启用后生效。', 'Auto review is not active in this Session. These settings take effect the next time it is enabled.') })
    }
    if (status.approvalPolicy === 'never' && state.config.onDenied === 'ask') {
      children.push({ type: 'callout', tone: 'warn', text: L('当前会话的审批策略为“不询问”，因此“用户二次确认”也会直接按拒绝处理。', 'This Session uses the “never ask” approval policy, so “ask me” will still end as a rejection.') })
    }

    // ---- reviewer model
    children.push(header(L('审查模型', 'Reviewer model')))
    children.push({
      type: 'options', id: 'setSource',
      options: [
        { label: L('跟随当前会话模型', 'Follow the Session model'), value: 'follow' },
        { label: L('指定模型', 'Choose a model'), value: 'custom' },
      ],
      selected: custom ? 'custom' : 'follow',
    })
    if (!custom) {
      children.push(sub(sessionRoute
        ? L(`当前会话模型：${sessionRoute.provider} / ${sessionRoute.model}`, `Session model: ${sessionRoute.provider} / ${sessionRoute.model}`)
        : L('当前会话还没有模型信息；发送一条消息后可跟随会话模型选择思考强度。', 'The Session has no model yet. Send a message to choose the Session model’s reasoning effort.')))
    } else {
      children.push(sub(L('提供方', 'Provider')))
      if (!providers.length) {
        children.push(sub(L('没有可用的模型提供方。', 'No providers available.')))
      } else {
        children.push({
          type: 'list',
          items: providers.slice(0, 30).map((provider) => ({
            title: provider.name,
            subtitle: provider.id !== provider.name ? provider.id : undefined,
            trailing: provider.id === reviewer.provider ? L('当前', 'Current') : undefined,
            action: { id: 'setProvider', args: { value: provider.id } },
          })),
        })
        if (providers.length > 30) children.push(sub(L(`还有 ${providers.length - 30} 个提供方未显示`, `${providers.length - 30} more providers hidden`)))
      }
      children.push(sub(L('模型', 'Model')))
      if (!reviewer.provider) {
        children.push(sub(L('先选择提供方。', 'Choose a provider first.')))
      } else if (modelsError) {
        children.push({ type: 'callout', tone: 'warn', text: L('模型列表加载失败：', 'Could not load models: ') + clip(modelsError, 100) })
      } else if (!models.length) {
        children.push(sub(L('这个提供方下没有可用模型。', 'No models available for this provider.')))
      } else {
        children.push({
          type: 'list',
          items: models.slice(0, 40).map((model) => ({
            title: model.name,
            subtitle: model.id !== model.name ? model.id : undefined,
            trailing: model.id === reviewer.model ? L('当前', 'Current') : undefined,
            action: { id: 'setModel', args: { value: model.id } },
          })),
        })
        if (models.length > 40) children.push(sub(L(`还有 ${models.length - 40} 个模型未显示`, `${models.length - 40} more models hidden`)))
      }
    }

    children.push(sub(L('思考强度', 'Reasoning effort')))
    if (!route) {
      children.push(sub(L('先选择审查模型。', 'Choose the reviewer model first.')))
    } else {
      const rows = [{ label: L('默认（模型自身设置）', 'Default (model setting)'), value: '' }]
      for (const effort of efforts.slice(0, 20)) rows.push({ label: effort.name, value: effort.id })
      const current = reviewer.reasoningEffort
      if (current && !rows.some((row) => row.value === current)) {
        rows.push({ label: L(`${current}（当前模型未声明）`, `${current} (not declared by this model)`), value: current })
      }
      children.push({
        type: 'list',
        items: rows.map((row) => ({
          title: row.label,
          trailing: (current ?? '') === row.value ? L('当前', 'Current') : undefined,
          action: { id: 'setEffort', args: { value: row.value } },
        })),
      })
      if (effortsError) children.push({ type: 'callout', tone: 'warn', text: L('思考强度加载失败：', 'Could not load reasoning efforts: ') + clip(effortsError, 100) })
    }

    children.push(sub(L('按审查模型的上下文窗口优化请求内容', 'Optimize request content for the reviewer model’s context window')))
    children.push({
      type: 'options', id: 'setOptimize',
      options: [
        { label: L('开启', 'On'), value: 'on' },
        { label: L('关闭', 'Off'), value: 'off' },
      ],
      selected: state.config.optimizeReviewRequest ? 'on' : 'off',
    })

    // ---- denied policy
    children.push(header(L('未通过时', 'When a call does not pass')))
    children.push({
      type: 'options', id: 'setPolicy',
      options: [
        { label: L('用户二次确认', 'User confirmation'), description: L('暂停会话，等待用户确认', 'Pause the session and wait for user confirmation.'), value: 'ask' },
        { label: L('直接拒绝', 'Reject'), description: L('自动拒绝并返回审查的输出给请求者', 'Automatically reject and return the review output to the requester.'), value: 'deny' },
      ],
      selected: state.config.onDenied === 'deny' ? 'deny' : 'ask',
    })

    // ---- Computer Use
    children.push(header('Computer Use'))
    children.push(sub(L('CUA 应用访问请求', 'CUA application access requests')))
    children.push({
      type: 'options', id: 'setCuaAppAccess',
      options: [
        { label: L('始终用户决策', 'Always user-decided'), value: 'user' },
        { label: L('自动审查', 'Auto review'), value: 'auto' },
      ],
      selected: state.config.cua.appAccess === 'auto' ? 'auto' : 'user',
    })
    children.push(sub(L('CUA 应用内动作', 'Actions inside CUA applications')))
    children.push({
      type: 'options', id: 'setCuaActionReview',
      options: [
        { label: L('全部放行', 'Allow all'), value: 'off' },
        { label: L('逐次自动审查', 'Review every action'), value: 'auto' },
      ],
      selected: state.config.cua.actionReview === 'auto' ? 'auto' : 'off',
    })
    if (state.config.cua.actionReview === 'auto') {
      children.push({ type: 'callout', tone: 'warn', text: L('已启用逐次自动审查：CUA 操作可能明显变慢，并产生额外模型费用与误判。', 'Per-action review is enabled: CUA operations may become noticeably slower and incur extra model cost and misjudgments.') })
    }

    // ---- presets
    children.push(header(L('预设', 'Presets')))
    const presets = Array.isArray(status.presets) ? status.presets : []
    const currentPreset = presets.find((preset) => preset.id === state.presetId) || null
    const dirty = currentPreset !== null && !sameConfig(state.config, currentPreset.config)
    const rows = [{ title: L('不使用预设', 'No preset'), action: { id: 'pickPreset', args: { presetId: '' } }, trailing: state.presetId === null ? L('当前', 'Current') : undefined }]
    for (const preset of presets.slice(0, 30)) {
      rows.push({
        title: presetName(preset, en),
        subtitle: clip(presetDescription(preset, en), 80) || undefined,
        trailing: preset.id === state.presetId ? L('当前', 'Current') : undefined,
        action: { id: 'pickPreset', args: { presetId: preset.id } },
      })
    }
    children.push({ type: 'list', items: rows })
    children.push(sub(L('点一行预设即应用到当前会话；其余改动仍需点「保存」。', 'Tap a preset to apply it to this Session; other edits still need Save.')))
    if (presets.length > 30) children.push(sub(L(`还有 ${presets.length - 30} 个预设未显示`, `${presets.length - 30} more presets hidden`)))
    if (dirty) children.push({ type: 'callout', tone: 'warn', text: L('当前设置已相对预设修改；可更新预设或另存为新预设。', 'These settings differ from the preset. Update it or save them as a new preset.') })

    children.push({
      type: 'collapsible', label: L('保存为预设', 'Save as preset'), expanded: false,
      children: [{
        type: 'form', submit: 'savePreset', submitLabel: L('保存预设', 'Save preset'),
        children: [
          { type: 'textField', label: L('预设名称', 'Preset name'), bind: 'data.presetName', placeholder: L('例如：快速审查', 'For example: Quick review'), maxLength: 60, required: true },
          { type: 'textField', label: L('描述', 'Description'), bind: 'data.presetDesc', placeholder: L('描述（可选）', 'Description (optional)'), maxLength: 240 },
        ],
      }],
    })

    if (currentPreset && !currentPreset.builtIn) {
      children.push({
        type: 'actions',
        items: [{ label: L('更新当前预设', 'Update this preset'), action: 'updatePreset', icon: 'refresh' }],
      })
      children.push(sub(L(`删除预设「${presetName(currentPreset, en)}」？`, `Delete the preset “${presetName(currentPreset, en)}”?`)))
      children.push({ type: 'confirm', id: 'deletePreset', confirmLabel: L('删除', 'Delete'), cancelLabel: L('取消', 'Cancel') })
    }

    if (state.error) children.push({ type: 'callout', tone: 'bad', text: clip(state.error, 160) })

    children.push({
      type: 'actions',
      items: [
        { label: L('保存', 'Save'), action: 'save', icon: 'check' },
        { label: L('恢复默认', 'Reset'), action: 'reset', icon: 'refresh' },
        { label: L('重读', 'Reload'), action: 'reload', icon: 'refresh' },
      ],
    })

    return root(children)
  }

  // ------------------------------------------------------------ actions

  const valueOf = (event) => {
    let value = event?.value
    if (value && typeof value === 'object' && !Array.isArray(value) && 'value' in value) value = value.value
    if (Array.isArray(value)) value = value[0]
    return value
  }

  const argsOf = (event) => {
    const value = event?.value
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  const stringValue = (event) => {
    const value = valueOf(event)
    return typeof value === 'string' ? value : ''
  }

  const wrap = (handler) => async (scope, event) => {
    try {
      return await handler(scope, event)
    } catch (error) {
      return { toast: clip(errText(error), 36) }
    }
  }

  const requireService = () => {
    const service = api()
    if (!service) throw new Error('dsh-better-approve 未加载')
    return service
  }

  const actions = {
    setSource: wrap(async (scope, event) => {
      const service = requireService()
      const { state, status } = await loadState(service, scope)
      const value = stringValue(event)
      if (value === 'custom') {
        state.mode = 'custom'
        if (!state.config.reviewer.provider || !state.config.reviewer.model) {
          state.config.reviewer.provider = status.sessionRoute?.provider ?? null
          state.config.reviewer.model = status.sessionRoute?.model ?? null
          state.config.reviewer.reasoningEffort = null
        } else {
          state.mode = 'custom'
        }
      } else {
        state.mode = 'follow'
        state.config.reviewer.provider = null
        state.config.reviewer.model = null
        state.config.reviewer.reasoningEffort = null
      }
      return { refresh: true }
    }),

    setProvider: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      const value = stringValue(event)
      if (!value) return undefined
      state.mode = 'custom'
      state.config.reviewer.provider = value
      state.config.reviewer.model = null
      state.config.reviewer.reasoningEffort = null
      return { refresh: true }
    }),

    setModel: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      const value = stringValue(event)
      if (!value) return undefined
      state.mode = 'custom'
      state.config.reviewer.model = value
      state.config.reviewer.reasoningEffort = null
      return { refresh: true }
    }),

    setEffort: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      const value = stringValue(event)
      state.config.reviewer.reasoningEffort = value === '' ? null : value
      return { refresh: true }
    }),

    setOptimize: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      state.config.optimizeReviewRequest = stringValue(event) !== 'off'
      return { refresh: true }
    }),

    setPolicy: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      state.config.onDenied = stringValue(event) === 'deny' ? 'deny' : 'ask'
      return { refresh: true }
    }),

    setCuaAppAccess: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      state.config.cua.appAccess = stringValue(event) === 'auto' ? 'auto' : 'user'
      return { refresh: true }
    }),

    setCuaActionReview: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      state.config.cua.actionReview = stringValue(event) === 'auto' ? 'auto' : 'off'
      return { refresh: true }
    }),

    pickPreset: wrap(async (scope, event) => {
      const service = requireService()
      const { sessionId, state } = await loadState(service, scope)
      const rawPresetId = argsOf(event).presetId
      const presetId = typeof rawPresetId === 'string' ? rawPresetId : ''
      if (presetId === '') {
        const config = normalizeConfig(state.config)
        if (state.mode === 'custom' && (!config.reviewer.provider || !config.reviewer.model)) {
          return { toast: '请选择审查模型' }
        }
        if (state.mode === 'follow') {
          config.reviewer.provider = null
          config.reviewer.model = null
        }
        const status = await service.save(sessionId, config, null)
        resetDraft(state, status)
        return { refresh: true, toast: '已取消预设' }
      }
      const presets = Array.isArray(state.status?.presets) ? state.status.presets : []
      const preset = presets.find((candidate) => candidate.id === presetId)
      if (!preset) return { toast: '预设不存在' }
      // Applying a preset persists it immediately, so a tap has a visible effect
      // even before the user presses Save for any other draft edits.
      const status = await service.applyPreset(sessionId, presetId)
      resetDraft(state, status)
      return { refresh: true, toast: clip(`已应用：${presetName(preset, false)}`, 36) }
    }),

    savePreset: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      const values = event?.value && typeof event.value === 'object' && event.value.values && typeof event.value.values === 'object'
        ? event.value.values
        : {}
      const name = text(values['data.presetName']).trim()
      const description = text(values['data.presetDesc']).trim()
      if (name === '') return { toast: '请输入预设名称' }
      const config = normalizeConfig(state.config)
      if (state.mode === 'custom' && (!config.reviewer.provider || !config.reviewer.model)) {
        return { toast: '请选择审查模型' }
      }
      const result = await service.savePreset({ name, description, config })
      if (state.status) state.status = { ...state.status, presets: result.presets }
      state.presetId = result.preset.id
      state.form = { name: '', desc: '' }
      return { patch: { presetName: '', presetDesc: '' }, refresh: true, toast: '预设已保存' }
    }),

    updatePreset: wrap(async (scope, event) => {
      const service = requireService()
      const { state } = await loadState(service, scope)
      const presets = Array.isArray(state.status?.presets) ? state.status.presets : []
      const current = presets.find((preset) => preset.id === state.presetId)
      if (!current || current.builtIn) return { toast: '内置预设不能修改' }
      const config = normalizeConfig(state.config)
      if (state.mode === 'custom' && (!config.reviewer.provider || !config.reviewer.model)) {
        return { toast: '请选择审查模型' }
      }
      const result = await service.savePreset({
        id: current.id,
        name: current.name,
        description: current.description,
        config,
      })
      if (state.status) state.status = { ...state.status, presets: result.presets }
      state.presetId = result.preset.id
      return { refresh: true, toast: '预设已更新' }
    }),

    deletePreset: wrap(async (scope, event) => {
      const confirmed = event?.value && typeof event.value === 'object' && event.value.confirmed === true
      if (!confirmed) return undefined
      const service = requireService()
      const { state } = await loadState(service, scope)
      const presets = Array.isArray(state.status?.presets) ? state.status.presets : []
      const current = presets.find((preset) => preset.id === state.presetId)
      if (!current || current.builtIn) return undefined
      const result = await service.deletePreset(current.id)
      if (state.status) state.status = { ...state.status, presets: result.presets }
      state.presetId = null
      return { refresh: true, toast: '已删除预设' }
    }),

    save: wrap(async (scope, event) => {
      const service = requireService()
      const { sessionId, state } = await loadState(service, scope)
      const config = normalizeConfig(state.config)
      if (state.mode === 'custom' && (!config.reviewer.provider || !config.reviewer.model)) {
        return { toast: '请选择审查模型' }
      }
      if (state.mode === 'follow') {
        config.reviewer.provider = null
        config.reviewer.model = null
      }
      const status = await service.save(sessionId, config, state.presetId)
      resetDraft(state, status)
      state.form = { name: '', desc: '' }
      return { refresh: true, toast: '已保存' }
    }),

    reset: wrap(async (scope, event) => {
      const service = requireService()
      const { sessionId, state } = await loadState(service, scope)
      const status = await service.reset(sessionId)
      resetDraft(state, status)
      state.form = { name: '', desc: '' }
      return { patch: { presetName: '', presetDesc: '' }, refresh: true, toast: '已恢复默认' }
    }),

    reload: wrap(async (scope, event) => {
      const service = requireService()
      const { state, status } = await loadState(service, scope)
      resetDraft(state, status)
      state.form = { name: '', desc: '' }
      return { patch: { presetName: '', presetDesc: '' }, refresh: true }
    }),
  }

  // ------------------------------------------------------------ register

  const panelDef = () => ({
    view: buildView,
    data: (scope, emit) => {
      const sessionId = scope && typeof scope.sessionId === 'string' ? scope.sessionId : ''
      const state = sessionId ? ensureState(sessionId) : null
      const form = state?.form || { name: '', desc: '' }
      emit({ presetName: form.name || '', presetDesc: form.desc || '' })
      return () => {}
    },
    actions,
  })

  // ctx.get('dshGo') returns a fresh traced proxy on every call, so never compare
  // proxies by identity: that made this plugin unregister and re-register its
  // panel every 2 seconds (the App saw "插件已停用或者找不到" flicker).
  const ORIGINAL = Symbol.for('cordis.original')
  const rawService = (service) => {
    try {
      return service && typeof service === 'object' && service[ORIGINAL] ? service[ORIGINAL] : service
    } catch {
      return service
    }
  }

  let bridge = null
  let bridgeRaw = null
  let disposePanel = null

  const syncBridge = () => {
    let go = null
    try {
      go = typeof ctx.get === 'function' ? ctx.get('dshGo', false) : null
    } catch {
      go = null
    }
    const raw = rawService(go)
    if (raw === bridgeRaw) return
    if (disposePanel) {
      try { disposePanel() } catch { /* ignore */ }
      disposePanel = null
    }
    bridgeRaw = raw
    bridge = go
    if (!go || typeof go.panel !== 'function') return
    try {
      disposePanel = go.panel(PANEL_ID, panelDef())
    } catch {
      disposePanel = null
      bridge = null
      bridgeRaw = null
    }
  }

  syncBridge()
  const timer = setInterval(syncBridge, 2000)
  if (typeof timer.unref === 'function') timer.unref()
  if (typeof ctx.effect === 'function') {
    // Stop only our polling; the bridge drops panel registrations with the plugin.
    ctx.effect(() => () => clearInterval(timer))
  }
}
