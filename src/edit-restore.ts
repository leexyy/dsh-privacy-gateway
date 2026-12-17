import { isAbsolute, relative, resolve, sep } from 'node:path'

import { bodies } from './redact/placeholder.ts'

/**
 * Restore values in the arguments of local file-editing tools without widening
 * reply restoration. The wrapper is registered in each Agent's tool scope, so
 * same-name tools shadow the host's definitions only for that Agent; the
 * assistant message and session log keep the placeholders the model wrote.
 */

/** The local file-editing tools whose arguments can carry placeholders. */
export const EDIT_TOOL_NAMES: readonly string[] = ['edit', 'write', 'apply_patch']

/**
 * The content fields these tools read. `file_path`, `justification` and the
 * sandbox fields are control input: they stay as sent, so an approval or path
 * check never saw one name and the tool body gets another.
 */
const EDIT_ARG_FIELDS: Record<string, readonly string[]> = {
  edit: ['old_string', 'new_string'],
  write: ['content'],
  apply_patch: ['input'],
}

/** Text that looks like a placeholder without forming a complete one. */
const PLACEHOLDER_LIKE = /(?:DSH_REDACTED|EGRESS_REDACTED)\s*:/i

/** A tool definition, structurally: the wrapper keeps every field of the original. */
export interface EditToolDefinition {
  readonly name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
  finalizeContent?(exec: unknown, result: EditToolResult): unknown[] | undefined
  [key: string]: unknown
}

/** The part of a normalized tool outcome the notice wrapper reads. */
export interface EditToolResult {
  readonly isError?: boolean
  readonly content?: readonly unknown[]
  [key: string]: unknown
}

/** The parts of the tools service this module uses. */
export interface EditToolRegistry {
  get(name: string, scope?: object): EditToolDefinition | undefined
  register(tool: EditToolDefinition): () => void
}

/** The parts of a live Agent this module uses. */
export interface EditAgent {
  readonly ctx?: {
    get?(name: string): unknown
    readonly tools?: EditToolRegistry
  }
}

/** The current settings and workspace, supplied by the plugin entry. */
export interface EditRestoreOptions {
  /** Whether restoreEdits is on; omitted means on (useful for unit tests). */
  enabled?: () => boolean
  /**
   * Current session workspace root. When supplied, a restored edit must stay
   * inside it; undefined refuses the edit rather than guessing a boundary.
   */
  workspace?: (agent: unknown) => string | undefined
}

/** One placeholder found in a content field. */
export interface PlaceIssue {
  /** `edit.new_string`, `write.content` or `apply_patch.input`. */
  field: string
  placeholder: string
  line: number
  column: number
  namespace: string
}

/** Placeholder-shaped text that did not parse as a complete placeholder. */
export interface MalformedIssue {
  field: string
  line: number
  column: number
}

/** A string field that the rule engine would treat as holding sensitive data. */
export interface SensitiveIssue {
  field: string
  kinds: string[]
}

/** What a successful (or refused-after-check) edit restored, for the result notice. */
export interface RestoreReport {
  placeholders: PlaceIssue[]
  changedFields: string[]
  malformed: MalformedIssue[]
}

function contentFields(toolName: string, value: unknown): Array<readonly [string, string]> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
  const fields = EDIT_ARG_FIELDS[toolName]
  if (fields === undefined) return []
  const source = value as Record<string, unknown>
  const out: Array<readonly [string, string]> = []
  for (const field of fields) {
    const item = source[field]
    if (typeof item === 'string') out.push([field, item])
  }
  return out
}

function lineColumn(text: string, index: number): { line: number; column: number } {
  let line = 1
  let column = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line++
      column = 1
    } else {
      column++
    }
  }
  return { line, column }
}

/**
 * Restores only a named tool's content fields. A shallow copy is enough:
 * these fields are strings, and control fields (`file_path`, justification,
 * sandbox permissions) must not differ between policy and the tool body.
 */
export function restoreEditArgs(toolName: string, value: unknown, restore: (text: string) => string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const fields = EDIT_ARG_FIELDS[toolName]
  if (fields === undefined) return value
  const source = value as Record<string, unknown>
  const out: Record<string, unknown> = { ...source }
  let changed = false
  for (const field of fields) {
    const item = source[field]
    if (typeof item !== 'string') continue
    const next = restore(item)
    if (next !== item) {
      out[field] = next
      changed = true
    }
  }
  return changed ? out : value
}

/** Every complete placeholder left in the content fields of one tool's arguments. */
export function findContentPlaceholders(toolName: string, value: unknown): PlaceIssue[] {
  const out: PlaceIssue[] = []
  for (const [field, text] of contentFields(toolName, value)) {
    for (const found of bodies(text)) {
      const at = lineColumn(text, found.start)
      out.push({
        field: `${toolName}.${field}`,
        placeholder: text.slice(found.start, found.end),
        line: at.line,
        column: at.column,
        namespace: found.namespace,
      })
    }
  }
  return out
}

