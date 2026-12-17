import { createRequire } from 'node:module'

// type-only: the schema is built at load time from the host's own schemastery copy, so a host
// without one loses the form instead of failing this module's import
import type Schema from '@deepseek-ai/schemastery'

import { bestEffort } from './besteffort.ts'
import { normalizeEgressHost, splitEgressHosts } from './egress/host.ts'

export { normalizeEgressHost } from './egress/host.ts'

/**
 * Plugin configuration (cordis config object, injected via cordis.patch.yml).
 *
 * Never put `.transform()` or any other callback-bearing node in this schema:
 * dsh-settings rebuilds the form from `Config.toJSON()` and serializes it a
 * second time, the callback is lost on that rebuild, and the settings card
 * never leaves its loading state. Validate at the edit and request boundaries
 * (`resolveConfig`).
 */
/** What is done with a value a finder found. */
export type Action = 'mask' | 'warn' | 'block'

export type ToolGuard = 'off' | 'warn' | 'block'

/** Where the gateway masks: the undici global dispatcher (the default) or the experimental llm/stream waterfall. */
export type Intercept = 'stream' | 'dispatcher'

/** What a body bound for an egress host does when it is not one JSON value (docs/adr/0042). */
export type EgressNonJson = 'block' | 'pass'

/** excludeProviders' description. */
export const EXCLUDE_PROVIDERS_DESCRIPTION = '不脱敏的 provider / Providers whose requests are not masked'

/** showPanel's description: the client half also knows this plugin's settings by it (src/client/panelConfig.ts DESCRIPTION_MARK). */
export const SHOW_PANEL_DESCRIPTION = '在会话顶部显示「隐私保护」标签页 / Show the Privacy tab at the top of the session'

/** A volatile config field as cordis hands it over (cosmokit `Volatile`): its current value on each get(). */
export interface LiveValue<T> {
  get(): T | undefined
}

/** A field's value now, whether it came as a value or as a live reference. */
export function live(v: unknown): unknown {
  if (typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as { get?: unknown }).get === 'function') {
    // A getter that throws is a setting the page can no longer read, not one that
    // was left unset; the fallback is the same, and the log says which it was.
    return bestEffort('a live configuration value', () => (v as LiveValue<unknown>).get(), undefined)
  }
  return v
}

/**
 * Whether this run keeps the bodies the vendor view shows (docs/adr/0016).
 *
 * The setting alone is not the answer: only the dispatcher half ever sees the
 * final body, so under `llm/stream` there is nothing to keep (docs/adr/0040).
 * The pair was written out at five call sites, which is four chances to check
 * half of it.
 */
export function viewsEnabled(config: Pick<ResolvedConfig, 'vendorView' | 'intercept'>): boolean {
  return config.vendorView && config.intercept === 'dispatcher'
}

/** A boolean field's value now, whether it came as a value or as a live reference. */
export function liveBool(v: unknown, fallback: boolean): boolean {
  const now = live(v)
  return typeof now === 'boolean' ? now : fallback
}

/** A string list field's entries now, trimmed, the empty ones dropped. */
export function liveStrings(v: unknown): string[] {
  return strings(live(v))
}

/**
 * The fields the configuration page edits are volatile (docs/adr/0021): cordis
 * hands each one over as a live reference and does not remount the plugin when
 * it changes; `resolveConfig` reads them as they are now, and the plugin applies
 * a change from the next request. The others remount the plugin as usual.
 */
