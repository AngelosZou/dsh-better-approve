/**
 * Review-engine and host-integration tests. Run: node test/review.test.mjs
 *
 * The review engine is a port of the shipped Auto review reviewer, so these
 * tests cover the safety protocol, the request shape (no `temperature`), and
 * the two denied-call policies end to end through the real plugin `apply()`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import {
  CUA_ACCESS_POLICY,
  REVIEW_POLICY,
  askUserDecision,
  deniedDecision,
  parseDecision,
  readDecision,
  resolveReviewerRoute,
  reviewRequestOptions,
} from '../lib/review.js'
import { apply as applyHost } from '../lib/index.js'
import { emptyConfig } from '../lib/settings.js'

const root = await mkdtemp(join(os.tmpdir(), 'dba-review-'))

// --------------------------------------------------------------- protocol
assert.deepEqual(parseDecision('{"risk":"low","decision":"allow"}'), { risk: 'low', decision: 'allow' })
assert.deepEqual(parseDecision('{"risk":"medium","decision":"allow"}'), { risk: 'medium', decision: 'allow' })
assert.deepEqual(
  parseDecision('{"risk":"medium","decision":"deny","reason":"needs authorization"}'),
  { risk: 'medium', decision: 'deny', reason: 'needs authorization' },
)
assert.deepEqual(parseDecision('{"risk":"high","decision":"deny"}'), { risk: 'high', decision: 'deny' })

for (const invalid of [
  '{"risk":"low","decision":"deny"}',
  '{"risk":"high","decision":"allow"}',
  '{"risk":"medium","decision":"allow","reason":"x"}',
  '{"risk":"low","decision":"allow","extra":1}',
  '{"risk":"medium","decision":"deny","reason":1}',
  '[]',
  'null',
]) {
  assert.throws(() => parseDecision(invalid), /better-approve/, `rejected ${invalid}`)
}
assert.throws(
  () => parseDecision('{"risk":"low","risk":"medium","decision":"allow"}'),
  /repeats a JSON member/,
)

// ---------------------------------------------------------------- streams
/** @param {{type: string, text?: string}[]} blocks */
async function* decisionStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'reasoning' }
  yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } }
  yield { type: 'block-start', index: 1, blockType: 'text' }
  yield { type: 'text-delta', index: 1, text: text.slice(0, 5) }
  yield { type: 'text-delta', index: 1, text: text.slice(5) }
  yield { type: 'block-end', index: 1, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* failingStream(code, message) {
  yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
}

assert.deepEqual(
  await readDecision(decisionStream('{"risk":"low","decision":"allow"}')),
  { risk: 'low', decision: 'allow' },
)
await assert.rejects(
  () => readDecision(failingStream('INVALID_REQUEST', "Unsupported parameter: 'temperature' is not supported with this model.")),
  /INVALID_REQUEST.*temperature/,
)

async function* textOnly() {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"risk":"low","decision":"allow"}' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
assert.deepEqual(await readDecision(textOnly()), { risk: 'low', decision: 'allow' })

async function* toolCall() {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', name: 'x', arguments: '{}' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
await assert.rejects(() => readDecision(toolCall()), /exactly one text block/)

// ------------------------------------------------------------ request shape
const snapshot = {
  provider: 'session-provider',
  model: 'session-model',
  cwd: '/proj',
  history: [
    { kind: 'tool-schema', role: 'fact', mode: 'native', name: 'write', description: 'w', parameters: {} },
    { kind: 'tool-call', role: 'fact', mode: 'native', name: 'write', arguments: '{}' },
  ],
}
assert.deepEqual(
  resolveReviewerRoute(snapshot, { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'high' }),
  { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'high' },
)
assert.deepEqual(
  resolveReviewerRoute(snapshot, { provider: null, model: null, reasoningEffort: null }),
  { provider: 'session-provider', model: 'session-model' },
)
assert.throws(() => resolveReviewerRoute({ provider: '', model: '' }, undefined), /no reviewer route/)

const options = reviewRequestOptions({
  snapshot,
  route: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'medium' },
  signal: new AbortController().signal,
})
assert.equal(options.provider, 'openai')
assert.equal(options.model, 'gpt-5.2')
assert.equal(options.system, REVIEW_POLICY)
assert.equal(options.reasoningEffort, 'medium')
assert.equal(Object.hasOwn(options, 'temperature'), false, 'temperature is never sent')
assert.equal(options.messages.length, 3)
assert.equal(options.messages[0].content[0].text, 'ENVIRONMENT\n{\n  "cwd": "/proj"\n}')
function evidence(request) {
  return request.messages.slice(1).map(message => JSON.parse(message.content[0].text))
}
assert.deepEqual(evidence(options), snapshot.history)
assert.ok(options.messages.every(message => message.role === 'user' && message.content.length === 1))

// ----------------------------------------------------- fake Session surface
function makeSession({ previous = [], pending = '{"path":"a.txt"}', constraints = false } = {}) {
  const events = []
  const put = (seq, type, data) => { events[seq] = { type, seq, time: seq, data } }
  put(0, 'user/message', {
    role: 'user',
    content: constraints ? [
      { type: 'text', text: 'Never push to the remote.' },
      { type: 'text', text: 'You may also edit other files.' },
      { type: 'text', text: 'I revoke permission to edit other files.' },
    ] : [{ type: 'text', text: 'Please write the report' }],
    source: { kind: 'user', rpcId: 'rpc-1' },
  })
  if (constraints) put(events.length, 'user/message', {
    role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'Stay in the project.' }],
  })
  put(events.length, 'turn/start', { turn: 1 })
  put(events.length, 'step/start', { turn: 1, step: 1 })
  const assistantSeq = events.length
  const earlier = previous.map((args, index) => ({ id: `prior-${index}`, name: 'write', arguments: args }))
  put(assistantSeq, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [
        ...earlier.map(call => ({ type: 'tool-call', ...call })),
        { type: 'tool-call', id: 'call-1', name: 'write', arguments: pending },
        { type: 'tool-call', id: 'call-cua', name: 'cua', arguments: '{"method":"listApps","params":{}}' },
      ],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
    stream: [],
  })
  for (const { id, ...call } of earlier) put(events.length, 'tool/call', { turn: 1, step: 1, callId: id, ...call })
  put(events.length, 'tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'write', arguments: pending })
  put(events.length, 'tool/call', { turn: 1, step: 1, callId: 'call-cua', name: 'cua', arguments: '{"method":"listApps","params":{}}' })
  return {
    id: 's-1',
    header: { origin: undefined, parentSession: undefined },
    surface: { nodes: constraints ? [0, 1, assistantSeq] : [0, assistantSeq] },
    snapshotEvents: () => events,
    isOwnSeq: () => true,
    requestHeader: () => ({
      config: { provider: 'p', model: 'm' },
      tools: [{
        name: 'write',
        description: 'Write a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      }, {
        name: 'cua',
        description: 'Inspect or operate desktop applications',
        parameters: { type: 'object', properties: { method: { type: 'string' }, params: { type: 'object' } } },
      }],
    }),
  }
}

