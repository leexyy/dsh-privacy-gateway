import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { getGlobalDispatcher } from 'undici'

import { defaults, resolveConfig } from '../src/config.ts'
import {
  EDIT_TOOL_NAMES,
  findPlaceholderFields,
  findSensitiveFields,
  installEditRestore,
  restoreEditArgs,
  uncoveredPlaceholderAsk,
  uncoveredSensitiveAsk,
  wrapEditTool,
  type EditAgent,
  type EditToolDefinition,
  type EditToolRegistry,
} from '../src/edit-restore.ts'
import { PrivacyEngine } from '../src/engine.ts'
import { apply } from '../src/index.ts'
import { tempStateHome } from './support.ts'

const VALUE = 'Kx9' + '$Pq2' + '@Rt6' + '*Vw4' + '#Zb8'
const UNMAPPED = '⟦DSH_REDACTED:SECRET_' + 'aaaaaaaa⟧'

function enabledEngine(): PrivacyEngine {
  return new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, restoreEdits: true, restoreLog: false }))
}

function placeholderFrom(engine: PrivacyEngine, session = 'session-a'): string {
  const body = JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: `appSerect: ${VALUE}` }] })
  const exchange = engine.maskRequest(body, { host: 'api.invalid', path: '/v1/chat/completions', session })
  assert.ok(exchange)
  const placeholder = /appSerect: (⟦DSH_REDACTED:SECRET_[a-z2-7]{8}⟧)/.exec(exchange.text)?.[1]
  assert.ok(placeholder)
  exchange.finish()
  return placeholder
}

test('restoreEditArgs restores content fields only and leaves control fields unchanged', () => {
  const args = {
    file_path: 'notes PLACEHOLDER.txt',
    old_string: 'old PLACEHOLDER here',
    new_string: 'new PLACEHOLDER here',
    replace_all: false,
    justification: 'because PLACEHOLDER',
    extra: [null, 'PLACEHOLDER', 7],
  }
  assert.deepEqual(restoreEditArgs('edit', args, (text) => text.replaceAll('PLACEHOLDER', 'secret')), {
    file_path: 'notes PLACEHOLDER.txt',
    old_string: 'old secret here',
    new_string: 'new secret here',
    replace_all: false,
    justification: 'because PLACEHOLDER',
    extra: [null, 'PLACEHOLDER', 7],
  })
  assert.equal(args.old_string, 'old PLACEHOLDER here')
  assert.deepEqual(restoreEditArgs('write', { file_path: 'PLACEHOLDER', content: 'PLACEHOLDER', justification: 'PLACEHOLDER' }, (text) => text.replaceAll('PLACEHOLDER', VALUE)), {
    file_path: 'PLACEHOLDER',
    content: VALUE,
    justification: 'PLACEHOLDER',
  })
  assert.deepEqual(restoreEditArgs('apply_patch', { input: 'PLACEHOLDER', justification: 'PLACEHOLDER' }, (text) => text.replaceAll('PLACEHOLDER', VALUE)), {
    input: VALUE,
    justification: 'PLACEHOLDER',
  })
})

test('a wrapped edit tool calls the original with restored arguments and keeps its definition', async () => {
  const calls: unknown[] = []
  const original: EditToolDefinition = {
    name: 'edit',
    description: 'original',
    output: { schema: {}, render: () => [] },
    execute: async (args) => {
      calls.push(args)
      return 'done'
    },
  }
  const wrapped = wrapEditTool(original, (text) => text.replaceAll('PLACEHOLDER', VALUE))
  assert.equal(wrapped.name, 'edit')
  assert.equal(wrapped.description, 'original')
  assert.equal(wrapped.output, original.output)
  const exec = { callId: 'call-1' }
  assert.equal(await wrapped.execute({ old_string: 'PLACEHOLDER', new_string: 'new PLACEHOLDER', replace_all: false }, exec), 'done')
  assert.deepEqual(calls, [{ old_string: VALUE, new_string: `new ${VALUE}`, replace_all: false }])
  assert.equal(await original.execute({ old_string: 'PLACEHOLDER' }, exec), 'done')
  assert.deepEqual(calls[1], { old_string: 'PLACEHOLDER' })
})

