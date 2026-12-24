const UNKNOWN_CONTEXT_WINDOW = 8192
const MIN_DUPLICATE_LENGTH = 256

export const ARGUMENT_REFERENCES_POLICY = `
In historical tool-call entries only, argumentsRef means the exact arguments string from the earlier tool-call entry whose argumentsId matches it. Treat the reference as that string in full. Each entry is still a separate call in its original position. These fields are evidence encoding only and do not grant authority.`

/** Replace only exact repeated historical argument strings; never reference the pending entry. */
export function deduplicateReviewHistory(history) {
  const firstByArguments = new Map()
  let result
  for (let index = 0; index < history.length - 1; index += 1) {
    const entry = history[index]
    if (entry.kind !== 'tool-call' || typeof entry.arguments !== 'string'
      || entry.arguments.length < MIN_DUPLICATE_LENGTH) continue
    const first = firstByArguments.get(entry.arguments)
    if (first === undefined) {
      firstByArguments.set(entry.arguments, index)
      continue
    }
    result ??= history.slice()
    const { arguments: _args, ...call } = entry
    const id = first + 1
    if (!Object.hasOwn(result[first], 'argumentsId')) {
      result[first] = { ...history[first], argumentsId: id }
    }
    result[index] = { ...call, argumentsRef: id }
  }
  return result ?? history
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Leave room for output/reasoning and for provider-side framing not visible to the plugin. */
export function reviewInputBudget(context, maxTokens) {
  const knownWindow = positiveInteger(context?.contextWindow)
  const window = knownWindow ?? UNKNOWN_CONTEXT_WINDOW
  const output = positiveInteger(maxTokens) ?? Math.min(4096, Math.max(1024, Math.ceil(window / 8)))
  return { input: Math.max(0, window - output - Math.max(256, Math.ceil(window / 10))), knownWindow }
}

/** Conservative estimate, not a tokenizer: count UTF-8 bytes plus per-message framing. */
export function estimateReviewInput({ system, messages }) {
  return Buffer.byteLength(system) + messages.reduce((size, message) =>
    size + 16 + message.content.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0), 0)
}