const session = makeSession()
const injected = []
const agent = {
  session,
  inject(message) { injected.push(message) },
}
const exec = {
  name: 'write',
  arguments: { path: 'a.txt' },
  rootCallId: 'call-1',
  callId: 'call-1',
  parent: undefined,
  agent,
  signal: new AbortController().signal,
}
const cuaExec = {
  name: 'cua',
  arguments: { method: 'listApps', params: {} },
  rootCallId: 'call-cua',
  callId: 'call-cua',
  parent: undefined,
  agent,
  signal: new AbortController().signal,
}

// ---------------------------------------------------- plugin integration
function makeHarness() {
  let currentPreset = 'auto'
  let approvalPolicy = 'ask'
  let streamFactory = () => decisionStream('{"risk":"low","decision":"allow"}')
  const captured = []
  const listeners = []
  const provided = {}
  const effects = []
  const ctx = {
    logger: { warn() {} },
    sessions: { list: () => [session] },
    permissionPresets: {
      current: () => currentPreset,
      registerAuto: () => async () => {},
      set: () => {},
    },
    approval: { overrideOf: () => approvalPolicy },
    workingDirectory: { ensure: async () => '/proj' },
    tools: {},
    llm: {
      stream(options) {
        captured.push(options)
        return streamFactory()
      },
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
      resolveModelInfo: async () => ({
        reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'medium', name: 'Medium' }], defaultEffort: 'medium' },
      }),
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    on(event, listener, options) {
      listeners.push({ event, listener, options })
      return () => {}
    },
    inject(names, callback) {
      if (names.includes('typert')) callback({ typert: { register() {} } })
    },
    provide(key, value) { provided[key] = value; return () => {} },
  }
  applyHost(ctx, { home: join(root, 'harness') })
  const gate = listeners.find(entry => entry.event === 'tools/pre-execute').listener
  const approval = listeners.find(entry => entry.event === 'approval/request')
  const userQuestions = listeners.find(entry => entry.event === 'user-questions/request')
  return {
    ctx,
    provided,
    captured,
    gate,
    approval,
    userQuestions,
    setPreset(value) { currentPreset = value },
    setApproval(value) { approvalPolicy = value },
    setStream(factory) { streamFactory = factory },
  }
}

