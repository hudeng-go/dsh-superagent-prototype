import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

/** The host's own model selection, the baseline the role model must not replace after its first request. */
type HostSelection = { current: ModelSelection; assembled: ModelSelection | undefined }
function installHostSelection(ctx: Context, host: HostSelection) {
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const selected = host.current
    const assembled = await next()
    host.assembled = selected
    return { ...assembled, variables: { ...assembled.variables, provider: selected.provider, model: selected.model } }
  })
  ctx.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    const selected = host.assembled
    if (selected === undefined) return resolved
    const { reasoningEffort: _inheritedEffort, ...rest } = resolved
    return { ...rest, provider: selected.provider, model: selected.model,
      ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort } }
  })
}

type FakeSession = {
  id: ReturnType<typeof SessionId>
  requestHeader: () => { config: ModelSelection } | undefined
  snapshotEvents: () => { type: string; data: unknown }[]
  append: (type: string, data: Record<string, unknown>) => { type: string; data: unknown }
}
/** A minimal Session implementing the methods `initializeRoleModel` reads and the test records. */
function fakeSession(): FakeSession {
  const events: { type: string; data: unknown }[] = []
  let header: { config: ModelSelection } | undefined
  const session: FakeSession = {
    id: SessionId('role-model'),
    requestHeader: () => header,
    snapshotEvents: () => events,
    append: (type, data) => {
      const appended = { type, data }
      events.push(appended)
      if (type === 'request/header') header = data.header as { config: ModelSelection }
      return appended
    },
  }
  return session
}

async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  ctx.reflect.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async (value: { provider: string; model: string }) => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = fakeSession()
  const agent = { ctx, session } as unknown as Agent
  const host: HostSelection = { get current() { return session.requestHeader()?.config
    ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }
  installHostSelection(ctx, host)
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ provider: 'seed', model: 'seed' }))
  const record = (selection: ModelSelection) => {
    const appended = session.append('request/header', { header: { config: selection }, reason: 'initial' })
    const emit = ctx.emit as unknown as (name: string, ...args: unknown[]) => void
    emit('session/event', session, appended)
  }
  return { ctx, agent, session, host, resolve, flush, request, record }
}

it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, session, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})

it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, session, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})

it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, session, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
