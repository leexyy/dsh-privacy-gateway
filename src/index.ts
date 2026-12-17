import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { bestEffort, reportBestEffortTo } from './besteffort.ts'
import { langOf, runPrivacyCommand, type PrivacyFace } from './command.ts'
import { liveBool, liveMark, liveStrings, resolveConfig, viewsEnabled, type Intercept, type PrivacyGatewayConfig, type ResolvedConfig } from './config.ts'
import { EDIT_TOOL_NAMES, findSensitiveFields, installEditRestore, uncoveredPlaceholderAsk, uncoveredSensitiveAsk, type EditAgent } from './edit-restore.ts'
import { installGateway } from './install.ts'
import { PrivacyEngine } from './engine.ts'
import { OutboundTracker } from './outbound.ts'
import { stateDir } from './paths.ts'
import { bypassedProvider, currentSession, excludedAnnouncer, makeSkip, maskingOwner, routeStream } from './providers.ts'
import { QueryEngine } from './query.ts'
import { RecordStore } from './records.ts'
import type { OverviewSource } from './remote.ts'
import { createPrivacyGatewayService, isSessionId, loadRemoteProtocol } from './remote.ts'
import { SessionSwitches } from './sessions.ts'
import { StepBook } from './steps.ts'
import { isMaskedRequest, makeStreamListener, type StreamLlm, type WireChunk, type WireRequest } from './stream.ts'
import { ViewStore } from './views.ts'
import { loadKey } from './redact/key.ts'

/**
 * dsh-privacy-gateway cordis plugin entry.
 *
 * The masking dispatcher is installed once and stays installed
 * (docs/adr/0001): it is what sees the final body the adapter sent, and it is
 * the only path an egress body to a store can take (docs/adr/0042). What the
 * volatile `intercept` switches is which half does the model path's masking —
 * this dispatcher (the default) or the `llm/stream` listener, which masks the
 * structured call before the adapter serializes it (docs/adr/0040). It never
 * uninstalls the dispatcher; under `stream` the dispatcher's `skip()` lets
 * every model request by and only the egress path is left in it.
 *
 * Either way, secrets in outgoing model requests go as placeholders; the
 * placeholders in the replies come back as the values while the log restore
 * switch is on (docs/adr/0003) — off by default, so the session log holds no
 * plaintext. Disposal (plugin reload, unload, shutdown) restores whatever this
 * plugin installed.
 */

/** The subject of a `session/event`: the plugin reads the session's id and nothing else. */
export interface SessionLike {
  id?: unknown
}

/** One committed entry of a session's log, as far as the plugin reads it (docs/adr/0030). */
export interface SessionEventLike {
  type?: unknown
  data?: { turn?: unknown; step?: unknown }
}

/** What the host tells the `llm/stream` waterfall about a call. */
export interface StreamCall {
  provider?: unknown
  sessionId?: unknown
}

/** The listener `llm/stream` runs around a model call. */
export type StreamListener = (call: StreamCall, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>

/** The host events the plugin listens to. */
export interface PluginEvents {
  /** A waterfall around each model call. */
  (name: 'llm/stream', listener: StreamListener): unknown
  /** Each entry a session appends, `step/start` among them. */
  (name: 'session/event', listener: (session: SessionLike, event: SessionEventLike) => void): unknown
  /** A new Agent is live, before its first turn assembles tools. */
  (name: 'agent/created', listener: (payload: { agent: unknown }) => void): unknown
  /** An Agent is gone; its scoped tool registrations are no longer needed. */
  (name: 'agent/disposed', listener: (payload: { agent: unknown }) => void): unknown
  /** A tool call is about to run; non-edit tools cannot receive restored values. */
  (name: 'tools/pre-execute', listener: (exec: { name?: unknown; arguments?: unknown }, next: () => Promise<unknown>) => Promise<unknown>): unknown
}

// Minimal structural typing against the host ctx; keeps the plugin independent
// of the exact @deepseek-ai/cordis version DSH ships.
export interface PluginContext {
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void }
  /** cordis: run `execute` now and its returned disposer when the plugin's fiber is disposed. */
  effect(execute: () => () => void): unknown
  /** cordis: run `callback` with a child context once every named service is there (and dispose it when one goes). */
  inject?(deps: string[], callback: (child: PluginContext & { commands: CommandsService }) => void): unknown
  /** cordis: the named service, or undefined. */
  get?(name: string): unknown
  /** cordis: load a plugin (here the card's Remote service) under this one. */
  plugin?(plugin: unknown, config?: unknown): unknown
  /** cordis: listen to a host event. */
  on?: PluginEvents
  /** dsh: the profile this instance runs from; absent in a run with no profile (state then goes to ~/.dsh). */
  profileContext?: { dir?: string }
}