const harness = makeHarness()
const api = harness.provided.betterApprove
assert.ok(api, 'the Remote service is provided')

// Providers/models/efforts surface.
assert.deepEqual(api.providers(), [{ id: 'openai', name: 'OpenAI' }])
assert.deepEqual(await api.models('openai'), [{ id: 'gpt-5.2', name: 'GPT-5.2' }])
assert.deepEqual((await api.efforts('openai', 'gpt-5.2')).efforts.map(e => e.id), ['high', 'medium'])

// Save a deny policy for this Session.
const savedStatus = await api.save('s-1', {
  reviewer: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'high' },
  onDenied: 'deny',
}, null)
assert.equal(savedStatus.config.reviewer.provider, 'openai')
assert.equal(savedStatus.config.onDenied, 'deny')
assert.equal(savedStatus.active, true)
assert.equal(savedStatus.approvalPolicy, 'ask')

// Reject an unsupported effort.
await assert.rejects(
  () => api.save('s-1', {
    reviewer: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'ultra' },
    onDenied: 'deny',
  }, null),
  /does not offer reasoning effort/,
)

// A reviewer allow delegates to the downstream decision and sends the configured
// route with no temperature.
let downstreamCalls = 0
const downstream = async () => { downstreamCalls += 1; return { kind: 'allow' } }
harness.setStream(() => decisionStream('{"risk":"low","decision":"allow"}'))
let decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'allow')
assert.equal(downstreamCalls, 1)
assert.equal(harness.captured[0].provider, 'openai')
assert.equal(harness.captured[0].model, 'gpt-5.2')
assert.equal(harness.captured[0].reasoningEffort, 'high')
assert.equal(Object.hasOwn(harness.captured[0], 'temperature'), false)

// Policy deny: a reviewer denial is final and carries the review result.
harness.setStream(() => decisionStream('{"risk":"medium","decision":"deny","reason":"needs explicit authorization"}'))
downstreamCalls = 0
decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'deny')
assert.equal(downstreamCalls, 0, 'a finalized denial never delegates')
assert.equal(decision.info.code, 'AUTO_REVIEW_DENIED')
assert.match(decision.reason, /risk: medium/)
assert.match(decision.reason, /needs explicit authorization/)

// Policy ask: the same denial becomes a user confirmation.
await api.save('s-1', emptyConfig(), null)
harness.setStream(() => decisionStream('{"risk":"medium","decision":"deny","reason":"scope unclear"}'))
downstreamCalls = 0
decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'ask')
assert.equal(downstreamCalls, 1)
assert.match(decision.displayReason.zh, /scope unclear/)
assert.match(decision.displayReason.en, /scope unclear/)

// A downstream denial still wins over the reviewer's ask.
downstreamCalls = 0
decision = await harness.gate(exec, async () => { downstreamCalls += 1; return { kind: 'deny', reason: 'blocked' } })
assert.equal(decision.kind, 'deny')
assert.equal(decision.reason, 'blocked')

// Under the never approval policy an ask cannot happen: finalize the denial.
harness.setApproval('never')
decision = await harness.gate(exec, async () => ({ kind: 'allow' }))
assert.equal(decision.kind, 'deny')
assert.equal(decision.info.code, 'AUTO_REVIEW_DENIED')
harness.setApproval('ask')

// Reviewer failure under ask policy asks the user; under deny policy it fails closed.
harness.setStream(() => failingStream('INVALID_REQUEST', "Unsupported parameter: 'temperature' is not supported with this model."))
downstreamCalls = 0
decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'ask')
assert.equal(downstreamCalls, 1)
assert.match(decision.displayReason.zh, /temperature/)

