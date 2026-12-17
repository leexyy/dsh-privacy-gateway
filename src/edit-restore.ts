/**
 * Restore values in the arguments of local file-editing tools without widening
 * reply restoration. The wrapper is registered in each Agent's tool scope, so
 * same-name tools shadow the host's definitions only for that Agent; the
 * assistant message and session log keep the placeholders the model wrote.
 */

/** The local file-editing tools whose arguments can carry placeholders. */
export const EDIT_TOOL_NAMES: readonly string[] = ['edit', 'write', 'apply_patch']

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

/** Restores every string inside a tool-argument value, preserving its shape. */
export function restoreEditArgs(value: unknown, restore: (text: string) => string): unknown {
  if (typeof value === 'string') return restore(value)
  if (Array.isArray(value)) return value.map((item) => restoreEditArgs(item, restore))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        value: restoreEditArgs(item, restore),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  }
  return value
}

/**
 * One Agent-scoped shadow of a local file-editing tool. The host definition
 * still validates, renders and persists results; only its execute receives the
 * restored arguments. The original frozen arguments and their log stay as sent.
 */
export function wrapEditTool(tool: EditToolDefinition, restore: (text: string) => string): EditToolDefinition {
  return {
    ...tool,
    execute(args: unknown, exec: unknown): Promise<unknown> {
      return tool.execute(restoreEditArgs(args, restore), exec)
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
