import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { defaults, resolveConfig } from '../src/config.ts'
import {
  EDIT_TOOL_NAMES,
  installEditRestore,
  restoreEditArgs,
  wrapEditTool,
  type EditAgent,
  type EditToolDefinition,
  type EditToolRegistry,
} from '../src/edit-restore.ts'
import { PrivacyEngine } from '../src/engine.ts'

const VALUE = 'Kx9' + '$Pq2' + '@Rt6' + '*Vw4' + '#Zb8'
const UNMAPPED = '⟦DSH_REDACTED:SECRET_aaaaaaaa⟧'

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

test('a wrapped edit tool refuses an unresolved placeholder before calling the original', async () => {
  const engine = new PrivacyEngine(randomBytes(32), resolveConfig({ ...defaults, restoreEdits: true, restoreLog: false }))
  let calls = 0
  const original: EditToolDefinition = {
    name: 'edit',
    output: { schema: {}, render: () => [] },
    execute: async (args) => {
      calls++
      return args
    },
  }
  const wrapped = wrapEditTool(original, (text) => engine.restoreEditArg(text))
  await assert.rejects(
    wrapped.execute({ file_path: 'probe.txt', old_string: `appSerect: ${UNMAPPED}`, new_string: 'marker: ok' }, {}),
    /local file edit stopped because 1 placeholder could not be restored; no file was changed/,
  )
  assert.equal(calls, 0)
  // Turning restoreEdits off restores the old pass-through behavior; the guard
  // belongs to the restore feature, not to ordinary literal file content.
  engine.reconfigure(resolveConfig({ ...defaults, restoreEdits: false, restoreLog: false }))
  assert.deepEqual(await wrapped.execute({ old_string: `appSerect: ${UNMAPPED}` }, {}), { old_string: `appSerect: ${UNMAPPED}` })
  assert.equal(calls, 1)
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

test('restoreEdits restores edit arguments without enabling reply restoration', () => {
  const config = resolveConfig({ ...defaults, restoreEdits: true, restoreLog: false })
  const engine = new PrivacyEngine(randomBytes(32), config)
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