test('a wrapped edit tool reports field, line, column and placeholder before calling the original', async () => {
  const engine = enabledEngine()
  let calls = 0
  const original: EditToolDefinition = {
    name: 'edit',
    output: { schema: {}, render: () => [] },
    execute: async (args) => {
      calls++
      return args
    },
  }
  const wrapped = wrapEditTool(original, (text, session) => engine.restoreEditArg(text, session), { enabled: () => engine.restoreEditsEnabled })
  await assert.rejects(
    wrapped.execute({ file_path: 'probe.txt', old_string: `appSerect: ${UNMAPPED}`, new_string: 'marker: ok' }, { agent: { session: { id: 'session-a' } } }),
    (error: unknown) => {
      const text = String(error)
      assert.match(text, /file edit refused; no file was changed/)
      assert.ok(text.includes('edit.old_string: line 1, column 12'))
      assert.ok(text.includes(UNMAPPED))
      assert.match(text, /not in this session’s value table/)
      assert.match(text, /re-read the file first/)
      return true
    },
  )
  assert.equal(calls, 0)
  // Turning restoreEdits off restores the old pass-through behavior; the guard
  // belongs to the restore feature, not to ordinary literal file content.
  engine.reconfigure(resolveConfig({ ...defaults, restoreEdits: false, restoreLog: false }))
  assert.deepEqual(await wrapped.execute({ old_string: `appSerect: ${UNMAPPED}` }, {}), { old_string: `appSerect: ${UNMAPPED}` })
  assert.equal(calls, 1)
})

test('a placeholder is restorable only in a session that saw it', () => {
  const engine = enabledEngine()
  const placeholder = placeholderFrom(engine, 'session-a')
  assert.equal(engine.restoreEditArg(placeholder, 'session-a'), VALUE)
  assert.equal(engine.restoreEditArg(placeholder, 'session-b'), placeholder)
  assert.equal(engine.restoreEditArg(placeholder), VALUE)
  assert.equal(engine.values, 1)
  // Re-masking the same value reuses the same placeholder and does not add an entry.
  assert.equal(placeholderFrom(engine, 'session-a'), placeholder)
  assert.equal(engine.values, 1)
})

test('a successful restore adds a field-and-placeholder notice without showing the value', async () => {
  const engine = enabledEngine()
  const placeholder = placeholderFrom(engine)
  const original: EditToolDefinition = {
    name: 'edit',
    output: { schema: {}, render: () => [] },
    execute: async (args) => args,
  }
  const wrapped = wrapEditTool(original, (text, session) => engine.restoreEditArg(text, session), { enabled: () => engine.restoreEditsEnabled })
  const exec = { agent: { session: { id: 'session-a' } } }
  await wrapped.execute({ old_string: `appSerect: ${placeholder}`, new_string: 'marker: ok' }, exec)
  const blocks = wrapped.finalizeContent?.(exec, { content: [{ type: 'text', text: 'ok' }], isError: false })
  assert.ok(Array.isArray(blocks))
  assert.deepEqual(blocks[0], { type: 'text', text: 'ok' })
  const notice = blocks.map((block) => (block as { text?: string }).text ?? '').join('\n')
  assert.match(notice, /restored 1 placeholder before the edit/)
  assert.ok(notice.includes('edit.old_string: line 1, column 12'))
  assert.ok(notice.includes(placeholder))
  assert.ok(!notice.includes(VALUE))
})