harness.setStream(() => failingStream('INVALID_REQUEST', 'boom'))
await api.save('s-1', { reviewer: { provider: null, model: null, reasoningEffort: null }, onDenied: 'deny' }, null)
downstreamCalls = 0
decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'deny')
assert.equal(downstreamCalls, 0)
assert.match(decision.reason, /Auto review of tool "write" failed/)
assert.match(decision.reason, /boom/)

// Non-auto Sessions and the outer run_code transport skip the gate entirely.
harness.setPreset('workspace-write')
const before = harness.captured.length
downstreamCalls = 0
decision = await harness.gate(exec, async () => { downstreamCalls += 1; return { kind: 'allow' } })
assert.equal(decision.kind, 'allow')
assert.equal(downstreamCalls, 1)
assert.equal(harness.captured.length, before, 'no reviewer call outside auto')

harness.setPreset('auto')
decision = await harness.gate({ ...exec, name: 'run_code', parent: undefined }, async () => ({ kind: 'allow' }))
assert.equal(decision.kind, 'allow')
assert.equal(harness.captured.length, before, 'the outer run_code transport is not reviewed')

// Raw CUA actions are exempt by default; opting in restores native per-call review.
await api.save('s-1', emptyConfig(), null)
let cuaBefore = harness.captured.length
decision = await harness.gate(cuaExec, async () => ({ kind: 'allow' }))
assert.equal(decision.kind, 'allow')
assert.equal(harness.captured.length, cuaBefore, 'raw cua actions are not reviewed by default')

await api.save('s-1', {
  ...emptyConfig(),
  cua: { appAccess: 'auto', actionReview: 'auto' },
}, null)
harness.setStream(() => decisionStream('{"risk":"low","decision":"allow"}'))
decision = await harness.gate(cuaExec, async () => ({ kind: 'allow' }))
assert.equal(decision.kind, 'allow')
assert.equal(harness.captured.length, cuaBefore + 1, 'opting in reviews each raw cua action')
assert.equal(harness.captured.at(-1).system, REVIEW_POLICY)

// Presets: create, list, apply to this Session.
const presetResult = await api.savePreset({
  name: 'Strict GPT',
  description: 'gpt strict',
  config: { reviewer: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'medium' }, onDenied: 'deny' },
})
const presetId = presetResult.preset.id
assert.ok(presetResult.presets.some(preset => preset.id === presetId))
const applied = await api.applyPreset('s-1', presetId)
assert.equal(applied.presetId, presetId)
assert.equal(applied.config.onDenied, 'deny')
assert.equal(applied.config.reviewer.model, 'gpt-5.2')

const deleted = await api.deletePreset(presetId)
assert.equal(deleted.presets.some(preset => preset.id === presetId), false)
await assert.rejects(() => api.deletePreset('builtin:follow-ask'), /内置/)

// Reset clears the Session binding.
const reset = await api.reset('s-1')
assert.equal(reset.presetId, null)
assert.equal(reset.config.onDenied, 'ask')
assert.deepEqual(reset.config, emptyConfig())

// ------------------------------------------- reviewer-window request preflight
const repeatedArguments = JSON.stringify({ path: 'history.txt', content: '审'.repeat(1300) })
const withEvidence = {
  ...exec, agent: { ...agent, session: makeSession({ previous: [repeatedArguments, repeatedArguments], constraints: true }) },
}
const preparedRoutes = []
const { llm } = harness.ctx
llm.prepareCall = async (route, signal) => {
  preparedRoutes.push([route.provider, route.model, route.reasoningEffort])
  signal.throwIfAborted()
  return {
    config: { ...route, maxTokens: 1024 },
    context: { contextWindow: route.model === 'gpt-5.2' ? 7000 : 13500 },
    stream(options) {
      assert.equal(options.maxTokens, 1024)
      return llm.stream(options)
    },
  }
}
harness.setStream(() => decisionStream('{"risk":"low","decision":"allow"}'))
await api.save('s-1', { ...emptyConfig(), optimizeReviewRequest: false }, null)
assert.equal((await harness.gate(withEvidence, downstream)).kind, 'allow')
assert.equal(preparedRoutes.length, 0, 'off dispatches without any window lookup')
const native = harness.captured.at(-1)
assert.equal(native.system, REVIEW_POLICY)
assert.deepEqual(evidence(native).map(entry => entry.kind), [
  'user-message', 'user-message', 'user-message', 'user-message', 'tool-call', 'tool-call', 'tool-call', 'tool-schema', 'tool-call',
])
assert.equal(evidence(native).at(-1).arguments, '{"path":"a.txt"}')
await api.reset('s-1')
decision = await harness.gate(withEvidence, downstream)
assert.equal(decision.kind, 'allow', decision.displayReason?.en)
assert.deepEqual(preparedRoutes, [['p', 'm', undefined]], 'the default budgets the actual Session reviewer route')
const optimized = harness.captured.at(-1)
assert.match(optimized.system, /argumentsRef/)
const fullArguments = new Map(evidence(optimized).filter(entry => entry.argumentsId !== undefined)
  .map(entry => [entry.argumentsId, entry.arguments]))