/** Complete placeholders in any string of a JSON-like value, for uncovered tools. */
export function findPlaceholderFields(value: unknown): PlaceIssue[] {
  const out: PlaceIssue[] = []
  const visit = (item: unknown, field: string): void => {
    if (typeof item === 'string') {
      for (const found of bodies(item)) {
        const at = lineColumn(item, found.start)
        out.push({
          field: field === '' ? 'arguments' : field,
          placeholder: item.slice(found.start, found.end),
          line: at.line,
          column: at.column,
          namespace: found.namespace,
        })
      }
      return
    }
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) visit(item[i], `${field}[${i}]`)
      return
    }
    if (item !== null && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) visit(child, field === '' ? key : `${field}.${key}`)
    }
  }
  visit(value, '')
  return out
}

/**
 * Strings in an arbitrary tool's arguments that the rule engine would mask.
 * `preview` must not remember anything; only the kinds are kept, never a value.
 */
export function findSensitiveFields(
  value: unknown,
  preview: (text: string) => { n: number; hits: readonly { kind: string }[] },
): SensitiveIssue[] {
  const out: SensitiveIssue[] = []
  const visit = (item: unknown, field: string): void => {
    if (typeof item === 'string') {
      try {
        const result = preview(item)
        if (result.n > 0) {
          const kinds = [...new Set(result.hits.map((hit) => hit.kind))]
          if (kinds.length > 0) out.push({ field: field === '' ? 'arguments' : field, kinds })
        }
      } catch {
        // A preview failure must not block an unrelated tool.
      }
      return
    }
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) visit(item[i], `${field}[${i}]`)
      return
    }
    if (item !== null && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) visit(child, field === '' ? key : `${field}.${key}`)
    }
  }
  visit(value, '')
  return out
}

/** The localized ask a non-covered tool gets when its arguments still hold placeholders. */
export function uncoveredPlaceholderAsk(toolName: string, args: unknown): {
  reason: string
  displayReason: { en: string; zh: string }
} | undefined {
  const issues = findPlaceholderFields(args)
  if (issues.length === 0) return undefined
  const shown = issues.slice(0, 5).map((issue) => `- ${issue.field}: line ${issue.line}, column ${issue.column} — ${issue.placeholder}`)
  if (issues.length > 5) shown.push(`- … and ${issues.length - 5} more`)
  const detail = shown.join('\n')
  const zh = `dsh-privacy-gateway：工具 ${toolName} 不在 restoreEdits 的覆盖范围（只覆盖 edit、write、apply_patch），但参数里有 ${issues.length} 个占位符：\n${detail}\n继续执行时这些占位符不会还原，可能被写入脚本或文档。是否仍要执行？`
  const en = `dsh-privacy-gateway: tool ${toolName} is outside restoreEdits (it covers edit, write and apply_patch only) but its arguments contain ${issues.length} placeholder${issues.length === 1 ? '' : 's'}:\n${detail}\nIf it runs, these placeholders are not restored and may be written into a script or document. Run it anyway?`
  return {
    reason: `dsh-privacy-gateway: ${toolName} is not covered by restoreEdits and has ${issues.length} placeholder(s) in its arguments`,
    displayReason: { en, zh },
  }
}

/** The localized ask for a non-covered tool whose arguments look sensitive even without placeholders. */
export function uncoveredSensitiveAsk(toolName: string, issues: readonly SensitiveIssue[]): {
  reason: string
  displayReason: { en: string; zh: string }
} | undefined {
  if (issues.length === 0) return undefined
  const shown = issues.slice(0, 5).map((issue) => `- ${issue.field} (${issue.kinds.join(', ')})`)
  if (issues.length > 5) shown.push(`- … and ${issues.length - 5} more`)
  const detail = shown.join('\n')
  const zh = `dsh-privacy-gateway：工具 ${toolName} 不在 restoreEdits 的覆盖范围（只覆盖 edit、write、apply_patch），但参数里有 ${issues.length} 处看起来敏感的数据（不显示原值）：\n${detail}\n继续执行可能把这些数据发给该工具或写入文件。是否仍要执行？`
  const en = `dsh-privacy-gateway: tool ${toolName} is outside restoreEdits (it covers edit, write and apply_patch only) but its arguments contain ${issues.length} field${issues.length === 1 ? '' : 's'} that look sensitive (values are not shown):\n${detail}\nRunning it may send that data to the tool or write it into a file. Run it anyway?`
  return {
    reason: `dsh-privacy-gateway: ${toolName} is not covered by restoreEdits and its arguments contain ${issues.length} sensitive-looking field(s)`,
    displayReason: { en, zh },
  }
}

