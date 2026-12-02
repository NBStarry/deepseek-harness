import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, AssistantMessageEvent, Context as PiContext, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import * as Retry from '@deepseek-ai/dsh-llm-retry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'

const sdkStream = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({ stream: sdkStream, streamSimple: sdkStream }),
}))

let context: Context | undefined

const restart = 'WebSocket closed 1012 Service Restart'

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant', content: [], api: 'openai-completions', provider: 'recovery-test', model: 'test-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: 0, ...overrides,
  }
}

function failure(stage: 'before' | 'text' | 'tool', errorMessage = restart): AssistantMessageEvent[] {
  const partial = stage === 'tool'
    ? assistant({ content: [{ type: 'toolCall', id: 'discarded', name: 'count', arguments: {} }] })
    : assistant()
  const chunks: AssistantMessageEvent[] = stage === 'before' ? [] : stage === 'text' ? [
    { type: 'text_start', contentIndex: 0, partial },
    { type: 'text_delta', contentIndex: 0, delta: 'discarded text', partial },
  ] : [
    { type: 'toolcall_start', contentIndex: 0, partial },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{"value":', partial },
  ]
  return [
    ...stage === 'before' ? [] : [{ type: 'start' as const, partial }],
    ...chunks,
    { type: 'error', reason: 'error', error: assistant({ stopReason: 'error', errorMessage }) },
  ]
}

function text(): AssistantMessageEvent[] {
  const partial = assistant()
  return [
    { type: 'start', partial },
    { type: 'text_start', contentIndex: 0, partial },
    { type: 'text_delta', contentIndex: 0, delta: 'recovered', partial },
    { type: 'text_end', contentIndex: 0, content: 'recovered', partial },
    { type: 'done', reason: 'stop', message: assistant({ content: [{ type: 'text', text: 'recovered' }] }) },
  ]
}

function tool(): AssistantMessageEvent[] {
  const call = { type: 'toolCall' as const, id: 'completed', name: 'count', arguments: {} }
  const partial = assistant({ content: [call] })
  return [
    { type: 'start', partial },
    { type: 'toolcall_start', contentIndex: 0, partial },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial },
    { type: 'toolcall_end', contentIndex: 0, toolCall: call, partial },
    { type: 'done', reason: 'toolUse', message: assistant({ content: [call], stopReason: 'toolUse' }) },
  ]
}

async function load() {
  const ctx = new Context()
  context = ctx
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Retry)
  ctx.effect(() => ctx.llm.registerAdapter(['recovery-test'], new PiAiAdapter({
    profiles: () => resolveProfiles({ 'recovery-test': {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'test-model' }],
      retryPolicy: { mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
    } }),
    resolveApiKey: () => Promise.resolve('fixture-key'),
    auth: memoryAuth(),
  })))
  const loop = await mountAgentLoopTestHarness(ctx)
  return { ctx, loop }
}

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  sdkStream.mockReset()
})

async function run(scripts: AssistantMessageEvent[][], cancel = false) {
  const requests: PiContext[] = []
  sdkStream.mockImplementation((_model: Model<'openai-completions'>, request: PiContext, options: SimpleStreamOptions) => {
    requests.push(structuredClone(request))
    expect(options.maxRetries).toBe(0)
    const events = scripts[requests.length - 1]
    if (events === undefined) throw new Error('unexpected SDK request')
    return (async function* () { yield* events })()
  })
  const { ctx, loop } = await load()
  let executions = 0
  ctx.effect(() => ctx.tools.register(defineContentToolFixture({
    name: 'count', description: 'Count executions', parameters: {},
    async execute() { executions++; return [{ type: 'text', text: 'counted' }] },
  })))
  const agent = await loop.create(brandString<SessionId>('websocket-recovery'), { provider: 'recovery-test', model: 'test-model' })
  if (cancel) ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'llm/retry') agent.cancel({ kind: 'user' })
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  return { agent, requests, executions }
}

describe('WebSocket restart recovery through the agent loop', () => {
  it.each(['before', 'text', 'tool'] as const)('retries a restart during %s without committing failed output', { timeout: 60_000 }, async (stage) => {
    const { agent, requests, executions } = await run([failure(stage), text()])
    const events = agent.session.snapshotEvents()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    expect(events.filter(event => event.type === 'step/start').map(event => [event.data.turn, event.data.step])).toEqual([[1, 1]])
    expect(events.filter(event => event.type === 'llm/retry').map(event => event.data.failure.code)).toEqual(['TRANSPORT'])
    const attempt = events.find(event => event.type === 'assistant/attempt')
    const retry = events.find(event => event.type === 'llm/retry')
    expect(attempt).toBeDefined()
    expect(attempt?.seq).toBeLessThan(retry?.seq ?? 0)
    expect(events.filter(event => event.type === 'assistant/message').map(event => [event.data.turn, event.data.step])).toEqual([[1, 1]])
    if (attempt?.type === 'assistant/attempt' && stage !== 'before') {
      expect(expandAssistantStream(attempt.data.stream).map(member => member.chunk)).toContainEqual(stage === 'text'
        ? { type: 'text-delta', index: 0, text: 'discarded text' }
        : { type: 'tool-call-delta', index: 0, id: 'discarded', name: 'count', argumentsDelta: '{"value":' })
    }
    expect(events.some(event => event.type === 'tool/call')).toBe(false)
    expect(executions).toBe(0)
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'recovered' }] })
    expect(JSON.stringify(agent.session.deriveMessages())).not.toContain('discarded')
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })

  it('does not rerun a completed tool when the following step restarts', { timeout: 60_000 }, async () => {
    const { agent, requests, executions } = await run([tool(), failure('tool'), text()])
    const events = agent.session.snapshotEvents()
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual(requests[1])
    expect(JSON.stringify(requests[2])).not.toContain('discarded')
    expect(requests[1]?.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'completed')).toBe(true)
    expect(executions).toBe(1)
    expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/start').map(event => [event.data.turn, event.data.step])).toEqual([[1, 1], [1, 2]])
    expect(events.filter(event => event.type === 'llm/retry').map(event => [event.data.turn, event.data.step, event.data.failure.code])).toEqual([[1, 2, 'TRANSPORT']])
    expect(JSON.stringify(agent.session.deriveMessages())).not.toContain('discarded')
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'recovered' }] })
  })

  it('stops when cancellation wins during retry backoff', { timeout: 60_000 }, async () => {
    const { agent, requests, executions } = await run([failure('text')], true)
    const events = agent.session.snapshotEvents()
    expect(requests).toHaveLength(1)
    expect(executions).toBe(0)
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(1)
    expect(events.some(event => event.type === 'llm/retry-started' || event.type === 'assistant/message' || event.type === 'tool/call')).toBe(false)
    expect(JSON.stringify(agent.session.deriveMessages())).not.toContain('discarded')
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  })

  it.each([
    ['exhausted', [failure('before'), failure('before'), failure('before')], 3, 2, 'TRANSPORT'],
    ['permanent', [failure('before', '401 unauthorized')], 1, 0, 'AUTH'],
  ] as const)('stops on %s errors', { timeout: 60_000 }, async (_label, scripts, calls, retries, code) => {
    const { agent, requests, executions } = await run([...scripts])
    const events = agent.session.snapshotEvents()
    expect(requests).toHaveLength(calls)
    expect(executions).toBe(0)
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(retries)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.some(event => event.type === 'assistant/message' || event.type === 'tool/call')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code } } } })
  })
})