/** The slice of dsh-commands the plugin uses. */
export interface CommandsService {
  register(definition: {
    name: string
    description: string
    input?: { hint: string }
    recordInput?: boolean
    handler(invocation: { rawInput: string }): { kind: 'success'; text?: string } | { kind: 'error'; text: string }
  }): () => void
}

/** The user's locale preference, through dsh-settings; English when it cannot be read. */
function localeOf(ctx: PluginContext): unknown {
  return bestEffort('the locale preference', () => {
    const settings = ctx.get?.('settings') as { describe?(o: { redactSecrets: boolean }): Array<{ ns: string; value?: Record<string, unknown> }> } | undefined
    return settings?.describe?.({ redactSecrets: true }).find((e) => e.ns === 'locale')?.value?.preference
  }, undefined)
}

const COMMAND_TEXT = {
  zh: { description: '隐私网关：状态、开关与脱敏预览', hint: 'status | on | off | test <文本>' },
  en: { description: 'Privacy gateway: status, on/off and a masking preview', hint: 'status | on | off | test <text>' },
} as const

/**
 * The plugin's own version, from the `package.json` beside `lib/` (the package
 * ships both, docs/adr/0006). Undefined where it cannot be read: a build that
 * put the entry elsewhere still works, and the tab then shows no version.
 */
function readVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** Read once: a running process's version does not change. */
const currentVersion = readVersion()

/** The zone the card names its days in, as the host's own name for it. */
const zone = ((): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
})()

export const name = 'dsh-privacy-gateway'

/** The longest title or workspace name a record keeps, in characters (docs/adr/0020). */
const NAME_CHARS = 200

/** How often, and how far apart, the settings card retries a protocol load that failed at startup. */
const CARD_RETRIES = 20
const CARD_RETRY_MS = 250