export interface PrivacyGatewayConfig {
  /** Master switch. */
  enabled?: boolean
  /**
   * Keep the undici global dispatcher path (the default), or mask structured
   * text on the llm/stream waterfall. The stream half masks supported fields
   * of calls through `llm/stream` and sends a masked one through the waterfall
   * again, so the provider still gets one request while upstream middleware and
   * the adapter resolution run twice (docs/adr/0040).
   */
  intercept?: Intercept | LiveValue<Intercept>
  /** Mask secrets: API keys, tokens, passwords, private keys, mnemonic phrases and cookies. */
  secrets?: boolean
  /** Mask personal data: emails, supported phone formats, ID card and bank card numbers. */
  personal?: boolean
  /** Your own words (a project's code name, a customer's name), masked wherever they are, as written. */
  words?: string[]
  /** Values never masked, whichever rule finds them: each a whole value, in any case. */
  allow?: string[]
  /**
   * What is done with a value of a kind (API_KEY, EMAIL, COOKIE, …): mask it
   * (the default), warn (send it as written and record it), or block (do not
   * send the request).
   */
  actions?: Record<string, Action>
  /**
   * A tool call whose arguments would have a value put back and name a host
   * off this machine: off counts it only, warn logs and records it, block
   * leaves the placeholders in those arguments (docs/adr/0014).
   */
  toolGuard?: ToolGuard
  /** A secret goes as a made-up key of its own form (same prefix, length, kinds of character) instead of a placeholder, where it can (docs/adr/0015). */
  shape?: boolean
  /**
   * Put a reply's placeholders back before the session log is written; off
   * (the default) keeps the values out of the log, and the agent sees
   * placeholders too (docs/adr/0003).
   */
  restoreLog?: boolean
  /**
   * Put a value's placeholders back only in a local file-editing tool's
   * arguments before that tool runs. The model request, the tool-call log and
   * the reply keep the placeholders, unlike restoreLog (docs/adr/0046).
   */
  restoreEdits?: boolean
  /** Cookie names masked wherever NAME=value is written, beside the built-in list (BDUSS, JSESSIONID, …). */
  cookieNames?: string[]
  /** Cookie names never masked. */
  cookieKeep?: string[]
  /** Preserve `<env>` … `</env>` blocks in host-generated text (the free-lane gate checks them). */
  protectEnvBlock?: boolean
  /** Preserve tool definitions, including stream toolHistory, but not tool-call arguments or results. */
  protectTools?: boolean
  /** Dispatcher-only `host` or `host:port` opt-outs; stream has no final endpoint yet. */
  excludeHosts?: string[]
  /**
   * Provider ids (deepseek, oc2dsh, …) whose model requests go on unmasked and
   * whose replies are not restored (docs/adr/0018). Volatile: the detail
   * page's list edits it live.
   */
  excludeProviders?: string[] | LiveValue<string[]>
  /** How many values the in-memory table holds before the half used longest ago is dropped. */
  maxValues?: number
  /** Write a record of each masked request to disk; off keeps the statistics in memory only. */
  record?: boolean
  /** Days of records kept on disk. */
  keepDays?: number
  /** Megabytes of records kept on disk. */
  keepMegabytes?: number
  /** Records kept in memory for the command and the settings card. */
  keepRecords?: number
  /** Dispatcher only: keep sent-body copies in memory for comparison (docs/adr/0016). */
  vendorView?: boolean
  /** Each value in a record keeps where it was and about 80 characters each side, as sent (docs/adr/0024). */
  recordContext?: boolean
  /** Dispatcher only: mask unprotected final JSON keys; stream text masking is independent (docs/adr/0029). */
  maskKeys?: boolean
  /**
   * Hosts (a `host` or `host:port`, in any case) whose request bodies are
   * masked one-way before they leave this machine: a memory or storage service
   * this session's content is handed to, never a model endpoint (docs/adr/0042).
   * Empty turns the path off.
   */
  egressHosts?: string[] | LiveValue<string[]>
  /** Mask personal data (emails, supported phone formats, ID and bank card numbers) on egress hosts too. */
  egressPersonal?: boolean | LiveValue<boolean>
  /**
   * A body bound for an egress host that is not one JSON value: `block` (the
   * default) does not send it, `pass` sends it as it is and says so in the log.
   */
  egressNonJson?: EgressNonJson | LiveValue<EgressNonJson>
  /** The most bytes an egress body may hold, read and after decoding; past it the request is not sent. */
  egressMaxBytes?: number
  /**
   * Offer a Privacy tab at the top of the session, in its view strip (docs/adr/0017).
   * Volatile: cordis hands it over as a live reference the detail page's
   * switch updates without remounting the plugin.
   */
  showPanel?: boolean | LiveValue<boolean>
}

/**
 * The schemastery factory, as the package's default export: what `Schema.object`
 * and the other builders come from.
 */
type SchemaFactory = (typeof import('@deepseek-ai/schemastery'))['default']

/** The settings schema the host reads back; only `toJSON()` matters to it. */
type ConfigSchema = Schema<PrivacyGatewayConfig>

/**
 * schemastery is an optional peer: the host ships it and builds every plugin's
 * settings form with it. Declaring it a dependency instead makes pnpm install a
 * second copy beside the host's (the range cannot admit the host's pre-release),
 * and every profile install that changes the dependency set rewrites that copy:
 * a host that imports the plugin inside the window keeps the failure for the
 * rest of the process. Sharing the host's copy is also what its settings service
 * reads back. A host that does not offer it loses only the settings form:
 * `Config` is then undefined, and the gateway runs on `defaults` and
 * cordis.patch.yml — a static import would fail this whole entry instead.
 */
