import { viewsEnabled, type ResolvedConfig } from './config.ts'
import { valuesOf, whatOf, RecordStore, type DetectionActivity, type LoadedRecord, type MaskRecord } from './records.ts'
import { ValueTable } from './redact/known.ts'
import { Masker, PrivateArrayTypeError, type Hit, type MaskResult, type Place } from './redact/mask.ts'
import { maskEgressJSON } from './redact/egress.ts'
import { AuditProjection, oneShotProjection, warnedView } from './redact/audit.ts'
import { newTally, Restorer, type StreamRestorer, type Tally, type ToolGuard } from './redact/restore.ts'
import { knownKind } from './redact/kinds.ts'
import { FirstSending } from './first.ts'
import type { ViewStore } from './views.ts'
import { envBlockRanges } from './protect.ts'

/**
 * Where a request was masked: the final JSON body on the global dispatcher, or
 * the structured call before adapter serialization (docs/adr/0040). Kept on
 * every record so a log written under one layer is never read as the other's
 * after a switch.
 */
export type Layer = 'dispatcher' | 'stream'

/** Where a request goes, as the record keeps it. */
export interface RequestInfo {
  /** host or host:port. */
  host: string
  /** Path and query. */
  path: string
  session?: string
  /** The half that masked this request (docs/adr/0040). */
  layer?: Layer
}

/** One masked request on its way: its body, and how to put its reply back. */
export interface Exchange {
  /** The body as it goes. */
  readonly text: string
  /** Whether the reply can hold a placeholder to put back: the log restore switch is on and the table holds values (docs/adr/0003). */
  restoring(): boolean
  /** Restores a whole JSON (or text) reply body. */
  restoreBody(text: string): string
  /** A restorer for one `text/event-stream` reply. */
  streamRestorer(): StreamRestorer
  /** The reply ended, or failed: the request's record is kept. Once only. `partial` says the reply was cut off. */
  finish(partial?: boolean): void
}

/** What the dispatcher needs from the redaction engine. */
export interface RedactionEngine {
  /** The request as it goes, or null when it goes as it is (not a model request, or masking is off). Throws when masking fails. */
  maskRequest(body: string, info: RequestInfo): Exchange | null
  /**
   * An egress body as it goes, or null when it is not one JSON value (the
   * dispatcher applies its non-JSON policy). Always one-way: no reply is ever
   * restored from what this request wrote (docs/adr/0042). Throws when masking
   * fails, and the request is then not sent.
   */
  maskEgress?(body: string, info: RequestInfo): EgressResult | null
  /**
   * Records that a request bound for a store was kept here, without having been
   * masked: the record names the host and nothing of the body (docs/adr/0042).
   */
  noteEgressRejected?(host: string): void
}

/** A masked egress body: the text as it goes, how many places changed, and what changed them. */
export type EgressResult = Pick<MaskResult, 'text' | 'n' | 'hits' | 'trueforms'>

/** Where one structured string sits, and which protected region semantics apply to it. */
export interface StructuredMaskMeta {
  at?: Place
  /** Host-written system text, where configured <env> blocks stay byte for byte. */
  env?: boolean
  /** A tool definition, skipped while protectTools is on. */
  tool?: boolean
  /** Session whose request carries the text, for the restoreEdits session check. */
  session?: string
}

export interface StructuredMaskResult {
  text: string
  hits: Hit[]
  warned: number
  n: number
}

/** The reply side and deferred record of one structured request. */
export interface StructuredExchange {
  readonly restorer: Restorer
  readonly tally: Tally
  /** The restoreLog setting this request went out with. */
  readonly restoring: boolean
  /** Writes restored, unknown-placeholder, tool and exfiltration counts once. `partial` says the reply was cut off. */
  finish(partial?: boolean): void
}

export interface StructuredRecordFields {
  info: RequestInfo
  what: string
  model?: string
  session?: string
  n: number
  warned: number
  hits: readonly Hit[]
  started: number
  failed?: boolean
}

/**
 * A block action stopped the request (design §6): it is not sent. The message
 * names each value by its kind, its head and its length, never the value.
 */
export class RequestBlocked extends Error {
  readonly hits: readonly Hit[]
  constructor(hits: readonly Hit[]) {
    const seen = new Set<string>()
    const what: string[] = []
    for (const h of hits) {
      if (seen.has(h.placeholder)) continue
      seen.add(h.placeholder)
      what.push(`${h.kind} (${h.head}…, ${h.len} characters)`)
    }
    super(`request blocked: it has ${what.join(', ')}; remove the value or change the kind's action`)
    this.name = 'RequestBlocked'
    this.hits = hits
  }
}