test('a malformed placeholder-like string gets a notice without blocking the edit', async () => {
  const engine = enabledEngine()
  let calls = 0
  const original: EditToolDefinition = {
    name: 'edit',
    output: { schema: {}, render: () => [] },
    execute: async (args) => {
      calls++
      return args
    },
  }
  const wrapped = wrapEditTool(original, (text, session) => engine.restoreEditArg(text, session), { enabled: () => engine.restoreEditsEnabled })
  const exec = { agent: { session: { id: 'session-a' } } }
  await wrapped.execute({ old_string: 'DSH_REDACTED: truncated', new_string: 'x' }, exec)
  assert.equal(calls, 1)
  const blocks = wrapped.finalizeContent?.(exec, { content: [], isError: false })
  const notice = JSON.stringify(blocks)
  assert.match(notice, /placeholder-like text remains after restoration/)
  assert.match(notice, /edit\.old_string: line 1, column 1/)
})

test('a restored edit must stay inside the session workspace', async () => {
  const root = join(process.cwd(), 'workspace-root')
  let calls = 0
  const original: EditToolDefinition = {
    name: 'edit',
    output: { schema: {}, render: () => [] },
    execute: async (args) => {
      calls++
      return args
    },
  }
  const wrapped = wrapEditTool(original, (text) => text.replaceAll(UNMAPPED, VALUE), { workspace: () => root })
  await assert.rejects(
    wrapped.execute({ file_path: join(root, '..', 'outside.txt'), old_string: UNMAPPED, new_string: 'ok' }, {}),
    /outside the session workspace/,
  )
  assert.equal(calls, 0)
  await wrapped.execute({ file_path: join(root, 'inside.txt'), old_string: UNMAPPED, new_string: 'ok' }, {})
  assert.equal(calls, 1)
  // With no placeholder to restore, the wrapper leaves the host's own path policy alone.
  await wrapped.execute({ file_path: join(root, '..', 'outside.txt'), old_string: 'plain', new_string: 'ok' }, {})
  assert.equal(calls, 2)
})

test('installEditRestore registers only the local edit tools in an Agent scope and disposes them', async () => {
  const originals: EditToolDefinition[] = EDIT_TOOL_NAMES.map((name) => ({
    name,
    output: { schema: {}, render: () => [] },
    execute: async (args) => args,
  }))
  const globalRegistry: EditToolRegistry = {
    get: (name) => originals.find((tool) => tool.name === name),
    register: () => () => {},
  }
  const registered: EditToolDefinition[] = []
  let undone = 0
  const scoped: EditToolRegistry = {
    get: () => undefined,
    register: (tool) => {
      registered.push(tool)
      return () => { undone++ }
    },
  }
  const agent: EditAgent = { ctx: { get: (name) => name === 'tools' ? scoped : undefined } }
  const install = installEditRestore(globalRegistry, (text) => text.replaceAll('PLACEHOLDER', VALUE))
  install.wrap(agent)
  assert.deepEqual(registered.map((tool) => tool.name), [...EDIT_TOOL_NAMES])
  assert.deepEqual(await registered[0]!.execute({ old_string: 'PLACEHOLDER' }, {}), { old_string: VALUE })
  assert.deepEqual(await registered[1]!.execute({ content: 'PLACEHOLDER' }, {}), { content: VALUE })
  assert.deepEqual(await registered[2]!.execute({ input: 'PLACEHOLDER' }, {}), { input: VALUE })
  install.wrap(agent)
  assert.equal(registered.length, EDIT_TOOL_NAMES.length)
  install.dispose()
  assert.equal(undone, EDIT_TOOL_NAMES.length)
})

test('findPlaceholderFields finds placeholders in arbitrary tool arguments', () => {
  const found = findPlaceholderFields({ command: `echo ${UNMAPPED}`, nested: [null, { text: UNMAPPED }] })
  assert.deepEqual(found.map((issue) => issue.field), ['command', 'nested[1].text'])
  assert.ok(found.every((issue) => issue.placeholder === UNMAPPED))
})