const schemaFactory = ((): SchemaFactory | undefined => {
  try {
    const loaded = createRequire(import.meta.url)('@deepseek-ai/schemastery') as { default?: unknown } | undefined
    const factory = (loaded?.default ?? loaded) as SchemaFactory | undefined
    return typeof factory?.object === 'function' ? factory : undefined
  } catch {
    return undefined
  }
})()

/** The configuration form; each field here also needs a `cfg.f.<key>` in both locales (test/fields.test.ts). */
function settingsSchema(Schema: SchemaFactory): ConfigSchema {
  // the cast: a volatile field's input is a boolean and its output a live reference, which Schema<T> has one type for
  return Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    intercept: Schema.union(['stream', 'dispatcher'] as const).default('dispatcher').volatile().description('工作模式，配置页的「拦截层」。两层使用相同的脱敏规则，但场景范围不同：dispatcher（默认）处理经过全局 undici dispatcher 的 JSON 模型请求，在最终请求体上脱敏；llm/stream 处理经过 DSH llm/stream 的模型调用，在 adapter 序列化前对支持的结构化文本字段脱敏。两层的功能差异与当前 DSH 的 waterfall 限制见 docs/adr/0040 / Working mode, the page’s “Layer”. Both layers use the same masking rules but cover different scenarios: dispatcher (default) masks JSON model requests through the global undici dispatcher at the final request body; llm/stream masks supported structured text fields in DSH llm/stream calls before adapter serialization. See docs/adr/0040 for functional differences and the current DSH waterfall limitation.'),
    secrets: Schema.boolean().default(true).volatile(),
    personal: Schema.boolean().default(false).volatile(),
    words: Schema.array(Schema.string()).default([]).volatile(),
    allow: Schema.array(Schema.string()).default([]).volatile(),
    actions: Schema.dict(Schema.union(['mask', 'warn', 'block'] as const)).default({}),
    toolGuard: Schema.union(['off', 'warn', 'block'] as const).default('off').volatile(),
    shape: Schema.boolean().default(false).volatile(),
    restoreLog: Schema.boolean().default(false).volatile(),
    restoreEdits: Schema.boolean().default(false).volatile(),
    maskKeys: Schema.boolean().default(true).volatile(),
    egressHosts: Schema.array(Schema.string()).default([]).volatile(),
    egressPersonal: Schema.boolean().default(false).volatile(),
    egressNonJson: Schema.union(['block', 'pass'] as const).default('block').volatile(),
    egressMaxBytes: Schema.number().step(1).min(1024).default(8 * 1024 * 1024),
    cookieNames: Schema.array(Schema.string()).default([]),
    cookieKeep: Schema.array(Schema.string()).default(['lang', 'locale', 'theme', 'tz']),
    protectEnvBlock: Schema.boolean().default(true),
    protectTools: Schema.boolean().default(true),
    excludeHosts: Schema.array(Schema.string()).default([]),
    excludeProviders: Schema.array(Schema.string()).default([]).volatile().description(EXCLUDE_PROVIDERS_DESCRIPTION),
    maxValues: Schema.number().step(1).min(100).default(5000),
    record: Schema.boolean().default(true).volatile(),
    keepDays: Schema.number().step(1).min(1).default(30).volatile(),
    keepMegabytes: Schema.number().step(1).min(1).default(100),
    keepRecords: Schema.number().step(1).min(10).default(500),
    vendorView: Schema.boolean().default(false).volatile(),
    recordContext: Schema.boolean().default(true).volatile(),
    // volatile: the configuration page edits these live, without remounting the gateway (docs/adr/0017, 0021)
    showPanel: Schema.boolean().default(false).volatile().description(SHOW_PANEL_DESCRIPTION),
  }) as unknown as ConfigSchema
}

/** What the configuration page edits; absent on a host that does not resolve schemastery. */
export const Config: ConfigSchema | undefined = schemaFactory === undefined ? undefined : settingsSchema(schemaFactory)

export type ResolvedConfig = Required<Omit<PrivacyGatewayConfig, 'showPanel' | 'excludeProviders' | 'intercept' | 'egressHosts' | 'egressPersonal' | 'egressNonJson'>> & {
  showPanel: boolean
  excludeProviders: string[]
  intercept: Intercept
  egressHosts: string[]
  egressPersonal: boolean
  egressNonJson: EgressNonJson
}

/** The volatile fields the gateway rebuilds its rules and stores from; intercept is in it so a mode edit reaches `current()` at once (showPanel and excludeProviders are read where they are used). */
export const LIVE_FIELDS = ['enabled', 'intercept', 'secrets', 'personal', 'words', 'allow', 'toolGuard', 'shape', 'restoreLog', 'restoreEdits', 'maskKeys', 'egressHosts', 'egressPersonal', 'egressNonJson', 'record', 'keepDays', 'vendorView', 'recordContext'] as const