export interface EngineLogger {
  warn(...args: unknown[]): void
}

export interface EngineOptions {
  /** Where the records go; a memory-only one by default. */
  records?: RecordStore
  logger?: EngineLogger
  /** Where the bodies as they went are kept for the vendor view (config vendorView); none keeps none. */
  views?: ViewStore
  /** The names a record keeps beside the session id: its title and its workspace (docs/adr/0020). */
  names?: (session: string) => { title?: string; workspace?: string }
  /** The turn and step that session was at when the request went (docs/adr/0030). */
  steps?: (session: string) => { turn: number; step: number } | undefined
}

function isLoopback(host: string): boolean {
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return name === 'localhost' || name === '::1' || name.startsWith('127.')
}

/** The model a request names in its path (Gemini: …/models/<name>:generateContent). */
function modelInPath(path: string): string | undefined {
  const m = /\/models\/([^/:?]+)/.exec(path)
  return m ? decodeURIComponent(m[1] as string) : undefined
}

export class PrivacyEngine implements RedactionEngine {
  readonly #key: Uint8Array
  readonly #table: ValueTable
  /** Audit-only recent hits include warn/block values without granting masking or restoration authority. */
  readonly #auditForms = new Map<string, string>()
  #masker: Masker
  /** Audit has no wire exemptions: allow, actions, protected regions and disabled categories cannot expose known values. */
  #auditMasker: Masker
  /** The one-way masker of egress requests: its own markers, nothing remembered (docs/adr/0042). */
  #egressMasker: Masker
  /**
   * The projection an egress record goes through. It also masks what
   * `egressPersonal` took out, so a place or hint a record keeps cannot show a
   * value the request itself replaced (docs/adr/0008, 0042).
   */
  #egressAuditMasker: Masker
  #restorer: Restorer
  /** Keep the bodies for the vendor view (config vendorView, dispatcher mode only); `reconfigure` changes it. */
  #keepViews: boolean
  /** Put a reply's placeholders back before the session log gets it (config restoreLog, docs/adr/0003); `reconfigure` changes it. */
  #restoreLog: boolean
  /** Put values back only in the arguments of local file-editing tools (config restoreEdits, docs/adr/0046). */
  #restoreEdits: boolean
  #protectEnvBlock: boolean
  #protectTools: boolean
  /** The reply guard this run sends under, as the record's settings say (docs/adr/0039). */
  #guard: ToolGuard
  readonly records: RecordStore
  readonly #logger: EngineLogger | undefined
  readonly views: ViewStore | undefined
  readonly #names: ((session: string) => { title?: string; workspace?: string }) | undefined
  readonly #steps: ((session: string) => { turn: number; step: number } | undefined) | undefined
  /** Where each value was first sent, for the record's line about it (docs/adr/0030). */
  readonly #first = new FirstSending()
  /**
   * The value set and the rules as one number, bumped whenever either changes
   * (a value remembered, a form recorded, a reconfigure). The audit projection
   * is rebuilt from it rather than per field: at `maxValues` one build is a few
   * milliseconds, which no record field can pay (docs/adr/0008).
   */
  #revision = 0
  readonly #audit: AuditProjection
  readonly #egressAudit: AuditProjection
  /**
   * Each row as it was last projected, with the revision it was projected
   * under. The card asks for up to 200 rows every 15 seconds; rebuilding them
   * when no rule learned anything would cost more than the requests they
   * describe. The stored row itself is never replaced, so a later rule still
   * sees what it hid.
   */
  readonly #projected = new WeakMap<object, { version: number; view: MaskRecord }>()
  /** `/privacy off` turns masking off until `/privacy on` or a restart; the config stays as it is. */
  active = true