/** The first `max` characters of `text`, by code point, so no surrogate pair is split. */
function clipChars(text: string, max: number): string {
  if (text.length <= max) return text
  const chars = [...text]
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

export { Config } from './config.ts'
/** The composition contract other dispatcher plugins rely on (docs/adr/0012). */
export type { ChainOptions, LayerInfo, LayerRole, MaskingDispatcher } from './dispatcher.ts'

export function apply(ctx: PluginContext, config: PrivacyGatewayConfig = {}): void {
  // a best-effort read that fails says so once, in the log the maintainer reads
  reportBestEffortTo(ctx.logger)
  let cfg = resolveConfig(config)
  // enabled is volatile (docs/adr/0021): off, the gateway stays installed and lets every request by
  if (!cfg.enabled) ctx.logger.info('dsh-privacy-gateway: disabled by config')
  // this instance's own directory: two instances on one machine keep their own key, records and
  // session switches instead of writing each other's (docs/adr/0027)
  const home = stateDir(ctx.profileContext)
  ctx.logger.info(`dsh-privacy-gateway: state in ${home}`)
  const keyPath = join(home, 'redact.key')
  const { key, persisted } = loadKey(keyPath)
  if (!persisted) {
    ctx.logger.warn(`dsh-privacy-gateway: could not keep the placeholder key at ${keyPath}; placeholders change on restart`)
  }
  const recordDir = join(home, 'masking')
  const records = new RecordStore({
    // record: false keeps the statistics in memory only
    ...(cfg.record ? { dir: recordDir } : {}),
    keepDays: cfg.keepDays,
    keepBytes: cfg.keepMegabytes * 1024 * 1024,
    keepRecords: cfg.keepRecords,
    logger: ctx.logger,
  })
  // the vendor view keeps the bodies as they went, in memory only, while vendorView is on
  const views = new ViewStore()
  // the turn and step each session is at, read from the host's own log (docs/adr/0030)
  const stepBook = new StepBook()
  // the history queries behind the card (docs/adr/0039): the day files, a slice at a time
  const queries = new QueryEngine({
    store: records,
    detectionOn: () => current().restoreLog,
    // the same audit boundary as the record's own fields: a page shows a row
    // under the rules in force now, not the ones it was written under
    project: (text) => engine.auditText(text),
  })
  // sessions the user turned masking off for, from the session's Privacy tab (docs/adr/0023)
  const sessions = new SessionSwitches({ file: join(home, 'sessions.json'), logger: ctx.logger })
  const optional = (name: string): unknown => {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }
  /** The session's current working directory, for the restoreEdits path boundary. */
  const sessionWorkspace = (agent: unknown): string | undefined => {
    try {
      const session = (agent as { session?: unknown } | undefined)?.session
      if (session === undefined) return undefined
      const working = optional('workingDirectory') as { get?(session: unknown): string | undefined } | undefined
      const currentDirectory = working?.get?.(session)
      if (typeof currentDirectory === 'string' && currentDirectory !== '') return currentDirectory
      const header = (session as { header?: { cwd?: unknown } }).header
      return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined
    } catch {
      return undefined
    }
  }
  // A title is written by another model call, whose reply has had the values put back: a name goes
  // into the record with every value the masker knows or finds as its placeholder, as a request
  // would have it, and a name that cannot be masked is not kept (docs/adr/0020).
  const masked = (text: string): string | undefined => bestEffort('a session label', () => {
    const out = clipChars(engine.preview(text).text, NAME_CHARS)
    return out === '' ? undefined : out
  }, undefined)
  // a record says which workspace and session the call came from, by name (docs/adr/0020): read from the
  // live session and the workspace registry, both optional so the gateway runs without them
  const names = (session: string): { title?: string; workspace?: string } => {
    const live = optional('sessions') as { get?(id: string): unknown } | undefined
    const titles = optional('sessionTitle') as { get?(s: unknown): { title?: unknown } | undefined } | undefined
    const workspaces = optional('workspaceRegistry') as { list?(): readonly { title?: unknown; sessionIds?: readonly unknown[] }[] } | undefined
    const out: { title?: string; workspace?: string } = {}
    try {
      const session_ = live?.get?.(session)
      const title = session_ === undefined ? undefined : titles?.get?.(session_)?.title
      const shown = typeof title === 'string' && title !== '' ? masked(title) : undefined
      if (shown !== undefined) out.title = shown
    } catch {
      // a title that cannot be read is no title
    }
    try {
      for (const w of workspaces?.list?.() ?? []) {
        if (!w.sessionIds?.some((id) => String(id) === session)) continue
        const shown = typeof w.title === 'string' && w.title !== '' ? masked(w.title) : undefined
        if (shown !== undefined) out.workspace = shown
        break
      }
    } catch {
      // a workspace that cannot be read is no workspace
    }
    return out
  }
  const excludedProviders = (): string[] => liveStrings(config.excludeProviders)
  const engine = new PrivacyEngine(key, cfg, { records, logger: ctx.logger, views, names, steps: (session) => stepBook.at(session) })
  // what this process sends, per destination: kept in memory, counted for the
  // card, never blocking a request (docs/adr/0043)
  const outbound = new OutboundTracker()
  // the config as it is now: a change the configuration page made is applied here, before the
  // request that first sees it (docs/adr/0021); reading it is cheap, rebuilding happens on a change only
  let mark = liveMark(cfg)
  const current = (): ResolvedConfig => {
    const next = resolveConfig(config)
    const m = liveMark(next)
    if (m !== mark) {
      mark = m
      if (next.enabled !== cfg.enabled) ctx.logger.info(`dsh-privacy-gateway: ${next.enabled ? 'enabled' : 'disabled'} by config`)
      cfg = next
      engine.reconfigure(next)
      records.configure({ ...(next.record ? { dir: recordDir } : {}), keepDays: next.keepDays })
    }
    return cfg
  }
  let llm: StreamLlm | undefined
  let gateway: ReturnType<typeof installGateway> | undefined
  /** The layer last announced in the log, so a mode edit says it once. */
  let announced: Intercept | undefined
  /** Whether the stream half's one-time warning has been said. */
  let streamWarned = false
  /**
   * The one answer to "which half masks a model request now, if any": `skip`,
   * the outbound list, the egress master switch and what the card shows are all
   * read from it, so they cannot disagree (docs/adr/0040, 0043).
   */
  const owner = maskingOwner({
    now: () => {
      // one configuration read pairs the two, as one request must be judged by one
      const c = current()
      return { enabled: engine.active && c.enabled, intercept: c.intercept }
    },
  })
  /**
   * Installs the dispatcher once and keeps it installed. Under `llm/stream`
   * `skip()` lets every model request by, so only the egress path is left in
   * it: a memory service must be masked in either layer (docs/adr/0042).
   */
  const ensureGateway = (): ReturnType<typeof installGateway> => {
    if (gateway) return gateway
    const skip = makeSkip({ owner, sessionOff: (session) => sessions.isOff(session) })
    /**
     * Whether the model path's masking is llm/stream's job right now: the
     * stream half owns it, and neither the provider nor the session is one that
     * turns it off. The outbound list reads this so a request the dispatcher
     * lets by is not counted as one that left unmasked (docs/adr/0040, 0043).
     */
    const delegated = (): boolean => owner() === 'stream' && bypassedProvider() === undefined && !sessions.isOff(currentSession())
    gateway = installGateway(engine, {
      excludeHosts: cfg.excludeHosts,
      skip,
      outbound,
      delegated,
      announceExcluded,
      // one read of the configuration per request: the fields are live, and
      // reading them one at a time would let a body be judged by two settings
      egress: {
        snapshot: () => {
          const c = current()
          // the egress path has no layer: it is on whenever masking is
          return { active: owner() !== 'off', hosts: c.egressHosts, maxBytes: c.egressMaxBytes, nonJson: c.egressNonJson }
        },
      },
      logger: ctx.logger,
    })
    return gateway
  }
  const ensureMode = (mode: Intercept): void => {
    ensureGateway()
    if (announced === mode) return
    const from = announced
    announced = mode
    // Every log line and record names the half that handled it (docs/adr/0040),
    // so a switch is visible in the record file itself, not only where it was
    // made: a request from before the switch is never read as the other half's.
    const moved = from === undefined ? '' : `intercept changed from ${from} to ${mode}; `
    if (mode === 'stream') {
      // A kept final body belongs to the half that kept it, and nothing will
      // read it again here: dropped at the switch rather than served as if it
      // still matched what goes out (docs/adr/0040).
      views.clear()
      // The half cannot see the final body and has to call llm.stream again (docs/adr/0040): say so once, in the log the maintainer reads.
      if (!streamWarned) {
        streamWarned = true
        ctx.logger.warn('dsh-privacy-gateway: intercept=stream: supported structured text in DSH llm/stream calls is masked before adapter serialization, independently of later transport or body format; content added after interception is outside this layer, and a masked request walks the waterfall again (the provider still gets one request); the final-body features maskKeys and vendorView do not apply, but text masking remains active; set intercept back to dispatcher to mask the final JSON body')
      }
      ctx.logger.info(`dsh-privacy-gateway: ${moved}masking on llm/stream; the dispatcher stays installed for egress hosts only; records from here on carry layer=stream`)
      return
    }
    ctx.logger.info(`dsh-privacy-gateway: ${moved}masking on the global dispatcher; records from here on carry layer=dispatcher`)
  }
  const face: PrivacyFace = {
    get active() {
      return owner() !== 'off'
    },
    set active(on: boolean) {
      engine.active = on
      ctx.logger.info(`dsh-privacy-gateway: masking turned ${on ? 'on' : 'off'} by /privacy`)
    },
    get configured() {
      return current().enabled
    },
    get secrets() {
      return current().secrets
    },
    get personal() {
      return current().personal
    },
    get restoreLog() {
      return current().restoreLog
    },
    get intercept() {
      return current().intercept
    },
    get values() {
      return engine.values
    },
    stats: () => records.stats(),
    preview: (text) => {
      current()
      return engine.preview(text)
    },
  }
  // the command is there when dsh-commands is; the gateway runs either way
  ctx.inject?.(['commands'], (child) => {
    child.effect(() => {
      const text = COMMAND_TEXT[langOf(localeOf(ctx))]
      return child.commands.register({
        name: 'privacy',
        description: text.description,
        input: { hint: text.hint },
        // `test <text>` may hold the very secrets the gateway keeps from the log
        recordInput: false,
        handler: (invocation) => runPrivacyCommand(face, invocation.rawInput, langOf(localeOf(ctx))),
      })
    })
  })
  // Deferred injection follows llm service replacement without remounting the plugin.
  if (ctx.inject) {
    ctx.inject(['llm'], (child) => {
      const candidate = (child as unknown as { llm?: unknown }).llm
      if (typeof (candidate as StreamLlm | undefined)?.stream !== 'function') return
      const service = candidate as StreamLlm
      child.effect(() => {
        llm = service
        return () => {
          if (llm === service) llm = undefined
        }
      })
    })
  } else {
    const candidate = optional('llm') as StreamLlm | undefined
    if (typeof candidate?.stream === 'function') llm = candidate
  }
  // Local file-editing tools get the original value in their arguments only.
  // A per-Agent shadow keeps the reply, the tool-call log and the session log
  // as the placeholders the model wrote (docs/adr/0046).
  if (ctx.inject) {
    ctx.inject(['tools', 'agents'], (child) => {
      const scoped = child as unknown as {
        tools?: Parameters<typeof installEditRestore>[0]
        agents?: { list?(): readonly EditAgent[] }
      }
      child.effect(() => {
        if (scoped.tools === undefined) return () => {}
        const editRestore = installEditRestore(scoped.tools, (text, session) => engine.restoreEditArg(text, session), {
          enabled: () => engine.restoreEditsEnabled,
          workspace: (agent) => sessionWorkspace(agent),
        })
        for (const agent of scoped.agents?.list?.() ?? []) editRestore.wrap(agent)
        const offCreated = child.on?.('agent/created', (payload) => {
          if (payload.agent !== null && typeof payload.agent === 'object') editRestore.wrap(payload.agent as EditAgent)
        })
        const offDisposed = child.on?.('agent/disposed', (payload) => {
          if (payload.agent !== null && typeof payload.agent === 'object') editRestore.forget(payload.agent as EditAgent)
        })
        return () => {
          if (typeof offCreated === 'function') (offCreated as () => void)()
          if (typeof offDisposed === 'function') (offDisposed as () => void)()
          editRestore.dispose()
        }
      })
    })
  }
  // A tool outside the three local editors cannot receive a restored value.
  // If its arguments still carry placeholders, let the user decide before it
  // can write them into a script, document or remote service.
  ctx.on?.('tools/pre-execute', async (exec, next) => {
    const c = current()
    if (!c.restoreEdits) return next()
    const name = typeof exec.name === 'string' ? exec.name : ''
    if (name === '' || EDIT_TOOL_NAMES.includes(name)) return next()
    const ask = uncoveredPlaceholderAsk(name, exec.arguments)
    if (ask !== undefined) return { kind: 'ask', ...ask }
    const sensitive = findSensitiveFields(exec.arguments, (text) => engine.preview(text))
    const sensitiveAsk = uncoveredSensitiveAsk(name, sensitive)
    return sensitiveAsk === undefined ? next() : { kind: 'ask', ...sensitiveAsk }
  })
  // the settings card's Remote service; the gateway does not depend on it
  if (ctx.plugin) {
    const sessionLabel = (session: string, recent = records.recent(1, session)): string | undefined => {
      // Reapply live rules to a prior safe label, never rebuild it from a previously hidden canonical identifier.
      const text = recent.length > 0 ? recent[0]?.session : session
      return text === undefined ? undefined : engine.auditText(text)
    }
    const source: OverviewSource = {
      overview: (limit, session) => {
        // first: a change the configuration page made is applied before anything is read
        const c = current()
        const recent = records.recent(limit, session)
        // Warned or blocked values may never enter the table; their request's audit snapshot is authoritative.
        const shownSession = session ? sessionLabel(session, recent) : undefined
        return {
          active: owner() !== 'off',
          intercept: c.intercept,
          secrets: c.secrets,
          personal: c.personal,
          record: c.record,
          values: engine.values,
          ...(shownSession !== undefined ? { session: shownSession } : {}),
          stats: records.stats(session),
          // a row written before a rule learned a value is projected again here (docs/adr/0008)
          recent: recent.map((row) => engine.detail(row)),
          vendorView: viewsEnabled(c),
          restoreLog: c.restoreLog,
          views: viewsEnabled(c) ? views.keys() : [],
          // read now: the detail page's switch changes it without remounting the plugin
          showPanel: liveBool(config.showPanel, c.showPanel),
          excludeProviders: excludedProviders(),
          ...(session ? { sessionMasking: !sessions.isOff(session) } : {}),
          // what the running process is, for the tab to show: a page built against
          // another version says so instead of looking like this one
          ...(currentVersion !== undefined ? { version: currentVersion } : {}),
          // what this host can answer: a page built against an older one says
          // the history query is missing instead of calling its list complete
          capabilities: { historyQuery: true, recordDetail: true, evidence: true },
          timeZone: zone,
          // what left this process, whether or not masking touched it (docs/adr/0043);
          // a session's tab reads that session's own share of it, never the process's
          outbound: outbound.snapshot(session),
        }
      },
      records: (mode) => queries.run(mode),
      record: async (ref) => {
        const found = await queries.detail(ref)
        if ('code' in found) return null
        const record = engine.detail(found.row)
        // A session the record kept is only a name to open when it is one the
        // host would make; one that was projected is not (docs/adr/0039).
        const session = record.session
        const navigation = session === undefined ? 'no-session' : isSessionId(session) ? undefined : 'sensitive-id'
        return { record, ...(navigation !== undefined ? { navigation } : {}) }
      },
      setSessionMasking: (session, on) => {
        current()
        if (sessions.set(session, on)) {
          // The canonical identifier is for lookup only; quoting prevents log forgery, not disclosure.
          const shown = sessionLabel(session)
          const where = shown === undefined ? ' for a session' : ` for session ${JSON.stringify(shown)}`
          ctx.logger.info(`dsh-privacy-gateway: masking turned ${on ? 'on' : 'off'}${where} from its Privacy tab`)
        }
        return !sessions.isOff(session)
      },
      providers: () => {
        const llm = optional('llm') as { listProviders?(): readonly { id?: unknown; name?: unknown }[] } | undefined
        try {
          return (llm?.listProviders?.() ?? []).flatMap((p) => {
            const id = typeof p?.id === 'string' ? p.id : ''
            if (id === '') return []
            return [{ id, name: typeof p.name === 'string' && p.name !== '' ? p.name : id }]
          })
        } catch {
          return []
        }
      },
      reset: async () => {
        // the record directory whether record is on or not: the history there is what is cleared
        const r = await records.reset(recordDir)
        views.clear()
        ctx.logger.info(`dsh-privacy-gateway: history reset from the settings card, ${r.files} day files deleted`)
        return r
      },
      vendorView: (key) => {
        // read now: vendorView turned off on the configuration page serves no body from then on,
        // and drops the ones kept, without waiting for the next request to apply the change
        const c = current()
        if (!viewsEnabled(c)) {
          views.clear()
          return null
        }
        const body = views.get(key)
        return body === undefined ? null : { key, body }
      },
    }
    // The protocol is an optional peer the host provides: without it there is no
    // Remote service to mount, and the gateway, /privacy and the records are
    // unaffected (docs/adr/0011). A load can fail for a moment while another
    // plugin's install rewrites the profile's node_modules, so a failure is
    // retried here for a few seconds rather than costing the card until dsh
    // restarts (the gateway keeps running, so nothing else would show it).
    // cordis's `plugin` is optional on the structural context; the block above only runs when it is there
    const mount = ctx.plugin
    let gaveUp = false
    let retries = CARD_RETRIES
    const mountCard = (): void => {
      const protocol = loadRemoteProtocol()
      if (protocol === undefined) {
        if (retries > 0) {
          retries--
          setTimeout(mountCard, CARD_RETRY_MS)
          return
        }
        if (gaveUp) return
        gaveUp = true
        ctx.logger.warn('dsh-privacy-gateway: the settings card is off: @deepseek-ai/dsh-typert-protocol, an optional peer this host provides, does not resolve from this profile. The gateway, /privacy and the records still work.')
        return
      }
      // Mounted right here, while the fiber is still the one running apply().
      // Deferring it behind a dynamic import used to lose the endpoint on a
      // remount: that fiber's teardown could remove the service key after the
      // late registration had added it, leaving the page calling an endpoint
      // nothing answered (docs/adr/0039). A retry only ever mounts once.
      try {
        mount(createPrivacyGatewayService(protocol), source)
      } catch (err) {
        ctx.logger.warn('dsh-privacy-gateway: the settings card has no data', err)
        return
      }
      // The mount runs on a child fiber, so a failure inside it is that fiber's,
      // not a throw here: the gateway keeps running while every card call answers
      // 404. Say it once, and name the usual cause: a plugin-local cordis or
      // typert-protocol that does not match the host's (docs/adr/0039).
      if (typeof ctx.get !== 'function') return
      queueMicrotask(() => {
        let mounted: unknown
        try {
          mounted = ctx.get?.('privacyGateway')
        } catch {
          mounted = undefined
        }
        if (mounted !== undefined) return
        ctx.logger.warn('dsh-privacy-gateway: the settings card service did not mount; its counts and settings will read as unavailable. Check that @deepseek-ai/cordis and @deepseek-ai/dsh-typert-protocol resolve to the versions the host runs (a link: install uses this package\'s own node_modules)')
      })
    }
    mountCard()
  }
  // Where each session is in its turns: the host appends `step/start` to the session's log before it makes the
  // call, and this feed hands each entry over, so a record can name the turn and step it went in (docs/adr/0030).
  // An unscoped listener is admitted for every scope, so a subagent's sessions are read too.
  ctx.on?.('session/event', (session, event) => stepBook.observe(session, event))
  // One announcer for both halves: a provider the listener reports as going out
  // unmasked must not be reported again by the dispatcher the same request
  // passes through (docs/adr/0018).
  const announceExcluded = excludedAnnouncer()
  const structured = makeStreamListener({
    engine,
    llm: () => llm,
    excluded: excludedProviders,
    sessionOff: (session) => sessions.isOff(session),
    enabled: () => owner() !== 'off',
    announce: announceExcluded,
    logger: ctx.logger,
  })
  // One stable multiplexer reads volatile intercept for every call. A marked
  // re-entry always belongs to the structured half, even across a mode edit.
  ctx.on?.('llm/stream', (call, next) => {
    if (isMaskedRequest(call)) return next()
    const c = current()
    ensureMode(c.intercept)
    if (c.intercept === 'dispatcher') return routeStream(call?.provider, excludedProviders(), next, call?.sessionId)
    // The structured half runs inside the same call context the dispatcher
    // half would give it: an adapter's request happens while the call is
    // being read, and without the context it is neither a model call (the
    // upgrade rule, docs/adr/0032) nor one this session can be named in
    // (docs/adr/0020, 0043). The half's own bypasses still decide masking.
    return routeStream(call?.provider, excludedProviders(), () => structured(call as WireRequest, next as () => AsyncIterable<WireChunk>), call?.sessionId)
  })
  ctx.effect(() => {
    ensureMode(current().intercept)
    return () => {
      gateway?.dispose()
      gateway = undefined
      announced = undefined
      // A remount admits no new queries and waits for in-flight filesystem
      // operations to release their files, as well as the final record writes.
      return Promise.all([queries.dispose(), records.close()]).then(() => {})
    }
  })
}
