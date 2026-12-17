/**
 * The llm/stream half of the gateway. It masks a structured request before
 * the provider adapter serializes it and, only when restoreLog was on for the
 * request, restores placeholders in the reply before the host consumes it.
 */
import { RequestBlocked, type RequestInfo, type StructuredExchange, type StructuredMaskMeta, type StructuredMaskResult, type StructuredRecordFields } from './engine.ts'
import { placeOf, type Hit, type Place } from './redact/mask.ts'
import { hasPlaceholder } from './redact/placeholder.ts'
import { mergeTally, newTally, type Restorer, type Tally } from './redact/restore.ts'
import { excludedAnnouncer, isExcluded } from './providers.ts'

export interface WireRequest {
  provider?: unknown
  model?: unknown
  messages?: readonly WireMessage[]
  system?: unknown
  tools?: readonly WireTool[]
  stop?: readonly unknown[]
  sessionId?: unknown
  purpose?: unknown
  signal?: unknown
  [key: string]: unknown
}

export type WireBlock =
  | { type: 'text'; text: string; [key: string]: unknown }
  | { type: 'reasoning'; text: string; [key: string]: unknown }
  | { type: 'tool-call'; id: string; name: string; arguments: string; [key: string]: unknown }
  | { type: 'tool-result'; content: readonly WireBlock[] | string; [key: string]: unknown }
  | { type: string; [key: string]: unknown }

export interface WireMessage {
  role?: unknown
  content: readonly WireBlock[] | string
  [key: string]: unknown
}

export interface WireTool {
  name?: unknown
  description?: unknown
  parameters?: unknown
  [key: string]: unknown
}

export type WireChunk =
  | { type: 'block-start'; index: number; blockType: string; [key: string]: unknown }
  | { type: 'text-delta'; index: number; text: string; [key: string]: unknown }
  | { type: 'reasoning-delta'; index: number; text: string; [key: string]: unknown }
  | { type: 'tool-call-delta'; index: number; id?: unknown; name?: unknown; argumentsDelta: string; [key: string]: unknown }
  | { type: 'block-end'; index: number; block: WireBlock; [key: string]: unknown }
  | { type: 'usage'; [key: string]: unknown }
  | { type: 'finish'; [key: string]: unknown }
  | { type: string; [key: string]: unknown }

interface DeltaChunk {
  type: 'text-delta' | 'reasoning-delta'
  index: number
  text: string
  [key: string]: unknown
}

interface BlockEndChunk {
  type: 'block-end'
  index: number
  block: WireBlock
  [key: string]: unknown
}

export interface StreamLlm {
  stream(options: WireRequest): AsyncIterable<WireChunk>
}

export type WireListener = (options: WireRequest, next: () => AsyncIterable<WireChunk>) => AsyncIterable<WireChunk>

export interface StreamOutcome {
  request: WireRequest
  /** Whether a masked copy, rather than the original object, must be dispatched. */
  changed: boolean
  restorer: Restorer
  tally: Tally
  restoring: boolean
  /** A stop sequence held a masked value, so it no longer matches what the model writes. */
  stopMasked: boolean
  /** Writes the request's record once; `partial` says the reply was cut off. */
  finish(partial?: boolean): void
}

export interface StreamEngine {
  maskStructuredText(text: string, meta?: StructuredMaskMeta): StructuredMaskResult | null
  maskStructuredJSON(text: string, meta?: StructuredMaskMeta): StructuredMaskResult | null
  recordStructuredRequest(fields: StructuredRecordFields): StructuredExchange
}

/**
 * A structured request this half does not know how to read. The gateway is
 * fail closed (docs/adr/0005): a shape it cannot walk might carry a value in a
 * place it would leave as it is, so the call is not sent at all.
 */