  constructor(key: Uint8Array, config: ResolvedConfig, options: EngineOptions = {}) {
    this.#key = key
    this.#table = new ValueTable(config.maxValues)
    this.#masker = this.#maskerFor(config)
    this.#auditMasker = this.#maskerFor(config, true)
    this.#egressMasker = this.#egressMaskerFor(config)
    this.#egressAuditMasker = this.#egressAuditMaskerFor(config)
    this.#restorer = new Restorer(this.#table, config.toolGuard)
    this.#keepViews = viewsEnabled(config)
    this.#restoreLog = config.restoreLog
    this.#restoreEdits = config.restoreEdits
    this.#protectEnvBlock = config.protectEnvBlock
    this.#protectTools = config.protectTools
    this.#guard = config.toolGuard
    this.#logger = options.logger
    this.#names = options.names
    this.#steps = options.steps
    this.views = options.views
    this.records = options.records ?? new RecordStore({ keepDays: config.keepDays, keepBytes: config.keepMegabytes * 1024 * 1024, keepRecords: config.keepRecords })
    this.#audit = new AuditProjection(() => this.#revision, () => this.#auditMasker, () => this.#forms())
    this.#egressAudit = new AuditProjection(() => this.#revision, () => this.#egressAuditMasker, () => this.#forms())
  }

  /** Every form a record may meet: the audit-only ones and the table's, the pair every projection reads. */
  #forms(): Array<readonly [string, string]> {
    return [...this.#auditForms, ...this.#table.trueforms()]
  }