/** Text that has the namespace of a placeholder but is not a complete one. */
export function findMalformedPlaceholders(toolName: string, value: unknown): MalformedIssue[] {
  const out: MalformedIssue[] = []
  for (const [field, text] of contentFields(toolName, value)) {
    const match = PLACEHOLDER_LIKE.exec(text)
    if (match === null) continue
    const at = lineColumn(text, match.index)
    out.push({ field: `${toolName}.${field}`, line: at.line, column: at.column })
  }
  return out
}

function changedFields(toolName: string, before: unknown, after: unknown): string[] {
  if (before === after) return []
  const source = before !== null && typeof before === 'object' && !Array.isArray(before) ? before as Record<string, unknown> : {}
  const next = after !== null && typeof after === 'object' && !Array.isArray(after) ? after as Record<string, unknown> : {}
  return contentFields(toolName, before)
    .filter(([field]) => source[field] !== next[field])
    .map(([field]) => `${toolName}.${field}`)
}

function issueReason(issue: PlaceIssue): string {
  return issue.namespace === 'EGRESS_REDACTED'
    ? 'one-way egress marker; never restored'
    : 'not in this session’s value table'
}

function refusalMessage(issues: readonly PlaceIssue[]): string {
  const shown = issues.slice(0, 5).map((issue) => `- ${issue.field}: line ${issue.line}, column ${issue.column} — ${issue.placeholder} (${issueReason(issue)})`)
  if (issues.length > 5) shown.push(`- … and ${issues.length - 5} more`)
  return [
    'dsh-privacy-gateway: file edit refused; no file was changed.',
    ...shown,
    'The placeholder was left unchanged. If dsh was restarted or the value left the table, re-read the file first: the current value may get a placeholder again. If this is intentional literal text, turn restoreEdits off for this edit; otherwise ask the user to provide the value again.',
  ].join('\n')
}

function noticeMessage(report: RestoreReport): string {
  const lines: string[] = []
  if (report.placeholders.length > 0) {
    const n = report.placeholders.length
    lines.push(`dsh-privacy-gateway: restored ${n} placeholder${n === 1 ? '' : 's'} before the edit:`)
    for (const issue of report.placeholders.slice(0, 5)) {
      lines.push(`- ${issue.field}: line ${issue.line}, column ${issue.column} — ${issue.placeholder}`)
    }
    if (n > 5) lines.push(`- … and ${n - 5} more`)
    lines.push('The raw value is not shown. Check this was intended; if the placeholder was literal text, revert or turn restoreEdits off.')
  } else if (report.changedFields.length > 0) {
    lines.push(`dsh-privacy-gateway: restored value(s) in ${report.changedFields.join(', ')} using a form that cannot be listed (for example shape mode). Leftover same-shape values cannot be detected.`)
  }
  if (report.malformed.length > 0) {
    lines.push('dsh-privacy-gateway: placeholder-like text remains after restoration; check the edited field:')
    for (const issue of report.malformed.slice(0, 5)) {
      lines.push(`- ${issue.field}: line ${issue.line}, column ${issue.column}`)
    }
    if (report.malformed.length > 5) lines.push(`- … and ${report.malformed.length - 5} more`)
  }
  return lines.join('\n')
}

function targetPaths(toolName: string, args: unknown): string[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
  const source = args as Record<string, unknown>
  if (toolName === 'apply_patch') {
    if (typeof source.input !== 'string') return []
    const out: string[] = []
    for (const line of source.input.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
      const path = match?.[1]?.trimEnd()
      if (path !== undefined && path !== '') out.push(path)
    }
    return out
  }
  return typeof source.file_path === 'string' ? [source.file_path] : []
}