export class UnhandledShape extends Error {
  constructor(what: string) {
    super(`llm/stream request has ${what}, which this gateway cannot mask`)
    this.name = 'UnhandledShape'
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function infoOf(route: string, session: string | undefined): RequestInfo {
  // A structured call has no endpoint yet: an adapter picks the host after this
  // half has run, so the record keeps the provider route where a host would go
  // (docs/adr/0040).
  return { host: route, path: 'llm/stream', layer: 'stream', ...(session ? { session } : {}) }
}

function hostMessage(message: { role?: unknown }): boolean {
  return message.role === 'system' || message.role === 'developer'
}

/**
 * Masks every supported string without mutating the request. Unchanged
 * messages, blocks, arrays and tools keep their identities; a warning alone
 * does not force a copy. Masking errors, and a shape this half cannot read,
 * are recorded and fail the request.
 */
export function maskStructuredRequest(engine: StreamEngine, options: WireRequest, route: string, session: string | undefined, what: string): StreamOutcome {
  const started = performance.now()
  const info = infoOf(route, session)
  const model = typeof options.model === 'string' ? options.model : undefined
  let n = 0
  let warned = 0
  const hits: Hit[] = []

  const accumulate = (r: StructuredMaskResult | null): string | undefined => {
    if (r === null) return undefined
    n += r.n
    warned += r.warned
    hits.push(...r.hits)
    return r.text
  }
  const maskText = (raw: string, at: Place, env = false, tool = false): string | undefined =>
    accumulate(engine.maskStructuredText(raw, { at, env, tool, ...(session !== undefined ? { session } : {}) }))
  const maskArgs = (raw: string, at: Place): string | undefined =>
    accumulate(engine.maskStructuredJSON(raw, { at, ...(session !== undefined ? { session } : {}) }))

  let nextMessages: readonly WireMessage[] | undefined
  let nextSystem: string | readonly WireBlock[] | undefined
  let nextTools: readonly WireTool[] | undefined
  let nextToolHistory: unknown
  let nextStop: readonly unknown[] | undefined
  let stopMasked = false
  try {
    const walkBlocks = (blocks: readonly WireBlock[], path: string, env: boolean): readonly WireBlock[] => {
      let touched = false
      const out = blocks.map((block, i): WireBlock => {
        // A block this half cannot read may hold a value where it would leave it
        // as it is; the sibling branches throw for the same reason (docs/adr/0005).
        if (!isObject(block)) throw new UnhandledShape(`a block that is not an object (${path}.${i})`)
        const at = `${path}.${i}`
        if (block.type === 'tool-result') {
          const content = (block as { content?: unknown }).content
          // Some hosts serialize a tool result as one plain string: mask it as
          // the free text it is, the way a message-level string content is.
          if (typeof content === 'string') {
            if (content === '') return block as WireBlock
            const next = maskText(content, placeOf(options, `${at}.content`), env)
            if (next === undefined || next === content) return block as WireBlock
            touched = true
            return { ...block, content: next } as WireBlock
          }
          if (Array.isArray(content)) {
            const next = walkBlocks(content as readonly WireBlock[], `${at}.content`, env)
            if (next === content) return block as WireBlock
            touched = true
            return { ...block, content: next } as WireBlock
          }
          // A result this half cannot read may hold a value in a place it would
          // leave as it is, so the request is not sent (docs/adr/0005).
          throw new UnhandledShape('a tool result whose content is neither text nor a block array')
        }
        if (block.type !== 'text' && block.type !== 'reasoning' && block.type !== 'tool-call') return block as WireBlock
        const raw = block.type === 'tool-call' ? (block as { arguments?: unknown }).arguments : (block as { text?: unknown }).text
        if (raw === undefined) return block as WireBlock
        if (typeof raw !== 'string') throw new UnhandledShape(`a ${block.type} block whose payload is not text`)
        if (raw === '') return block as WireBlock
        const next = block.type === 'tool-call' ? maskArgs(raw, placeOf(options, `${at}.arguments`)) : maskText(raw, placeOf(options, `${at}.text`), env)
        if (next === undefined || next === raw) return block as WireBlock
        touched = true
        return (block.type === 'tool-call' ? { ...block, arguments: next } : { ...block, text: next }) as WireBlock
      })
      return touched ? out : blocks
    }

    /**
     * Masks the strings of a tool's parameter schema, as the dispatcher masks
     * that body while protectTools is off. Keys stay: maskKeys reads the wire
     * JSON, which this half never sees (docs/adr/0040).
     */
    const maskSchema = (node: unknown, path: string): { value: unknown; changed: boolean } => {
      if (typeof node === 'string') {
        if (node === '') return { value: node, changed: false }
        const next = maskText(node, placeOf(options, path), false, true)
        return next === undefined || next === node ? { value: node, changed: false } : { value: next, changed: true }
      }
      if (Array.isArray(node)) {
        let changed = false
        const out = node.map((item, i) => {
          const masked = maskSchema(item, `${path}.${i}`)
          if (masked.changed) changed = true
          return masked.value
        })
        return { value: changed ? out : node, changed }
      }
      if (isObject(node)) {
        let changed = false
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(node)) {
          const masked = maskSchema(value, `${path}.${key}`)
          if (masked.changed) changed = true
          out[key] = masked.value
        }
        return { value: changed ? out : node, changed }
      }
      return { value: node, changed: false }
    }

    /** One tool definition: its description, and the schema of its parameters while protectTools is off. */
    const maskTool = (tool: WireTool, path: string): WireTool => {
      if (!isObject(tool)) throw new UnhandledShape(`a tool that is not an object (${path})`)
      let next: Record<string, unknown> | undefined
      if (typeof tool.description === 'string' && tool.description !== '') {
        const masked = maskText(tool.description, placeOf(options, `${path}.description`), false, true)
        if (masked !== undefined && masked !== tool.description) next = { ...tool, description: masked }
      }
      if (isObject(tool.parameters)) {
        const masked = maskSchema(tool.parameters, `${path}.parameters`)
        if (masked.changed) next = { ...(next ?? tool), parameters: masked.value }
      }
      return (next ?? tool) as WireTool
    }

    const messages = options.messages
    if (messages !== undefined && !Array.isArray(messages)) throw new UnhandledShape('messages that are not an array')
    if (Array.isArray(messages)) {
      let touched = false
      const out = messages.map((message, i): WireMessage => {
        if (!isObject(message)) throw new UnhandledShape(`a message that is not an object (messages.${i})`)
        const content = message.content
        const env = hostMessage(message)
        if (typeof content === 'string') {
          if (content === '') return message as WireMessage
          const next = maskText(content, placeOf(options, `messages.${i}.content`), env)
          if (next === undefined || next === content) return message as WireMessage
          touched = true
          return { ...message, content: next } as WireMessage
        }
        if (Array.isArray(content)) {
          const next = walkBlocks(content, `messages.${i}.content`, env)
          if (next === content) return message as WireMessage
          touched = true
          return { ...message, content: next } as WireMessage
        }
        if (content === undefined) return message as WireMessage
        throw new UnhandledShape(`a message whose content is neither text nor a block array (messages.${i})`)
      })
      if (touched) nextMessages = out
    }

    // A block-array system prompt is a covered shape (docs/adr/0004): walk it like a message.
    const system = options.system
    if (system !== undefined) {
      if (typeof system === 'string') {
        if (system !== '') {
          const next = maskText(system, placeOf(options, 'system'), true)
          if (next !== undefined && next !== system) nextSystem = next
        }
      } else if (Array.isArray(system)) {
        const next = walkBlocks(system as readonly WireBlock[], 'system', true)
        if (next !== system) nextSystem = next
      } else {
        throw new UnhandledShape('a system prompt that is neither text nor a block array')
      }
    }

    if (options.tools !== undefined && !Array.isArray(options.tools)) throw new UnhandledShape('tools that are not an array')
    if (Array.isArray(options.tools)) {
      let touched = false
      const out = options.tools.map((tool, i): WireTool => {
        const next = maskTool(tool, `tools.${i}`)
        if (next !== tool) touched = true
        return next
      })
      if (touched) nextTools = out
    }

    // Some adapters rebuild the tools from `toolHistory`: leave it unmasked and
    // the masked `tools` above is not what the model reads. DSH hands it over
    // as one object, `{ tools, updates: [{ messageId, additions }] }`, so every
    // declaration under it is masked here the way `tools` is (docs/adr/0040).
    const history = options.toolHistory
    if (history !== undefined) {
      if (!isObject(history)) throw new UnhandledShape('a toolHistory that is not an object')
      const declared = history.tools
      const updates = history.updates
      if (!Array.isArray(declared)) throw new UnhandledShape('a toolHistory whose tools are not an array')
      if (!Array.isArray(updates)) throw new UnhandledShape('a toolHistory whose updates are not an array')
      let touched = false
      const outTools = declared.map((tool, i): WireTool => {
        const next = maskTool(tool as WireTool, `toolHistory.tools.${i}`)
        if (next !== tool) touched = true
        return next
      })
      const outUpdates = updates.map((update, i): unknown => {
        if (!isObject(update)) throw new UnhandledShape(`a toolHistory update that is not an object (updates.${i})`)
        const additions = update.additions
        if (!Array.isArray(additions)) throw new UnhandledShape(`a toolHistory update whose additions are not an array (updates.${i})`)
        let changed = false
        const outAdditions = additions.map((tool, k): WireTool => {
          const next = maskTool(tool as WireTool, `toolHistory.updates.${i}.additions.${k}`)
          if (next !== tool) changed = true
          return next
        })
        if (!changed) return update
        touched = true
        return { ...update, additions: outAdditions }
      })
      if (touched) nextToolHistory = { ...history, tools: outTools, updates: outUpdates }
    }

    // `stop` is a control field: the vendor halts when the model writes one of
    // these strings, and a placeholder is not that string. It is masked all the
    // same, as the dispatcher masks it, because the alternative sends a value
    // this gateway exists to keep out; the listener says once that the call no
    // longer stops on that sequence (docs/adr/0040).
    if (options.stop !== undefined && !Array.isArray(options.stop)) throw new UnhandledShape('stop that is not an array')
    if (Array.isArray(options.stop)) {
      let touched = false
      const out = options.stop.map((entry, i) => {
        if (typeof entry !== 'string' || entry === '') return entry
        const next = maskText(entry, placeOf(options, `stop.${i}`))
        if (next === undefined || next === entry) return entry
        touched = true
        return next
      })
      if (touched) {
        nextStop = out
        stopMasked = true
      }
    }
  } catch (err) {
    engine.recordStructuredRequest({ info, what, model, session, n, warned, hits, started, failed: true })
    throw err
  }

  const changed = nextMessages !== undefined || nextSystem !== undefined || nextTools !== undefined || nextToolHistory !== undefined || nextStop !== undefined
  const request: WireRequest = changed
    ? {
        ...options,
        ...(nextMessages !== undefined ? { messages: nextMessages } : {}),
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
        ...(nextTools !== undefined ? { tools: nextTools } : {}),
        ...(nextToolHistory !== undefined ? { toolHistory: nextToolHistory } : {}),
        ...(nextStop !== undefined ? { stop: nextStop } : {}),
      }
    : options
  const exchange = engine.recordStructuredRequest({ info, what, model, session, n, warned, hits, started })
  return { request, changed, restorer: exchange.restorer, tally: exchange.tally, restoring: exchange.restoring, stopMasked, finish: exchange.finish }
}

const MASKED_REQUESTS = new WeakSet<object>()

/** Marks a masked copy so its re-entry through the waterfall is not masked again. */
export function markMaskedRequest<T extends object>(request: T): T {
  MASKED_REQUESTS.add(request)
  return request
}

export function isMaskedRequest(request: unknown): boolean {
  return typeof request === 'object' && request !== null && MASKED_REQUESTS.has(request)
}

type ReplyExchange = Pick<StreamOutcome, 'restorer' | 'tally' | 'restoring' | 'finish'>

/**
 * Restores text and reasoning incrementally, then restores each assembled
 * block authoritatively. A live delta is counted in a tally of its own and
 * merged into the request's only where no block ever closes that index, so
 * one placeholder in a reply counts once (docs/adr/0040). Tool arguments are
 * judged and restored at block-end, before the tool executor reads them; a
 * call that only ever arrives as deltas is closed here, for the host would
 * otherwise assemble it from the placeholders. Held text is released before a
 * terminal chunk or normal EOF. Cancellation and errors discard it, finish
 * the request immediately, and never yield from cleanup; restoreLog off is a
 * strict pass-through.
 */
export function restoreWireStream(source: AsyncIterable<WireChunk>, exchange: ReplyExchange): AsyncIterable<WireChunk> {
  return (async function* () {
    // Whether the source ended on its own: a reply cut off by an error, a
    // cancellation or a shape this half refuses is recorded as partial
    // (docs/adr/0039).
    let complete = false
    if (!exchange.restoring) {
      try {
        for await (const chunk of source) yield chunk
        complete = true
      } finally {
        exchange.finish(!complete)
      }
      return
    }
    const { restorer, tally } = exchange
    const kinds = new Map<number, 'text-delta' | 'reasoning-delta'>()
    const held = new Map<number, string>()
    /** What each index's live text put back, kept apart until a block says whether it counts. */
    const live = new Map<number, Tally>()
    /** Tool calls whose deltas no block has closed yet. */
    const open = new Map<number, { id?: unknown; name?: unknown; args: string }>()
    const liveTally = (index: number): Tally => {
      let t = live.get(index)
      if (t === undefined) {
        t = newTally()
        live.set(index, t)
      }
      return t
    }
    const take = (index: number): { kind: 'text-delta' | 'reasoning-delta'; text: string } | undefined => {
      const kind = kinds.get(index)
      const text = held.get(index)
      kinds.delete(index)
      held.delete(index)
      if (kind === undefined || text === undefined) return undefined
      return { kind, text }
    }
    const drain = function* (): Generator<WireChunk> {
      for (const [index] of [...held]) {
        const tail = take(index)
        if (tail === undefined || tail.text === '') continue
        const text = restorer.restoreText(tail.text, false, liveTally(index), false)
        yield { type: tail.kind, index, text } as WireChunk
      }
    }
    /**
     * Closes the tool calls that only ever arrived as deltas. The host's
     * assembler takes a block over the deltas it accumulated, so this is what
     * the executor reads; a call it cannot name is not sent on at all.
     */
    const closeOpen = function* (): Generator<WireChunk> {
      for (const [index, call] of [...open].sort((a, b) => a[0] - b[0])) {
        open.delete(index)
        if (call.args === '') continue
        const name = typeof call.name === 'string' ? call.name : ''
        // Count nothing for a call that goes out as it came: the host assembles
        // it from the deltas it already has. What would be put back is decided
        // by the restorer itself, so a made-up key under `shape` counts too and
        // no placeholder's own text is read as a sign of one (docs/adr/0037).
        if (restorer.restoreText(call.args, true, newTally(), true) === call.args && !hasPlaceholder(call.args)) continue
        if (name === '') throw new UnhandledShape('a tool call that only arrived as deltas and cannot be named')
        const args = restorer.restoreTool(call.args, tally)
        yield { type: 'block-end', index, block: { type: 'tool-call', id: typeof call.id === 'string' ? call.id : '', name, arguments: args } } as WireChunk
      }
    }
    /** Keeps what the live text put back where no block ever counted it. */
    const settle = (): void => {
      for (const t of live.values()) mergeTally(tally, t)
      live.clear()
    }
    try {
      for await (const chunk of source) {
        switch (chunk.type) {
          case 'text-delta':
          case 'reasoning-delta': {
            const c = chunk as DeltaChunk
            if (!kinds.has(c.index)) {
              kinds.set(c.index, c.type)
              held.set(c.index, '')
            }
            const buf = (held.get(c.index) ?? '') + c.text
            const n = restorer.partialTail(buf)
            const ready = n > 0 ? buf.slice(0, buf.length - n) : buf
            held.set(c.index, buf.slice(buf.length - n))
            if (ready === '') continue
            const text = restorer.restoreText(ready, false, liveTally(c.index), false)
            yield text === ready && ready === c.text ? chunk : ({ ...chunk, text } as WireChunk)
            continue
          }
          case 'tool-call-delta': {
            const c = chunk as { index: number; id?: unknown; name?: unknown; argumentsDelta?: unknown }
            const call = open.get(c.index) ?? { id: c.id, name: c.name, args: '' }
            if (c.id !== undefined) call.id = c.id
            if (c.name !== undefined) call.name = c.name
            call.args += typeof c.argumentsDelta === 'string' ? c.argumentsDelta : ''
            open.set(c.index, call)
            // The assembled block is authoritative for tool execution.
            yield chunk
            continue
          }
          case 'block-end': {
            const c = chunk as BlockEndChunk
            const tail = take(c.index)
            if (tail !== undefined && tail.text !== '') {
              const text = restorer.restoreText(tail.text, false, liveTally(c.index), false)
              yield { type: tail.kind, index: c.index, text } as WireChunk
            }
            // The block is authoritative: the live counts of its index are dropped.
            live.delete(c.index)
            open.delete(c.index)
            const block = c.block
            if (isObject(block) && (block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') {
              const whole = restorer.restoreText(block.text, false, tally, false)
              yield whole === block.text ? chunk : ({ ...c, block: { ...block, text: whole } } as WireChunk)
              continue
            }
            if (isObject(block) && block.type === 'tool-call' && typeof block.arguments === 'string') {
              const args = restorer.restoreTool(block.arguments, tally)
              yield args === block.arguments ? chunk : ({ ...c, block: { ...block, arguments: args } } as WireChunk)
              continue
            }
            yield chunk
            continue
          }
          case 'usage':
          case 'finish':
            // DSH emits usage and finish after content: no held text may follow them.
            for (const pending of drain()) yield pending
            for (const closed of closeOpen()) yield closed
            yield chunk
            continue
          default:
            yield chunk
        }
      }
      for (const pending of drain()) yield pending
      for (const closed of closeOpen()) yield closed
      complete = true
    } finally {
      kinds.clear()
      held.clear()
      open.clear()
      settle()
      exchange.finish(!complete)
    }
  })()
}

export interface StreamGatewayOptions {
  engine: StreamEngine
  /** The current llm service; absent means the request must not bypass masking. */
  llm(): StreamLlm | undefined
  excluded(): readonly string[]
  sessionOff(session: string | undefined): boolean
  enabled(): boolean
  /** Whether this is the call that should say `provider` goes out unmasked; its own set when absent (docs/adr/0018). */
  announce?(provider: string): boolean
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void }
}

function whatOfCall(options: WireRequest): string {
  return typeof options.purpose === 'string' && options.purpose !== '' ? options.purpose : 'chat'
}

function providerOf(options: WireRequest): string {
  return typeof options.provider === 'string' ? options.provider : ''
}

function failed(err: unknown): AsyncIterable<WireChunk> {
  return (async function* () {
    if (err instanceof RequestBlocked) throw err
    // A shape this half cannot read names the field it could not walk and never
    // a value, so passing it on is safe and turns "masking failed" into
    // something a maintainer can act on (docs/adr/0005).
    if (err instanceof UnhandledShape) throw err
    throw new Error('masking failed, request not sent')
  })()
}

/** Middleware and adapter failures keep their own identity and diagnostic. */
function thrown(err: unknown): AsyncIterable<WireChunk> {
  return (async function* () {
    throw err
  })()
}

/** The structured listener; all bypasses are explicit and re-entry is marked. */
export function makeStreamListener(o: StreamGatewayOptions): WireListener {
  const announce = o.announce ?? excludedAnnouncer()
  let warnedStop = false
  return (options, next) => {
    if (isMaskedRequest(options)) return next()
    const session = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined
    const provider = providerOf(options)
    if (!o.enabled() || o.sessionOff(session)) return next()
    if (isExcluded(provider, o.excluded())) {
      if (announce(provider)) o.logger.warn(`dsh-privacy-gateway: requests of provider ${JSON.stringify(provider)} go out unmasked (excludeProviders); this is said once for that provider`)
      return next()
    }
    const llm = o.llm()
    if (llm === undefined) {
      o.logger.warn('dsh-privacy-gateway: llm service unavailable, request not sent')
      return failed(new Error('llm service unavailable'))
    }
    let outcome: StreamOutcome
    try {
      outcome = maskStructuredRequest(o.engine, options, provider, session, whatOfCall(options))
    } catch (err) {
      const name = err instanceof Error ? err.name : typeof err
      o.logger.warn(`dsh-privacy-gateway: masking failed (${name}), request not sent`)
      return failed(err)
    }
    if (outcome.stopMasked && !warnedStop) {
      warnedStop = true
      o.logger.warn('dsh-privacy-gateway: a stop sequence held a masked value and went to the vendor as its placeholder; generation no longer halts on that sequence. This is said once for this process')
    }
    let source: AsyncIterable<WireChunk>
    try {
      if (outcome.changed) {
        o.logger.info('dsh-privacy-gateway: masked a call on llm/stream')
        source = llm.stream(markMaskedRequest(outcome.request))
      } else {
        source = next()
      }
    } catch (err) {
      outcome.finish()
      return thrown(err)
    }
    return restoreWireStream(source, outcome)
  }
}
