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

/** A tool definition, structurally: the wrapper keeps every field of the original. */
export interface EditToolDefinition {
  readonly name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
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

/**
 * One Agent-scoped shadow of a local file-editing tool. The host definition
 * still validates, renders and persists results; only its execute receives the
 * restored arguments. The original frozen arguments and their log stay as sent.
 */
export function wrapEditTool(tool: EditToolDefinition, restore: (text: string) => string): EditToolDefinition {
  return {
    ...tool,
    async execute(args: unknown, exec: unknown): Promise<unknown> {
      return tool.execute(restoreEditArgs(tool.name, args, restore), exec)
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
export function installEditRestore(tools: EditToolRegistry, restore: (text: string) => string): EditRestoreInstall {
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
        list.push(scoped.register(wrapEditTool(original, restore)))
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