  /** The value set or the rules moved: a projection built before this is stale. */
  #touch(): void {
    this.#revision++
  }

  #maskerFor(config: ResolvedConfig, audit = false): Masker {
    return new Masker(this.#key, this.#table, {
      secrets: audit || config.secrets,
      personal: audit || config.personal,
      protectEnvBlock: !audit && config.protectEnvBlock,
      protectTools: !audit && config.protectTools,
      words: config.words,
      allow: audit ? [] : config.allow,
      cookies: { names: config.cookieNames, keep: audit ? [] : config.cookieKeep },
      actions: audit ? {} : notMasked(config.actions),
      shape: !audit && config.shape,
      maskKeys: config.maskKeys,
      context: !audit && config.recordContext,
    })
  }

  /**
   * The masker an egress body goes through: the same finders and the same HMAC
   * key as the model path, so a value recognised there is recognised here, but
   * its markers are EGRESS_REDACTED, nothing is remembered and no made-up key
   * is written. `allow`, warn/block actions, `shape`, `<env>` protection and
   * tool-definition preservation belong to model compatibility and do not apply
   * to a store (docs/adr/0042).
   */
  #egressMaskerFor(config: ResolvedConfig): Masker {
    return new Masker(this.#key, this.#table, {
      secrets: config.secrets,
      personal: config.egressPersonal,
      protectEnvBlock: false,
      protectTools: false,
      words: config.words,
      allow: [],
      cookies: { names: config.cookieNames, keep: [] },
      actions: {},
      shape: false,
      maskKeys: true,
      context: config.recordContext,
      egress: true,
    })
  }

  #egressAuditMaskerFor(config: ResolvedConfig): Masker {
    return this.#maskerFor({ ...config, personal: config.personal || config.egressPersonal }, true)
  }

  /**
   * The rules from `config` from the next request on (docs/adr/0021): the
   * finders and the reply guard are rebuilt, the value table stays, so a reply
   * to a request already sent is still restored. The log restore switch
   * (docs/adr/0003) is read when a request goes and held for its reply, so a
   * call in flight runs under the settings it went out with. The masker starts
   * with an empty memo of what was sent, which was keyed to the old rules.
   */
  reconfigure(config: ResolvedConfig): void {
    this.#masker = this.#maskerFor(config)
    this.#auditMasker = this.#maskerFor(config, true)
    this.#egressMasker = this.#egressMaskerFor(config)
    this.#egressAuditMasker = this.#egressAuditMaskerFor(config)
    this.#restorer = new Restorer(this.#table, config.toolGuard)
    this.#keepViews = viewsEnabled(config)
    this.#restoreLog = config.restoreLog
    this.#restoreEdits = config.restoreEdits
    this.#protectEnvBlock = config.protectEnvBlock
    this.#protectTools = config.protectTools
    this.#guard = config.toolGuard
    this.#touch()
    // off drops the bodies kept: they are not to stay in memory once it is turned off
    if (!this.#keepViews) this.views?.clear()
  }

  /** How many values the table holds. */
  get values(): number {
    return this.#table.size
  }

  /** What `text` would go as, with nothing remembered (`/privacy test`). */
  preview(text: string): MaskResult {
    return this.#masker.preview(text)
  }

  /** Whether local file-edit argument restoration is currently on. */
  get restoreEditsEnabled(): boolean {
    return this.#restoreEdits
  }

  /**
   * Puts a local file-edit argument's placeholders back when `restoreEdits` is
   * on. `session` limits the eligible mappings to placeholders that session
   * saw in a masked request; an unknown session or origin keeps the old view.
   * This is not the reply restore point: the model request, the tool-call log
   * and the session log keep the placeholders the model wrote.
   */
  restoreEditArg(text: string, session?: string): string {
    if (!this.#restoreEdits) return text
    const allow = session === undefined ? undefined : (placeholder: string) => this.#table.allowsSession(placeholder, session)
    return this.#restorer.restoreText(text, false, undefined, false, false, false, allow)
  }

  /** Masks one free-text string of a structured llm/stream request. */
  maskStructuredText(text: string, meta: StructuredMaskMeta = {}): StructuredMaskResult | null {
    if (!this.active || (meta.tool === true && this.#protectTools)) return null
    const keep = this.#protectEnvBlock && meta.env === true ? envBlockRanges(text) : []
    const trueforms: Array<[string, string]> = []
    const r = this.#masker.maskText(text, false, keep, meta.at, trueforms)
    this.#rememberAudit(trueforms)
    this.#rememberSessions(trueforms, meta.session)
    return this.#structuredResult(r)
  }

  /** Masks a tool call's arguments as JSON text of its own, preserving its escapes. */
  maskStructuredJSON(text: string, meta: StructuredMaskMeta = {}): StructuredMaskResult | null {
    if (!this.active) return null
    const trueforms: Array<[string, string]> = []
    const r = this.#masker.maskText(text, true, [], meta.at, trueforms)
    this.#rememberAudit(trueforms)
    this.#rememberSessions(trueforms, meta.session)
    return this.#structuredResult(r)
  }

  #structuredResult(r: MaskResult): StructuredMaskResult | null {
    if (r.n === 0 && r.hits.length === 0) return null
    const hits = [...r.hits]
    let warned = 0
    for (const h of hits) if (h.action === 'warn') warned++
    return { text: r.text, hits, warned, n: r.n }
  }

  /**
   * Creates the deferred record and reply snapshot for a structured request.
   * Failure and block records are written immediately; a successful one is
   * finished after its reply so restoration and exfiltration counts are kept.
   */
  recordStructuredRequest(fields: StructuredRecordFields): StructuredExchange {
    const started = fields.started
    const info = fields.info
    const step = fields.session ? this.#steps?.(fields.session) : undefined
    // the audit boundary of maskRequest (v0.4.0): every persisted string is projected
    const project = (text: string): string | undefined => this.#audit.project(text)
    // Failed structured masking cannot certify arbitrary display labels; retain only routing/session references.
    const identity = this.#recordIdentity({ time: new Date().toISOString(), path: fields.what, host: info.host, labels: !fields.failed, layer: info.layer, session: fields.session, step, model: fields.failed ? undefined : fields.model }, project)
    const hits = fields.hits.map((hit) => auditHit(hit, project))
    const values = valuesOf(hits)
    if (fields.session !== undefined && step !== undefined) {
      for (const v of values) {
        const first = this.#first.get(fields.session, v.placeholder)
        // A blocked attempt can refer to an earlier sending, but cannot create one.
        if (first && (first.turn !== step.turn || first.step !== step.step)) v.first = first
      }
    }
    const record: Omit<MaskRecord, 'key'> = { ...identity, tookMs: elapsed(started), n: fields.n, ...(fields.warned > 0 ? { warned: fields.warned } : {}), values, restored: 0, unmapped: 0 }
    const restorer = this.#restorer
    const tally = newTally()
    if (fields.failed) {
      this.records.add({ ...record, failed: true }, fields.session)
      return { restorer, tally, restoring: false, finish: () => {} }
    }
    const blocks = hits.filter((h) => h.action === 'block')
    if (blocks.length > 0) {
      this.records.add({ ...record, blocked: true }, fields.session)
      throw new RequestBlocked(blocks)
    }
    if (fields.session !== undefined && step !== undefined) {
      for (const v of values) this.#first.note(fields.session, v.placeholder, step)
    }
    // the same condition the dispatcher's restoring() answers: with the log restore
    // switch off, or with no value to put back, the reply passes through untouched
    const restoring = this.#restoreLog && this.#table.size > 0
    // the reply goes through the guard and the log restore switch this request
    // was sent under, whatever reconfigure does meanwhile (docs/adr/0021)
    const restoreLog = this.#restoreLog
    const guard = this.#guard
    let done = false
    return {
      restorer,
      tally,
      restoring,
      finish: (partial = false) => {
        if (done) return
        done = true
        this.#finishExchange({ record, tally, restoreLog, guard, project, ...(fields.session !== undefined ? { session: fields.session } : {}) }, partial)
      },
    }
  }

  /**
   * What both halves keep about a request whatever becomes of it (docs/adr/0008):
   * when it went, where, which layer masked it, the session and its labels, and
   * the model it named. Every persisted string is projected here, so a record
   * written by one half cannot be the one path that shows a value.
   *
   * `labels` is false where the request could not be read well enough to
   * certify a title or a workspace (docs/adr/0020): a name that cannot be
   * masked is not kept.
   */
  #recordIdentity(
    init: {
      time: string
      path: string
      host: string
      labels: boolean
      layer?: Layer | undefined
      session?: string | undefined
      step?: { turn: number; step: number } | undefined
      model?: string | undefined
    },
    project: (text: string) => string | undefined,
  ): Pick<MaskRecord, 'time' | 'what' | 'host' | 'model' | 'session' | 'layer' | 'title' | 'workspace' | 'turn' | 'step'> & { relay?: true } {
    const names = init.labels && init.session !== undefined ? this.#names?.(init.session) : undefined
    const session = init.session !== undefined ? project(init.session) : undefined
    const title = names?.title !== undefined ? project(names.title) : undefined
    const workspace = names?.workspace !== undefined ? project(names.workspace) : undefined
    const model = init.model !== undefined ? project(init.model) : undefined
    return {
      time: init.time,
      what: whatOf(init.path),
      host: project(init.host) ?? '',
      ...(isLoopback(init.host) ? { relay: true as const } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(init.layer !== undefined ? { layer: init.layer } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(init.session !== undefined && init.step !== undefined ? init.step : {}),
      ...(model !== undefined ? { model } : {}),
    }
  }

  /**
   * Writes the record of one request once its reply is known (docs/adr/0039).
   *
   * Both halves keep the same row and finish it the same way: the counts the
   * reply added, the hosts a tool call named, and what the reply path actually
   * did. They used to be two near-identical blocks, which is how the guard came
   * to be read live on one side and snapshotted on the other; there is one
   * implementation now, and it takes the guard the request went out with.
   *
   * A request with nothing masked and nothing put back is not recorded
   * (docs/adr/0008): an empty row only says the gateway saw a request.
   */
  #finishExchange(
    pending: {
      record: Omit<MaskRecord, 'key'>
      tally: Tally
      restoreLog: boolean
      guard: ToolGuard
      project: (text: string) => string | undefined
      session?: string
      /** Called with the key the row got, for what the gateway keeps beside it (the vendor view). */
      onRecorded?: (key: number) => void
    },
    partial: boolean,
  ): void {
    const { record, tally, restoreLog, guard, project } = pending
    let restored = 0
    for (const n of tally.restored.values()) restored += n
    if (record.n === 0 && (record.warned ?? 0) === 0 && restored === 0 && tally.unmapped === 0 && tally.exfil === 0) return
    const hosts = [...tally.exfilHosts].map(project).filter((host): host is string => host !== undefined)
    if (tally.exfil > 0) {
      const left = tally.exfilBlocked > 0 ? `; ${tally.exfilBlocked} placeholders were left in them` : ''
      this.#logger?.warn(`dsh-privacy-gateway: ${tally.exfil} tool calls had a value put back in arguments that name ${hosts.join(', ')}${left}`)
    }
    const rec = this.records.add({
      ...record,
      restored,
      ...(tally.inTools > 0 ? { restoredInTools: tally.inTools } : {}),
      unmapped: tally.unmapped,
      ...(tally.exfil > 0 ? { exfil: tally.exfil, exfilHosts: hosts } : {}),
      ...(tally.exfilBlocked > 0 ? { exfilBlocked: tally.exfilBlocked } : {}),
      detection: {
        settings: { restoreLog, toolGuard: guard },
        unknown: this.#activity(restoreLog, tally, partial, 'unknown'),
        exfil: this.#activity(restoreLog, tally, partial, 'exfil'),
      },
      ...(tally.unknown.length > 0
        ? { unknown: tally.unknown.map((u, i) => ({ id: `unknown-${i + 1}`, kind: u.kind, n: u.n, ...(u.tool ? { tool: true as const } : {}) })) }
        : {}),
    }, pending.session)
    pending.onRecorded?.(rec.key)
  }

  /** Safe display and query text for internal audit consumers; a projection failure omits the text. */
  auditText(text: string): string | undefined {
    return this.#audit.project(text)
  }

  #rememberAudit(forms: ReadonlyArray<readonly [string, string]>): void {
    for (const [value, placeholder] of forms) {
      // Audit strings are host, title, path and short prose; a 16KB keypair
      // cannot occur in them and would only inflate every later projection.
      if (value.length > 1024) continue
      this.#auditForms.delete(value)
      this.#auditForms.set(value, placeholder)
      if (this.#auditForms.size > this.#table.maxValues) {
        const oldest = this.#auditForms.keys().next()
        if (!oldest.done) this.#auditForms.delete(oldest.value)
      }
    }
    if (forms.length > 0) this.#touch()
  }

  /** Remember which session saw a placeholder; only real table entries count. */
  #rememberSessions(forms: ReadonlyArray<readonly [string, string]>, session: string | undefined): void {
    if (session === undefined) return
    for (const [value, placeholder] of forms) {
      if (this.#table.get(placeholder) === value) this.#table.noteSession(placeholder, session)
    }
  }

  /**
   * What the reply path actually did (docs/adr/0039). A setting on is not
   * proof: an empty table, a reply that never came or a guard turned off all
   * leave it skipped, and a cut-off reply leaves it partial.
   */
  #activity(restoreLog: boolean, tally: Tally, partial: boolean, path: 'unknown' | 'exfil'): DetectionActivity {
    if (!restoreLog) return { state: 'skipped', reasons: ['restore-disabled'] }
    // the guard only decides the exfiltration path; an unknown marker is read
    // for either way the reply goes
    if (path === 'exfil' && this.#guard === 'off') return { state: 'skipped', reasons: ['guard-off'] }
    if (this.#table.size === 0) return { state: 'skipped', reasons: ['no-value-table'] }
    if (!tally.sawReply) return { state: 'skipped', reasons: ['no-reply'] }
    return partial ? { state: 'partial', reasons: ['incomplete-reply'] } : { state: 'executed' }
  }

  /**
   * One stored row as the card may show it (docs/adr/0039): every string
   * projected again under today's rules, so a rule that came later still
   * hides what it names. A projection that fails omits the field.
   *
   * A row already projected under the current value set is the projection: the
   * card's list asks for up to 200 rows every 15 seconds, and rebuilding them
   * when nothing changed would cost more than the request that wrote them.
   */
  detail(row: LoadedRecord): MaskRecord {
    const version = this.#revision
    const cached = this.#projected.get(row)
    if (cached !== undefined && cached.version === version) return cached.view
    const project = (text: string): string | undefined => this.#audit.project(text)
    const text = (value: string | undefined): string | undefined => (value === undefined ? undefined : project(value))
    const out: MaskRecord = {
      key: row.key ?? 0,
      time: row.time,
      tookMs: row.tookMs,
      what: row.what,
      host: text(row.host) ?? '',
      n: row.n,
      values: row.values.map((v) => ({
        ...v,
        ...(v.head === '' ? {} : { head: text(v.head) ?? '' }),
        ...(v.tail !== undefined ? { tail: text(v.tail) } : {}),
        ...(v.before !== undefined ? { before: text(v.before) } : {}),
        ...(v.after !== undefined ? { after: text(v.after) } : {}),
        ...(v.at ? { at: { path: text(v.at.path) ?? '', ...(v.at.role !== undefined ? { role: text(v.at.role) } : {}), ...(v.at.type !== undefined ? { type: text(v.at.type) } : {}) } } : {}),
      })),
      restored: row.restored,
      unmapped: row.unmapped,
    }
    if (row.relay === true) out.relay = true
    if (row.blocked === true) out.blocked = true
    if (row.failed === true) out.failed = true
    if (row.warned !== undefined) out.warned = row.warned
    if (row.restoredInTools !== undefined) out.restoredInTools = row.restoredInTools
    if (row.exfil !== undefined) out.exfil = row.exfil
    if (row.exfilBlocked !== undefined) out.exfilBlocked = row.exfilBlocked
    if (row.valuesOmitted !== undefined) out.valuesOmitted = row.valuesOmitted
    if (row.exfilHosts) out.exfilHosts = row.exfilHosts.map((h) => text(h) ?? '')
    if (row.model !== undefined) out.model = text(row.model)
    if (row.session !== undefined) out.session = text(row.session)
    if (row.title !== undefined) out.title = text(row.title)
    if (row.workspace !== undefined) out.workspace = text(row.workspace)
    if (row.turn !== undefined && row.step !== undefined) {
      out.turn = row.turn
      out.step = row.step
    }
    if (row.detection) out.detection = row.detection
    // An unknown note's kind is one of ours or the fixed word; never the model's.
    if (row.unknown) out.unknown = row.unknown.map((u) => ({ ...u, kind: knownKind(u.kind) }))
    this.#projected.set(row, { version, view: out })
    return out
  }

  maskRequest(body: string, info: RequestInfo): Exchange | null {
    if (!this.active) return null
    const started = performance.now()
    const time = new Date().toISOString()
    // where the session was when the request went: read once, so the record and the values it carries agree
    const step = info.session ? this.#steps?.(info.session) : undefined
    const masker = this.#masker
    const project = (text: string): string | undefined => this.#audit.project(text)
    // Raw metadata is used only for lookups and routing; every persisted string has its own audit projection.
    const identity = (labels: boolean, model: string | undefined) =>
      this.#recordIdentity({ time, path: info.path, host: info.host, labels, layer: info.layer, session: info.session, step, model }, project)
    let r: MaskResult | null
    try {
      r = masker.maskJSON(body, info.host)
    } catch (err) {
      // a request that failed half way may still have remembered a value
      this.#touch()
      const labels = !(err instanceof PrivateArrayTypeError)
      const rawModel = labels ? modelInPath(info.path) : undefined
      // the model is projected inside the identity, from the path this request named
      this.records.add({ ...identity(labels, labels ? rawModel : undefined), tookMs: elapsed(started), n: 0, values: [], restored: 0, unmapped: 0, failed: true }, info.session)
      throw err
    }
    if (r === null) return null
    const tookMs = elapsed(started)
    this.#rememberAudit(r.trueforms ?? [])
    const rawModel = r.model ?? modelInPath(info.path)
    const hits = r.hits.map((hit) => auditHit(hit, project))
    let warned = 0
    const blocks: Hit[] = []
    for (const h of hits) {
      if (h.action === 'warn') warned++
      else if (h.action === 'block') blocks.push(h)
    }
    const values = valuesOf(hits)
    // each value says which request sent it the first time, one step behind what produced it (docs/adr/0030)
    if (info.session !== undefined && step !== undefined) {
      for (const v of values) {
        const first = this.#first.get(info.session, v.placeholder)
        // A blocked attempt can refer to an earlier sending, but cannot create one.
        if (first && (first.turn !== step.turn || first.step !== step.step)) v.first = first
      }
    }
    const record: Omit<MaskRecord, 'key'> = { ...identity(true, rawModel), tookMs, n: r.n, ...(warned > 0 ? { warned } : {}), values, restored: 0, unmapped: 0 }
    if (blocks.length > 0) {
      this.records.add({ ...record, blocked: true }, info.session)
      throw new RequestBlocked(blocks)
    }
    this.#rememberSessions(r.trueforms ?? [], info.session)
    if (info.session !== undefined && step !== undefined) {
      for (const v of values) this.#first.note(info.session, v.placeholder, step)
    }
    const tally: Tally = newTally()
    // the reply goes through the guard this request was sent under, whatever reconfigure does meanwhile
    const restorer = this.#restorer
    // and through the log restore switch it was sent under too: a reply on its way keeps the setting it
    // went out with, so the request header and the reply's handling never disagree (docs/adr/0003, 0021)
    const restoreLog = this.#restoreLog
    // and the guard: a reply is read under the guard the request went out with, not
    // one reconfigure turned on while it was in flight (docs/adr/0021, 0040)
    const guard = this.#guard
    const sentText = r.text
    let done = false
    return {
      text: r.text,
      // off, the placeholders in the reply are left alone: they reach the agent and the session log as they are (docs/adr/0003)
      restoring: () => restoreLog && this.#table.size > 0,
      restoreBody: (text) => restorer.restoreJSON(text, tally),
      streamRestorer: () => restorer.stream(tally),
      finish: (partial = false) => {
        if (done) return
        done = true
        this.#finishExchange({
          record,
          tally,
          restoreLog,
          guard,
          project,
          ...(info.session !== undefined ? { session: info.session } : {}),
          // the vendor view keeps what went out, with every warned value as its placeholder (docs/adr/0016)
          ...(this.views && this.#keepViews ? { onRecorded: (key: number) => this.views?.put(key, warnedView(sentText, r.warned, this.#forms().map(([, placeholder]) => placeholder))) } : {}),
        }, partial)
      },
    }
  }

  /**
   * One egress body as it goes (docs/adr/0042), or null when it is not one
   * JSON value. Nothing about the request is remembered for restoration: the
   * record keeps only what was masked, and the markers it wrote belong to a
   * namespace the reply restorer does not know.
   *
   * A body with nothing to mask is recorded nothing, as on the model path; a
   * body `walkJSON` cannot read unambiguously throws, and the dispatcher then
   * fails the request (docs/adr/0005).
   */
  maskEgress(body: string, info: RequestInfo): EgressResult | null {
    const started = performance.now()
    const time = new Date().toISOString()
    const masker = this.#egressMasker
    const shared = (text: string): string | undefined => this.#egressAudit.project(text)
    let r: MaskResult | null
    try {
      r = maskEgressJSON(masker, body, info.host)
    } catch (err) {
      this.records.add({
        time,
        what: 'egress',
        host: shared(info.host) ?? '',
        tookMs: elapsed(started),
        n: 0,
        values: [],
        restored: 0,
        unmapped: 0,
        failed: true,
      })
      throw err
    }
    if (r === null) return null
    if (r.n === 0 && r.hits.length === 0) return { text: r.text, n: 0, hits: r.hits }
    // An egress value is never remembered (docs/adr/0042), so this request's own
    // forms are projected with a set built for it rather than the engine's.
    const project = (r.trueforms?.length ?? 0) > 0 ? oneShotProjection(this.#egressAuditMasker, [...this.#forms(), ...(r.trueforms ?? [])]) : shared
    // The record keeps where each value was, never the value: the hits carry
    // head/tail hints only, projected again under today's rules (docs/adr/0008, 0019).
    const hits = r.hits.map((hit) => auditHit(hit, project))
    this.records.add({
      time,
      what: 'egress',
      host: project(info.host) ?? '',
      tookMs: elapsed(started),
      n: r.n,
      values: valuesOf(hits),
      restored: 0,
      unmapped: 0,
    })
    return { text: r.text, n: r.n, hits }
  }

  /**
   * A request bound for a store that this gateway kept here before masking it,
   * or before it could read it at all (docs/adr/0042). The record names the
   * host and the fact, never the body: a reader has to be able to tell a body
   * that was refused from one that never existed.
   */
  noteEgressRejected(host: string): void {
    this.records.add({
      time: new Date().toISOString(),
      what: 'egress',
      host: this.#egressAudit.project(host) ?? '',
      tookMs: 0,
      n: 0,
      values: [],
      restored: 0,
      unmapped: 0,
      failed: true,
    })
  }
}

/** Kept role/type and other contextual metadata have no exemption from the audit boundary. */
function auditHit(hit: Hit, project: (text: string) => string | undefined): Hit {
  const { head, tail, before, after, at, ...safe } = hit
  const shownTail = tail !== undefined ? project(tail) : undefined
  const shownBefore = before !== undefined ? project(before) : undefined
  const shownAfter = after !== undefined ? project(after) : undefined
  const path = at ? project(at.path) : undefined
  const role = at?.role !== undefined ? project(at.role) : undefined
  const type = at?.type !== undefined ? project(at.type) : undefined
  return {
    ...safe,
    head: project(head) ?? '',
    ...(shownTail !== undefined ? { tail: shownTail } : {}),
    ...(shownBefore !== undefined ? { before: shownBefore } : {}),
    ...(shownAfter !== undefined ? { after: shownAfter } : {}),
    ...(path !== undefined ? { at: { path, ...(role !== undefined ? { role } : {}), ...(type !== undefined ? { type } : {}) } } : {}),
  }
}

/** The actions that leave a value unmasked. */
function notMasked(actions: ResolvedConfig['actions']): Record<string, 'warn' | 'block'> {
  const out: Record<string, 'warn' | 'block'> = {}
  for (const [kind, a] of Object.entries(actions)) if (a === 'warn' || a === 'block') out[kind] = a
  return out
}

function elapsed(started: number): number {
  return Math.round((performance.now() - started) * 100) / 100
}