assert.equal(fullArguments.size, 1)
const restored = evidence(optimized).map(({ argumentsId, argumentsRef, ...entry }) =>
  argumentsRef === undefined ? entry : { ...entry, arguments: fullArguments.get(argumentsRef) })
assert.deepEqual(restored, evidence(native), 'including order, earlier restrictions, revocations and the pending action')

await api.save('s-1', {
  ...emptyConfig(), reviewer: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'high' },
}, null)
let requestCount = harness.captured.length
decision = await harness.gate(withEvidence, downstream)
assert.deepEqual(preparedRoutes.at(-1), ['openai', 'gpt-5.2', 'high'])
assert.equal(decision.kind, 'ask')
assert.match(decision.displayReason.zh, /Review context too large.*model window 7000/)
assert.equal(harness.captured.length, requestCount, 'no dispatch when optimized evidence still exceeds the actual window')
assert.equal((await harness.gate(withEvidence, async () => ({ kind: 'deny', reason: 'downstream' }))).reason, 'downstream')

const hugeArguments = JSON.stringify({ path: 'a.txt', content: 'x'.repeat(15000) })
const hugePending = {
  ...exec, arguments: JSON.parse(hugeArguments), agent: { ...agent, session: makeSession({ pending: hugeArguments }) },
}
await api.save('s-1', { ...emptyConfig(), onDenied: 'deny' }, null)
decision = await harness.gate(hugePending, downstream)
assert.equal(decision.kind, 'deny')
assert.equal(harness.captured.length, requestCount, 'oversized pending arguments cannot be cut or sent')
await api.save('s-1', { ...emptyConfig(), optimizeReviewRequest: false }, null)
const prepares = preparedRoutes.length
assert.equal((await harness.gate(hugePending, downstream)).kind, 'allow')
assert.equal(preparedRoutes.length, prepares)
assert.equal(evidence(harness.captured.at(-1)).at(-1).arguments, hugeArguments)

await api.reset('s-1')
requestCount = harness.captured.length
harness.setStream(() => failingStream('INVALID_REQUEST', 'context_length_exceeded'))
decision = await harness.gate(exec, downstream)
assert.equal(decision.kind, 'ask')
assert.equal(harness.captured.length, requestCount + 1, 'a provider context rejection is not retried by the plugin')
delete llm.prepareCall

assert.ok(harness.approval, 'the approval annotation wrapper registered')
assert.deepEqual(harness.approval.options, { prepend: true })

async function answerApproval(options) {
  injected.length = 0
  const result = await harness.approval.listener({
    agent,
    toolName: options.toolName || 'write',
    callId: options.callId || 'call-1',
    ...options.reason === undefined ? {} : { reason: options.reason },
  }, async () => options.outcome)
  return {
    result,
    messages: injected.map(message => ({
      role: message.role,
      source: message.source,
      text: message.content[0].text,
    })),
  }
}

assert.deepEqual(await api.annotateApproval('s-1', 'call-1', 'write', '', '   '), { stored: false })
let approvalAnswer = await answerApproval({ outcome: 'allowed-once' })
assert.equal(approvalAnswer.result, 'allowed-once')
assert.equal(approvalAnswer.messages.length, 0, 'a blank annotation changes nothing')