test('an uncovered tool with a placeholder gets a localized ask naming the field', () => {
  const ask = uncoveredPlaceholderAsk('pwsh', { command: `echo ${UNMAPPED}` })
  assert.ok(ask)
  assert.match(ask.reason, /pwsh is not covered by restoreEdits/)
  assert.match(ask.displayReason.en, /tool pwsh is outside restoreEdits/)
  assert.match(ask.displayReason.zh, /工具 pwsh 不在 restoreEdits 的覆盖范围/)
  assert.ok(ask.displayReason.en.includes('command: line 1, column 6'))
  assert.ok(ask.displayReason.zh.includes(UNMAPPED))
  assert.equal(uncoveredPlaceholderAsk('pwsh', { command: 'echo plain' }), undefined)
})

test('an uncovered tool with sensitive-looking raw arguments also gets an ask', () => {
  const engine = enabledEngine()
  const issues = findSensitiveFields({ command: `echo appSerect: ${VALUE}`, safe: 'echo plain' }, (text) => engine.preview(text))
  assert.ok(issues.some((issue) => issue.field === 'command' && issue.kinds.includes('SECRET')))
  assert.ok(!issues.some((issue) => issue.field === 'safe'))
  const ask = uncoveredSensitiveAsk('pwsh', issues)
  assert.ok(ask)
  assert.match(ask.displayReason.en, /look sensitive/)
  assert.match(ask.displayReason.zh, /看起来敏感的数据/)
  assert.ok(!ask.displayReason.en.includes(VALUE))
})

test('the plugin wires the uncovered-tool ask into tools/pre-execute', async () => {
  const { restore } = tempStateHome('dpg-edit-ask-')
  const before = getGlobalDispatcher()
  const disposers: Array<() => void> = []
  let pre: ((exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn: () => () => void) => disposers.push(fn()),
    on: (event: string, listener: unknown) => {
      if (event === 'tools/pre-execute') pre = listener as typeof pre
    },
  }
  try {
    apply(ctx as never, { record: false, restoreEdits: true })
    assert.ok(pre)
    let nextCalled = false
    const decision = await pre({ name: 'pwsh', arguments: { command: `echo ${UNMAPPED}` } }, async () => {
      nextCalled = true
      return { kind: 'allow' }
    })
    assert.equal(nextCalled, false)
    assert.equal((decision as { kind?: string }).kind, 'ask')
    assert.match((decision as { displayReason: { en: string } }).displayReason.en, /command: line 1, column 6/)
    const allowed = await pre({ name: 'pwsh', arguments: { command: 'echo plain' } }, async () => ({ kind: 'allow' }))
    assert.equal((allowed as { kind?: string }).kind, 'allow')
    const rawAsk = await pre({ name: 'pwsh', arguments: { command: `echo appSerect: ${VALUE}` } }, async () => ({ kind: 'allow' }))
    assert.equal((rawAsk as { kind?: string }).kind, 'ask')
    assert.match((rawAsk as { displayReason: { en: string } }).displayReason.en, /look sensitive/)
  } finally {
    for (const dispose of disposers) dispose()
    restore()
    assert.equal(getGlobalDispatcher(), before)
  }
})

test('restoreEdits restores edit arguments without enabling reply restoration', () => {
  const engine = enabledEngine()
  const body = JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: `appSerect: ${VALUE}` }] })
  const exchange = engine.maskRequest(body, { host: 'api.invalid', path: '/v1/chat/completions', session: 's' })
  assert.ok(exchange)
  const placeholder = /appSerect: (⟦DSH_REDACTED:SECRET_[a-z2-7]{8}⟧)/.exec(exchange.text)?.[1]
  assert.ok(placeholder)
  assert.equal(exchange.restoring(), false)
  assert.equal(engine.restoreEditArg(`appSerect: ${placeholder}`), `appSerect: ${VALUE}`)
  engine.reconfigure(resolveConfig({ ...defaults, restoreEdits: false, restoreLog: false }))
  assert.equal(engine.restoreEditArg(`appSerect: ${placeholder}`), `appSerect: ${placeholder}`)
  exchange.finish()
})