/** A string that changes when one of LIVE_FIELDS does. */
export function liveMark(cfg: ResolvedConfig): string {
  return JSON.stringify(LIVE_FIELDS.map((k) => cfg[k]))
}

export const defaults: ResolvedConfig = {
  enabled: true,
  intercept: 'dispatcher',
  secrets: true,
  personal: false,
  words: [],
  allow: [],
  actions: {},
  toolGuard: 'off',
  shape: false,
  restoreLog: false,
  restoreEdits: false,
  maskKeys: true,
  egressHosts: [],
  egressPersonal: false,
  egressNonJson: 'block',
  egressMaxBytes: 8 * 1024 * 1024,
  cookieNames: [],
  cookieKeep: ['lang', 'locale', 'theme', 'tz'],
  protectEnvBlock: true,
  protectTools: true,
  excludeHosts: [],
  excludeProviders: [],
  maxValues: 5000,
  record: true,
  keepDays: 30,
  keepMegabytes: 100,
  keepRecords: 500,
  vendorView: false,
  recordContext: true,
  showPanel: false,
}

function int(v: unknown, min: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.floor(v) : fallback
}

function strings(v: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(v)) return fallback
  return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
}

/** The actions by kind, the kind in upper case; anything but warn and block is the default, mask. */
function actions(v: unknown): Record<string, Action> {
  const out: Record<string, Action> = {}
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return out
  for (const [k, a] of Object.entries(v as Record<string, unknown>)) {
    const kind = k.trim().toUpperCase()
    if (kind !== '' && (a === 'warn' || a === 'block')) out[kind] = a
  }
  return out
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

/** The config as the plugin runs it: every field present, each one checked (the schema has no callbacks to do it). */
export function resolveConfig(config: PrivacyGatewayConfig = {}): ResolvedConfig {
  // a volatile field comes as a live reference: read each one as it is now
  const c: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) c[k] = live(v)
  return {
    enabled: bool(c.enabled, defaults.enabled),
    intercept: c.intercept === 'stream' ? 'stream' : c.intercept === 'dispatcher' ? 'dispatcher' : defaults.intercept,
    secrets: bool(c.secrets, defaults.secrets),
    personal: bool(c.personal, defaults.personal),
    words: strings(c.words),
    allow: strings(c.allow),
    actions: actions(c.actions),
    toolGuard: c.toolGuard === 'warn' || c.toolGuard === 'block' ? c.toolGuard : 'off',
    shape: bool(c.shape, defaults.shape),
    restoreLog: bool(c.restoreLog, defaults.restoreLog),
    restoreEdits: bool(c.restoreEdits, defaults.restoreEdits),
    maskKeys: bool(c.maskKeys, defaults.maskKeys),
    // a paste of several lines or a comma-separated list is several targets
    // (docs/adr/0042)
    egressHosts: [...new Set(strings(c.egressHosts).flatMap(splitEgressHosts).map(normalizeEgressHost).filter((h) => h !== ''))],
    egressPersonal: bool(c.egressPersonal, defaults.egressPersonal),
    egressNonJson: c.egressNonJson === 'pass' ? 'pass' : 'block',
    // the schema's floor is the floor here too: a value under it is raised, not
    // silently replaced by the default (docs/adr/0042)
    egressMaxBytes: Math.max(1024, int(c.egressMaxBytes, 1024, defaults.egressMaxBytes)),
    cookieNames: strings(c.cookieNames),
    cookieKeep: strings(c.cookieKeep, defaults.cookieKeep),
    protectEnvBlock: bool(c.protectEnvBlock, defaults.protectEnvBlock),
    protectTools: bool(c.protectTools, defaults.protectTools),
    // the same reading of a host the request target goes through (docs/adr/0018): a
    // pasted `https://example.com:443/` is the entry `example.com`, and a port the
    // scheme decides is not part of the name (docs/adr/0042)
    excludeHosts: [...new Set(strings(c.excludeHosts).map(normalizeEgressHost).filter((h) => h !== ''))],
    excludeProviders: strings(c.excludeProviders),
    maxValues: int(c.maxValues, 100, defaults.maxValues),
    record: bool(c.record, defaults.record),
    keepDays: int(c.keepDays, 1, defaults.keepDays),
    keepMegabytes: int(c.keepMegabytes, 1, defaults.keepMegabytes),
    keepRecords: int(c.keepRecords, 10, defaults.keepRecords),
    vendorView: bool(c.vendorView, defaults.vendorView),
    recordContext: bool(c.recordContext, defaults.recordContext),
    showPanel: bool(c.showPanel, defaults.showPanel),
  }
}