assert.deepEqual(
  await api.annotateApproval('s-1', 'call-1', 'write', '', '  keep the scope tight  '),
  { stored: true },
)
approvalAnswer = await answerApproval({ outcome: 'allowed-once' })
assert.equal(approvalAnswer.result, 'allowed-once')
assert.equal(approvalAnswer.messages.length, 1)
assert.equal(approvalAnswer.messages[0].role, 'user')
assert.deepEqual(approvalAnswer.messages[0].source, { kind: 'user-approval' })
assert.equal(
  approvalAnswer.messages[0].text,
  '请求已放行，用户对请求做出的批注：keep the scope tight',
)
approvalAnswer = await answerApproval({ outcome: 'allowed-once' })
assert.equal(approvalAnswer.messages.length, 0, 'a consumed annotation never repeats')

await api.annotateApproval('s-1', 'call-2', 'write', 'needs review', 'use the other path')
approvalAnswer = await answerApproval({ callId: 'call-2', reason: 'needs review', outcome: 'rejected' })
assert.equal(approvalAnswer.result, 'rejected')
assert.equal(
  approvalAnswer.messages[0].text,
  '请求被拒绝，用户对请求做出的批注：use the other path',
)

await api.annotateApproval('s-1', 'call-3', 'write', '', 'ignored')
approvalAnswer = await answerApproval({ callId: 'call-3', outcome: 'cancelled' })
assert.equal(approvalAnswer.result, 'cancelled')
assert.equal(approvalAnswer.messages.length, 0, 'a withdrawn request never delivers an annotation')
approvalAnswer = await answerApproval({ callId: 'call-3', outcome: 'allowed-once' })
assert.equal(approvalAnswer.messages.length, 0, 'a withdrawn request discards its annotation')

await api.annotateApproval('s-1', 'call-4', 'write', '', 'targeted')
approvalAnswer = await answerApproval({ callId: 'call-5', outcome: 'allowed-once' })
assert.equal(approvalAnswer.messages.length, 0, 'an annotation never crosses tool calls')
approvalAnswer = await answerApproval({ callId: 'call-4', outcome: 'allowed-once' })
assert.match(approvalAnswer.messages[0].text, /targeted$/)

await api.annotateApproval('s-1', '', 'echo', '', 'no call id')
injected.length = 0
let noCallIdOutcome = await harness.approval.listener(
  { agent, toolName: 'echo' },
  async () => 'allowed-once',
)
assert.equal(noCallIdOutcome, 'allowed-once')
assert.equal(injected.length, 1, 'a call-less approval still matches its annotation')
assert.match(injected[0].content[0].text, /no call id$/)

await api.annotateApproval('s-1', 'call-6', 'write', '', 'discarded on transport failure')
await assert.rejects(
  () => harness.approval.listener(
    { agent, toolName: 'write', callId: 'call-6' },
    async () => { throw new Error('transport died') },
  ),
  /transport died/,
)
approvalAnswer = await answerApproval({ callId: 'call-6', outcome: 'allowed-once' })
assert.equal(approvalAnswer.messages.length, 0, 'a failed answer discards its annotation')

await assert.rejects(
  () => api.annotateApproval('s-1', 'call-7', 'write', '', 'x'.repeat(4001)),
  /cannot exceed 4000 characters/,
)
await assert.rejects(
  () => api.annotateApproval('s-1', 'call-7', 'write', '', 42),
  /must be text/,
)
await assert.rejects(
  () => api.annotateApproval('s-1', 'call-7', '', '', 'hello'),
  /needs its tool name/,
)
await assert.rejects(
  () => api.annotateApproval('missing-session', 'call-7', 'write', '', 'hello'),
  /Session is not live/,
)

// ------------------------------------------ CUA application-access review
assert.ok(harness.userQuestions, 'the CUA application-access gate registered')
assert.deepEqual(harness.userQuestions.options, { prepend: true })

function cuaAccessQuestion(id = 'cua-app-access') {
  return {
    id,
    question: 'Allow computer use to launch if needed, read, capture, and control Calculator?',
    detail: 'The session may read and operate the application.',
    options: [
      { label: 'Allow for this session' },
      { label: 'Deny' },
      { label: 'Always allow' },
      { label: 'Always deny' },
    ],
    intent: {
      kind: 'approval',
      approve: 'Allow for this session',
      reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
      subject: { name: 'Calculator' },
    },
  }
}

const humanDenied = { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }

async function askCua(question, nextResult = humanDenied, preset = 'auto') {
  harness.setPreset(preset)
  let nextCalls = 0
  const result = await harness.userQuestions.listener({
    agent,
    questions: [question],
    signal: new AbortController().signal,
  }, async () => {
    nextCalls += 1
    return nextResult
  })
  return { result, nextCalls }
}