function outsideWorkspace(root: string, targets: readonly string[]): string[] {
  const base = resolve(root)
  return targets.filter((target) => {
    const absolute = resolve(base, target)
    const rel = relative(base, absolute)
    return !(rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
  })
}

function outsideMessage(outside: readonly string[], root: string): string {
  const shown = outside.slice(0, 5).map((path) => `- target outside the session workspace: ${path}`)
  if (outside.length > 5) shown.push(`- … and ${outside.length - 5} more`)
  return [
    'dsh-privacy-gateway: file edit refused; no file was changed.',
    ...shown,
    `restoreEdits only restores values for edits inside the session workspace: ${root}`,
  ].join('\n')
}

function sessionOf(exec: unknown): string | undefined {
  if (exec === null || typeof exec !== 'object') return undefined
  const agent = (exec as { agent?: unknown }).agent
  if (agent === null || typeof agent !== 'object') return undefined
  const record = agent as { id?: unknown; session?: { id?: unknown } }
  const id = record.session?.id ?? record.id
  return typeof id === 'string' ? id : undefined
}

/**
 * One Agent-scoped shadow of a local file-editing tool. The host definition
 * still validates, renders and persists results; only its execute receives the
 * restored arguments. The original frozen arguments and their log stay as sent.
 */
export function wrapEditTool(tool: EditToolDefinition, restore: (text: string, session?: string) => string, options: EditRestoreOptions = {}): EditToolDefinition {
  const reports = new WeakMap<object, RestoreReport>()
  const originalFinalize = tool.finalizeContent
  return {
    ...tool,
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      if (options.enabled !== undefined && !options.enabled()) return tool.execute(args, exec)
      const session = sessionOf(exec)
      const originalIssues = findContentPlaceholders(tool.name, args)
      const restored = restoreEditArgs(tool.name, args, (text) => restore(text, session))
      const changed = restored !== args
      const leftover = findContentPlaceholders(tool.name, restored)
      if (leftover.length > 0) throw new Error(refusalMessage(leftover))
      if (changed && options.workspace !== undefined) {
        const agent = exec !== null && typeof exec === 'object' ? (exec as { agent?: unknown }).agent : undefined
        const host = exec !== null && typeof exec === 'object' ? (exec as { host?: unknown }).host : undefined
        if (host !== undefined && host !== null) {
          throw new Error('dsh-privacy-gateway: file edit refused; no file was changed. restoreEdits covers local file edits only, and this call targets another execution host.')
        }
        const root = options.workspace(agent)
        if (root === undefined || root === '') {
          throw new Error('dsh-privacy-gateway: file edit refused; no file was changed. The session workspace could not be determined, so the edit cannot be checked.')
        }
        const outside = outsideWorkspace(root, targetPaths(tool.name, restored))
        if (outside.length > 0) throw new Error(outsideMessage(outside, root))
      }
      const malformed = findMalformedPlaceholders(tool.name, restored)
      if (changed || malformed.length > 0) {
        const report: RestoreReport = {
          placeholders: originalIssues,
          changedFields: changed ? changedFields(tool.name, args, restored) : [],
          malformed,
        }
        if (exec !== null && typeof exec === 'object') reports.set(exec, report)
      }
      return tool.execute(restored, exec)
    },
    finalizeContent(exec: unknown, result: EditToolResult): unknown[] | undefined {
      const base = originalFinalize?.(exec, result)
      const report = exec !== null && typeof exec === 'object' ? reports.get(exec) : undefined
      if (report !== undefined && exec !== null && typeof exec === 'object') reports.delete(exec)
      if (report === undefined) return base
      const content = base ?? (Array.isArray(result.content) ? result.content : [])
      return [...content, { type: 'text', text: noticeMessage(report) }]
    },
  }
}

/** Per-Agent wrappers for the local file-editing tools, and their disposal. */
export interface EditRestoreInstall {
  wrap(agent: EditAgent): void
  forget(agent: EditAgent): void
  dispose(): void
}

/**
 * Capture the host's current definitions and return the per-Agent installer.
 * A missing tools service or a failed lookup leaves restoration absent, never
 * failing the gateway's other paths.
 */
export function installEditRestore(tools: EditToolRegistry, restore: (text: string, session?: string) => string, options: EditRestoreOptions = {}): EditRestoreInstall {
  const undo = new Map<object, (() => void)[]>()
  const wrap = (agent: EditAgent): void => {
    if (undo.has(agent)) return
    const ctx = agent.ctx
    // The property access keeps Cordis's caller-context trace, which is what
    // selects the Agent's own tool scope; ctx.get() is only a fallback.
    const scoped = (ctx?.tools ?? ctx?.get?.('tools')) as EditToolRegistry | undefined
    if (scoped === undefined) return
    const list: (() => void)[] = []
    for (const name of EDIT_TOOL_NAMES) {
      let original: EditToolDefinition | undefined
      try {
        // ToolsService.get(name) without a scope reads the unscoped view; the
        // edit tools live in the root an Agent scope selects (often its preset's).
        original = scoped.get(name, agent) ?? tools.get(name, agent) ?? tools.get(name)
      } catch {
        // No root registry or a restricted view: leave this tool alone.
        continue
      }
      if (original === undefined) continue
      try {
        list.push(scoped.register(wrapEditTool(original, restore, options)))
      } catch {
        // One collision must not stop the other file-editing tools from being covered.
      }
    }
    if (list.length > 0) undo.set(agent, list)
  }

  const forget = (agent: EditAgent): void => {
    const list = undo.get(agent)
    if (list === undefined) return
    undo.delete(agent)
    for (const dispose of list) {
      try {
        dispose()
      } catch {
        // The Agent's scope may already have disposed its own registrations.
      }
    }
  }

  return {
    wrap,
    forget,
    dispose(): void {
      for (const agent of [...undo.keys()]) forget(agent as EditAgent)
    },
  }
}