// Default: the user decides; the configured reviewer is never consulted.
await api.save('s-1', emptyConfig(), null)
const userQuestionBefore = harness.captured.length
let cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, humanDenied)
assert.equal(cuaAnswer.nextCalls, 1, 'default CUA app access delegates to the human answerer')
assert.equal(harness.captured.length, userQuestionBefore, 'default CUA app access never calls the reviewer')

// Auto app-access review: allow grants only this Session, never "Always allow".
await api.save('s-1', {
  ...emptyConfig(),
  cua: { appAccess: 'auto', actionReview: 'off' },
}, null)
harness.setStream(() => decisionStream('{"risk":"low","decision":"allow"}'))
cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, {
  answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }],
})
assert.equal(cuaAnswer.nextCalls, 0, 'an automatic allow answers without asking the human')
const accessRequest = harness.captured.at(-1)
assert.equal(accessRequest.system, CUA_ACCESS_POLICY)
const grant = evidence(accessRequest).at(-1)
assert.equal(grant.kind, 'application-access-request')
assert.equal(grant.arguments.application, 'Calculator')
assert.equal(grant.arguments.scope, 'session')

// Reviewer denial under the deny policy becomes CUA's own reject answer.
await api.save('s-1', {
  ...emptyConfig(),
  onDenied: 'deny',
  cua: { appAccess: 'auto', actionReview: 'off' },
}, null)
harness.setStream(() => decisionStream('{"risk":"medium","decision":"deny","reason":"the user did not ask for this app"}'))
cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
assert.equal(cuaAnswer.nextCalls, 0, 'a finalized denial never falls back to the human')

// Reviewer denial under the ask policy hands the original question to the user.
await api.save('s-1', {
  ...emptyConfig(),
  cua: { appAccess: 'auto', actionReview: 'off' },
}, null)
harness.setStream(() => decisionStream('{"risk":"medium","decision":"deny"}'))
cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, humanDenied)
assert.equal(cuaAnswer.nextCalls, 1, 'onDenied=ask delegates to the human answerer')

// Reviewer failure follows the same onDenied policy.
await api.save('s-1', {
  ...emptyConfig(),
  onDenied: 'deny',
  cua: { appAccess: 'auto', actionReview: 'off' },
}, null)
harness.setStream(() => failingStream('INVALID_REQUEST', 'boom'))
cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
assert.equal(cuaAnswer.nextCalls, 0)

await api.save('s-1', {
  ...emptyConfig(),
  cua: { appAccess: 'auto', actionReview: 'off' },
}, null)
harness.setStream(() => failingStream('INVALID_REQUEST', 'boom'))
cuaAnswer = await askCua(cuaAccessQuestion())
assert.deepEqual(cuaAnswer.result, humanDenied)
assert.equal(cuaAnswer.nextCalls, 1)

// Only `cua-app-access` is intercepted: ordinary questions and system input
// stay on their native answerers even when CUA app access is auto-reviewed.
harness.setStream(() => decisionStream('{"risk":"low","decision":"allow"}'))
const reviewerCallsBefore = harness.captured.length
cuaAnswer = await askCua(cuaAccessQuestion('cua-system-input'))
assert.equal(cuaAnswer.nextCalls, 1, 'cua-system-input is not intercepted')
assert.equal(harness.captured.length, reviewerCallsBefore)

cuaAnswer = await askCua({
  id: 'ask_user_question',
  question: 'Which environment?',
  options: [{ label: 'Staging' }, { label: 'Production' }],
})
assert.equal(cuaAnswer.nextCalls, 1, 'ordinary questions are not intercepted')
assert.equal(harness.captured.length, reviewerCallsBefore)

cuaAnswer = await askCua(cuaAccessQuestion(), humanDenied, 'workspace-write')
assert.equal(cuaAnswer.nextCalls, 1, 'CUA app-access review only applies under the auto preset')
assert.equal(harness.captured.length, reviewerCallsBefore)

// ------------------------------------------------------------ pure helpers
assert.equal(deniedDecision({ name: 'x' }, { risk: 'high', decision: 'deny' }).kind, 'deny')
assert.equal(askUserDecision({ name: 'x' }, 'why').kind, 'ask')

await rm(root, { recursive: true, force: true })
console.log('review.test.mjs: ok')
