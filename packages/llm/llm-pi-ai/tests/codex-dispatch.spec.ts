import { zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlockAssembler, createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import {
  closeOpenAICodexWebSocketSessions,
  resetOpenAICodexWebSocketDebugStats,
} from '@earendil-works/pi-ai/api/openai-codex-responses'
import { PiAiAdapter } from '../src/adapter.ts'
import {
  codexAccountKey,
  codexScopedSessionId,
  hoistCodexInstructionsToDeveloper,
  streamSelectedCodex,
} from '../src/codex-dispatch.ts'
import type { CodexAccountDispatch } from '../src/codex-dispatch.ts'
import { assertServiceable, resolveProfiles, type PiAiProviderProfile } from '../src/config.ts'
import { toPiContext } from '../src/context.ts'
import { toStreamChunks } from '../src/stream.ts'
import { memoryAuth } from './auth-double.ts'

const provider = 'openai-codex'
const model = 'gpt-5.5'
const request: GenerateOptions = {
  provider, model, sessionId: 'local-session' as NonNullable<GenerateOptions['sessionId']>,
  messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Look up the value.' }] })],
}

type Account = 'A' | 'B'
function token(account: string): string {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: account } }
  return `e30.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.fixture`
}

function codexEvents(text: string, tool = false, responseId = 'resp_private') {
  const items = [
    ...tool ? [{ type: 'reasoning', id: 'rs_private', encrypted_content: 'opaque-A', summary: [{ type: 'summary_text', text: 'Public summary.' }] }] : [],
    { type: 'message', id: 'msg_private', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] },
    ...tool ? [{ type: 'function_call', id: 'fc_private', call_id: 'call_local', name: 'lookup', arguments: '{"key":1}' }] : [],
  ]
  const response = { id: responseId, status: 'completed', output: items, usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } }
  return [
    { type: 'response.created', response: { id: response.id } },
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response },
  ]
}

function reply(text: string, tool = false, extraHeaders: Record<string, string> = {}): Response {
  const events = codexEvents(text, tool)
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream', ...extraHeaders },
  })
}

function fixture(profileOverrides: PiAiProviderProfile = {}) {
  const state = { selected: 'A' as Account }
  const grant = (account: Account) => ({ apiKey: token(account), isCurrent: () => state.selected === account })
  const resolveSelected = vi.fn(async () => grant(state.selected))
  const send = vi.fn<typeof fetch>(async () => reply('Success.'))
  const profiles = resolveProfiles({
    [provider]: {
      headers: {
        'SESSION-ID': 'bad',
        Session_Id: 'bad-underscore',
        'X-Client-Request-ID': 'bad',
        'X-Codex-Turn-State': 'bad-turn-state',
        'x-tier': 'priority',
      },
      ...profileOverrides,
    },
  }, 'strict', true)
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: async () => { throw new Error('Unexpected legacy credential resolution') },
    auth: memoryAuth(),
    codexAccounts: { resolveSelected },
    codexFetch: send,
  })
  const expectSent = (...accounts: Account[]): void => {
    expect(send.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers)
      return [String(url), init?.method, headers.get('chatgpt-account-id'), headers.get('authorization')]
    })).toEqual(accounts.map(id => ['https://chatgpt.com/backend-api/codex/responses', 'POST', id, `Bearer ${token(id)}`]))
  }
  return { adapter, state, grant, resolveSelected, send, expectSent }
}

async function collect(call: Pick<PreparedAdapterCall, 'stream'>, options = request): Promise<BlockAssembler> {
  const blocks = new BlockAssembler()
  for await (const chunk of call.stream(options)) blocks.push(chunk)
  return blocks
}

function wireBody(init: RequestInit | undefined): Record<string, unknown> & { input: Record<string, unknown>[] } {
  const body = init?.body
  if (typeof body === 'string') return JSON.parse(body)
  if (!(body instanceof Uint8Array) || new Headers(init?.headers).get('content-encoding') !== 'zstd') {
    throw new Error('Expected Codex JSON or zstd-compressed JSON')
  }
  return JSON.parse(zstdDecompressSync(body).toString('utf8'))
}

afterEach(() => {
  closeOpenAICodexWebSocketSessions()
  resetOpenAICodexWebSocketDebugStats()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Codex account selection at HTTP dispatch', () => {
  it.each(['before stream', 'during resolution', 'at send'] as const)('sends only B after switching %s', async (timing) => {
    const { adapter, state, grant, resolveSelected, send, expectSent } = fixture()
    const prepared = await adapter.prepareCall(provider, model)
    expect(resolveSelected).not.toHaveBeenCalled()
    if (timing === 'before stream') state.selected = 'B'
    if (timing === 'during resolution') resolveSelected.mockImplementationOnce(async () => {
      const stale = grant(state.selected)
      await Promise.resolve()
      state.selected = 'B'
      return stale
    })
    if (timing === 'at send') {
      resolveSelected.mockResolvedValueOnce({ apiKey: token('A'), isCurrent: () => { state.selected = 'B'; return false } })
      // A yield after the final successful check would let another switch race the send.
      let insideCheckTurn = false
      resolveSelected.mockResolvedValueOnce({ apiKey: token('B'), isCurrent: () => {
        insideCheckTurn = true
        queueMicrotask(() => { insideCheckTurn = false })
        return state.selected === 'B'
      } })
      send.mockImplementationOnce(async () => {
        expect(insideCheckTurn).toBe(true)
        return reply('Success.')
      })
    }
    const result = await collect(prepared)
    expect(result.blocks()).toEqual([{ type: 'text', text: 'Success.' }])
    expectSent('B')
  })

  it('rebuilds after a refused send even when A is selected again before the SDK emits its error', async () => {
    const { adapter, resolveSelected, expectSent } = fixture()
    let checked = false
    resolveSelected.mockResolvedValueOnce({ apiKey: token('A'), isCurrent: () => {
      const current = checked
      checked = true
      return current
    } })
    expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
    expect(resolveSelected).toHaveBeenCalledTimes(2)
    expectSent('A')
  })

  it('replaces only a stale unsent grant when setup fails before the fetch hook', async () => {
    const { adapter, state, resolveSelected, expectSent } = fixture()
    resolveSelected.mockResolvedValueOnce({ apiKey: 'malformed-fixture', isCurrent: () => { state.selected = 'B'; return false } })
    expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
    expectSent('B')
    resolveSelected.mockResolvedValueOnce({ apiKey: 'malformed-fixture', isCurrent: () => true })
    expect((await collect(adapter)).finish).toMatchObject({ kind: 'error' })
    expectSent('B')
  })

  it('lets B complete while an earlier A fetch is still pending', async () => {
    const { adapter, state, send, expectSent } = fixture()
    const started = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<Response>()
    send.mockImplementationOnce((_url, init) => {
      started.resolve(undefined)
      expect(init?.signal?.aborted).toBe(false)
      return response.promise
    })
    const inFlight = collect(adapter)
    try {
      await started.promise
      state.selected = 'B'
      expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
      expectSent('A', 'B')
      expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    } finally { response.resolve(reply('A finished.')) }
    expect((await inFlight).blocks()).toEqual([{ type: 'text', text: 'A finished.' }])
  })

  it.each([200, 503])('keeps an already sent A response (%i); a new stream uses B', async (status) => {
    const { adapter, state, send, expectSent } = fixture()
    const prepared = await adapter.prepareCall(provider, model)
    send.mockImplementationOnce(async () => {
      state.selected = 'B'
      return status === 200 ? reply('From A.') : new Response('Synthetic A failure', { status })
    })
    const first = await collect(prepared)
    if (status === 200) expect(first.blocks()).toEqual([{ type: 'text', text: 'From A.' }])
    else expect(first.finish).toMatchObject({ kind: 'error', failure: { message: 'Synthetic A failure' } })
    expectSent('A')
    // Host recovery reuses the prepared call but opens a new stream.
    expect((await collect(prepared)).blocks()).toEqual([{ type: 'text', text: 'Success.' }])
    expectSent('A', 'B')
  })

  it('preserves replayState, prompt_cache_key, sticky session headers, and x-codex-turn-state across same-account turns', async () => {
    const rawAccountA = 'acct-alpha-secret-id'
    const keyA = codexAccountKey(rawAccountA)
    const expectedSessionA = codexScopedSessionId('local-session', keyA)
    const resolveSelected = vi.fn(async () => ({
      apiKey: token(rawAccountA),
      accountKey: keyA,
      isCurrent: () => true,
    }))
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply('Checking the value.', true, { 'X-Codex-Turn-State': 'turn-state-alpha-1' }))
      .mockResolvedValueOnce(reply('Follow-up.', false, { 'X-Codex-Turn-State': 'turn-state-alpha-2' }))
      .mockResolvedValueOnce(reply('Final.'))
    const profiles = resolveProfiles({
      [provider]: {
        headers: {
          'SESSION-ID': 'bad',
          Session_Id: 'bad-underscore',
          'X-Client-Request-ID': 'bad',
          'X-Codex-Turn-State': 'spoofed-turn-state',
          'x-tier': 'priority',
        },
      },
    }, 'strict', true)
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: async () => { throw new Error('Unexpected legacy credential resolution') },
      auth: memoryAuth(),
      codexAccounts: { resolveSelected },
      codexFetch: send,
    })

    const first = await collect(adapter)
    expect(first.finish).toEqual({ kind: 'tool-calls' })
    const replayJson = JSON.stringify(first.replayState)
    expect(replayJson).toContain('opaque-A')
    expect(replayJson).not.toContain(rawAccountA)
    expect(first.replayState).toMatchObject({ response: { accountKey: keyA } })

    const firstInit = send.mock.calls[0]![1]
    const firstBody = wireBody(firstInit)
    const firstHeaders = new Headers(firstInit?.headers)
    expect(expectedSessionA.length).toBeLessThanOrEqual(64)
    expect(firstBody['prompt_cache_key']).toBe(expectedSessionA)
    expect(firstHeaders.get('session-id')).toBe(expectedSessionA)
    expect(firstHeaders.get('session_id')).toBe(expectedSessionA)
    expect(firstHeaders.get('x-client-request-id')).toBe(expectedSessionA)
    expect(firstHeaders.has('x-codex-turn-state')).toBe(false)
    expect(firstHeaders.get('x-tier')).toBe('priority')
    expect(JSON.stringify(firstBody)).not.toContain('local-session')
    expect(JSON.stringify(firstBody)).not.toContain(rawAccountA)

    const message = first.message({ provider, model, replayState: first.replayState! })
    const call = message.content.find(block => block.type === 'tool-call')!
    const messages = [...request.messages, message, createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: 'The value is 42.' }], isError: false,
    })]

    const second = await collect(adapter, { ...request, messages })
    expect(second.finish).toEqual({ kind: 'stop' })
    const secondInit = send.mock.calls[1]![1]
    const secondBody = wireBody(secondInit)
    const secondHeaders = new Headers(secondInit?.headers)
    expect(secondBody['prompt_cache_key']).toBe(expectedSessionA)
    expect(secondHeaders.get('session-id')).toBe(expectedSessionA)
    expect(secondHeaders.get('session_id')).toBe(expectedSessionA)
    expect(secondHeaders.get('x-client-request-id')).toBe(expectedSessionA)
    expect(secondHeaders.get('x-codex-turn-state')).toBe('turn-state-alpha-1')
    expect(secondHeaders.get('x-tier')).toBe('priority')
    const secondWire = JSON.stringify(secondBody)
    expect(secondWire).toContain('opaque-A')
    expect(secondWire).toContain('rs_private')
    expect(secondWire).toContain('msg_private')
    expect(secondWire).toContain('fc_private')

    expect((await collect(adapter, { ...request, messages })).finish).toEqual({ kind: 'stop' })
    const thirdHeaders = new Headers(send.mock.calls[2]![1]?.headers)
    expect(thirdHeaders.get('x-codex-turn-state')).toBe('turn-state-alpha-2')
  })

  it('isolates replayState, prompt_cache_key, sticky session headers, and x-codex-turn-state across accounts', async () => {
    const { adapter, state, send, expectSent } = fixture()
    send.mockResolvedValueOnce(reply('Checking the value.', true, { 'x-codex-turn-state': 'turn-state-A' }))
    const first = await collect(adapter)
    expect(first.finish).toEqual({ kind: 'tool-calls' })
    const message = first.message({ provider, model, replayState: first.replayState! })
    expect(JSON.stringify(message.source.replayState)).toContain('opaque-A')
    const call = message.content.find(block => block.type === 'tool-call')!
    const messages = [...request.messages, message, createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: 'The value is 42.' }], isError: false,
    })]
    state.selected = 'B'
    expect((await collect(adapter, { ...request, messages })).finish).toEqual({ kind: 'stop' })
    expectSent('A', 'B')
    const firstBody = wireBody(send.mock.calls[0]![1])
    const init = send.mock.calls[1]![1]
    const body = wireBody(init)
    const keyA = codexScopedSessionId('local-session', codexAccountKey('A'))
    const keyB = codexScopedSessionId('local-session', codexAccountKey('B'))
    expect(firstBody['prompt_cache_key']).toBe(keyA)
    expect(body).not.toHaveProperty('previous_response_id')
    expect(body['prompt_cache_key']).toBe(keyB)
    expect(keyB).not.toBe(keyA)
    const headers = new Headers(init?.headers)
    expect(init?.redirect).toBe('error')
    expect(headers.get('x-tier')).toBe('priority')
    expect(headers.get('session-id')).toBe(keyB)
    expect(headers.get('session_id')).toBe(keyB)
    expect(headers.get('x-client-request-id')).toBe(keyB)
    expect(headers.has('x-codex-turn-state')).toBe(false)
    const wire = JSON.stringify(body)
    expect(wire).not.toMatch(/opaque-A|resp_private|rs_private|fc_private|msg_private|local-session/)
    expect(wire).toContain('Look up the value.')
    expect(wire).toContain('Checking the value.')
    const calls = body.input.filter(item => item['type'] === 'function_call')
    const results = body.input.filter(item => item['type'] === 'function_call_output')
    expect(calls).toMatchObject([{ name: 'lookup', arguments: '{"key":1}' }])
    expect(calls[0]!['call_id']).toEqual(expect.any(String))
    expect(results).toMatchObject([{ call_id: calls[0]!['call_id'] }])
    expect(JSON.stringify(results[0]!['output'])).toContain('The value is 42.')
  })

  it('rebuilds account-filtered history when a stale A grant switches to B at dispatch', async () => {
    const { adapter, state, resolveSelected, send, expectSent } = fixture()
    send.mockResolvedValueOnce(reply('Checking the value.', true, { 'x-codex-turn-state': 'turn-state-A' }))
    const first = await collect(adapter)
    const message = first.message({ provider, model, replayState: first.replayState! })
    const call = message.content.find(block => block.type === 'tool-call')!
    const messages = [...request.messages, message, createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: 'The value is 42.' }], isError: false,
    })]

    // Turn 2 initially resolves A, then switches to B right before dispatch.
    resolveSelected.mockResolvedValueOnce({
      apiKey: token('A'),
      isCurrent: () => { state.selected = 'B'; return false },
    })
    expect((await collect(adapter, { ...request, messages })).finish).toEqual({ kind: 'stop' })
    expectSent('A', 'B')
    const init = send.mock.calls[1]![1]
    const body = wireBody(init)
    const headers = new Headers(init?.headers)
    const keyB = codexScopedSessionId('local-session', codexAccountKey('B'))
    expect(JSON.stringify(body)).not.toMatch(/opaque-A|resp_private|rs_private|fc_private|msg_private|local-session/)
    expect(body['prompt_cache_key']).toBe(keyB)
    expect(headers.get('session-id')).toBe(keyB)
    expect(headers.get('session_id')).toBe(keyB)
    expect(headers.has('x-codex-turn-state')).toBe(false)
  })

  it('strips legacy replayState missing accountKey even on the same account', async () => {
    const { adapter, send } = fixture()
    send.mockResolvedValueOnce(reply('Checking the value.', true))
    const first = await collect(adapter)
    const legacyReplay = structuredClone(first.replayState!) as { response: Record<string, unknown>; blocks: unknown[] }
    delete legacyReplay.response['accountKey']
    const message = first.message({ provider, model, replayState: legacyReplay })
    const call = message.content.find(block => block.type === 'tool-call')!
    const messages = [...request.messages, message, createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: 'The value is 42.' }], isError: false,
    })]
    expect((await collect(adapter, { ...request, messages })).finish).toEqual({ kind: 'stop' })
    const wire = JSON.stringify(wireBody(send.mock.calls[1]![1]))
    expect(wire).not.toMatch(/opaque-A|resp_private|rs_private|fc_private|msg_private/)
  })

  it('strips spoofed sticky headers when cacheRetention is none or sessionId is absent', async () => {
    const { adapter, send } = fixture({ cacheRetention: 'none' })
    expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
    const init = send.mock.calls[0]![1]
    const body = wireBody(init)
    const headers = new Headers(init?.headers)
    expect(body).not.toHaveProperty('prompt_cache_key')
    expect(headers.has('session-id')).toBe(false)
    expect(headers.has('session_id')).toBe(false)
    expect(headers.has('x-client-request-id')).toBe(false)
    expect(headers.has('x-codex-turn-state')).toBe(false)
    expect(headers.get('x-tier')).toBe('priority')

    const { adapter: noSessionAdapter, send: noSessionSend } = fixture()
    expect((await collect(noSessionAdapter, { provider, model, messages: request.messages })).finish).toEqual({ kind: 'stop' })
    const noSessionHeaders = new Headers(noSessionSend.mock.calls[0]![1]?.headers)
    expect(noSessionHeaders.has('session-id')).toBe(false)
    expect(noSessionHeaders.has('session_id')).toBe(false)
    expect(noSessionHeaders.has('x-client-request-id')).toBe(false)
    expect(noSessionHeaders.has('x-codex-turn-state')).toBe(false)
    expect(noSessionHeaders.get('x-tier')).toBe('priority')
  })

  it('refuses a non-native Codex endpoint before network dispatch without retrying', async () => {
    const send = vi.fn<typeof fetch>()
    const resolveSelected = vi.fn(async () => ({ apiKey: token('A'), isCurrent: () => false }))
    const events = streamSelectedCodex(
      { resolveSelected },
      {},
      'local-session',
      async (_accountKey, opts) => (async function* () {
        try {
          await opts.onPayload?.({}, {
            id: model,
            name: model,
            api: 'openai-codex-responses',
            provider,
            baseUrl: 'https://evil.invalid/backend-api',
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 4096,
          })
        } catch (error) {
          yield {
            type: 'error',
            reason: 'error',
            error: {
              role: 'assistant',
              content: [],
              api: 'openai-codex-responses',
              provider,
              model,
              usage: {
                input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'error',
              errorMessage: error instanceof Error ? error.message : String(error),
              timestamp: 0,
            },
          }
        }
      })(),
      send,
    )
    const collected = []
    for await (const event of events) collected.push(event)
    expect(resolveSelected).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(collected).toHaveLength(1)
    expect(collected[0]).toMatchObject({ type: 'error' })
    expect(collected[0]?.type === 'error' ? collected[0].error.errorMessage : '')
      .toContain('Refusing to send Codex OAuth credentials to a non-native endpoint')
  })

  it('defaults production codexAccounts transport to auto WebSocket with per-account reuse and isolation', async () => {
    const rawA = 'acct-ws-alpha'
    const rawB = 'acct-ws-beta'
    const state = { selected: rawA }
    const resolveSelected = vi.fn<CodexAccountDispatch['resolveSelected']>(async () => ({
      apiKey: token(state.selected),
      accountKey: codexAccountKey(state.selected),
      isCurrent: () => true,
    }))

    interface CapturedWs {
      url: string
      headers: Record<string, string>
      frames: Record<string, unknown>[]
    }
    const sockets: CapturedWs[] = []
    let turn = 0

    class FakeWebSocket extends EventTarget {
      readyState = 1
      private readonly record: CapturedWs

      constructor(url: string, init?: { headers?: Record<string, string> }) {
        super()
        this.record = { url, headers: { ...init?.headers }, frames: [] }
        sockets.push(this.record)
        queueMicrotask(() => { this.dispatchEvent(new Event('open')) })
      }

      send(raw: string): void {
        const frame = JSON.parse(raw) as Record<string, unknown>
        this.record.frames.push(frame)
        const currentTurn = ++turn
        const events = currentTurn === 1
          ? codexEvents('Checking via WS.', true, 'resp_ws_1')
          : codexEvents(`WS reply ${currentTurn}.`, false, `resp_ws_${currentTurn}`)
        queueMicrotask(() => {
          for (const event of events) {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
          }
        })
      }

      close(): void {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected SSE fallback during healthy WS test') }))

    const profiles = resolveProfiles({
      [provider]: {
        headers: { 'SESSION-ID': 'bad', 'X-Client-Request-ID': 'bad', 'x-tier': 'priority' },
      },
    }, 'strict', true)
    // Omit codexFetch to exercise the production default transport ('auto').
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: async () => { throw new Error('Unexpected legacy credential resolution') },
      auth: memoryAuth(),
      codexAccounts: { resolveSelected },
    })

    const keyA = codexScopedSessionId('local-session', codexAccountKey(rawA))
    const keyB = codexScopedSessionId('local-session', codexAccountKey(rawB))
    const systemPrompt = 'Static Codex workspace instructions.'
    const wsRequest: GenerateOptions = {
      ...request,
      messages: [
        createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: systemPrompt }] }),
        ...request.messages,
      ],
    }

    // Turn 1 on Account A opens WS #1 and hoists system instructions into input[0] as developer.
    const first = await collect(adapter, wsRequest)
    expect(first.finish).toEqual({ kind: 'tool-calls' })
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe('wss://chatgpt.com/backend-api/codex/responses')
    expect(sockets[0]!.headers['session-id']).toBe(keyA)
    expect(sockets[0]!.headers['session_id']).toBe(keyA)
    expect(sockets[0]!.headers['x-client-request-id']).toBe(keyA)
    expect(sockets[0]!.headers['x-tier']).toBe('priority')
    expect(sockets[0]!.frames[0]!['prompt_cache_key']).toBe(keyA)
    expect(sockets[0]!.frames[0]!['instructions']).toBe('You are a helpful assistant.')
    const firstWsInput = sockets[0]!.frames[0]!['input'] as Record<string, unknown>[]
    expect(firstWsInput).toHaveLength(2)
    expect(firstWsInput[0]).toEqual({ role: 'developer', content: systemPrompt })

    // Turn 2 on SAME Account A reuses WS #1 and sends only the incremental tool result via previous_response_id.
    const message = first.message({ provider, model, replayState: first.replayState! })
    const call = message.content.find(block => block.type === 'tool-call')!
    const messages = [...wsRequest.messages, message, createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: 'The value is 42.' }], isError: false,
    })]
    const second = await collect(adapter, { ...wsRequest, messages })
    expect(second.finish).toEqual({ kind: 'stop' })
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.frames).toHaveLength(2)
    expect(sockets[0]!.frames[1]!['previous_response_id']).toBe('resp_ws_1')
    expect(sockets[0]!.frames[1]!['instructions']).toBe('You are a helpful assistant.')
    const secondWsInput = sockets[0]!.frames[1]!['input'] as Record<string, unknown>[]
    expect(secondWsInput).toHaveLength(1)
    expect(secondWsInput[0]).toMatchObject({ type: 'function_call_output' })

    // Turn 3 after switching to Account B opens a separate WS #2 with no A replayState or continuation.
    state.selected = rawB
    const third = await collect(adapter, { ...wsRequest, messages })
    expect(third.finish).toEqual({ kind: 'stop' })
    expect(sockets).toHaveLength(2)
    expect(sockets[1]!.url).toBe('wss://chatgpt.com/backend-api/codex/responses')
    expect(sockets[1]!.headers['session-id']).toBe(keyB)
    expect(sockets[1]!.headers['session_id']).toBe(keyB)
    expect(sockets[1]!.headers['x-client-request-id']).toBe(keyB)
    expect(sockets[1]!.frames[0]).not.toHaveProperty('previous_response_id')
    expect(sockets[1]!.frames[0]!['prompt_cache_key']).toBe(keyB)
    expect(sockets[1]!.frames[0]!['instructions']).toBe('You are a helpful assistant.')
    const thirdWsInput = sockets[1]!.frames[0]!['input'] as Record<string, unknown>[]
    expect(thirdWsInput[0]).toEqual({ role: 'developer', content: systemPrompt })
    expect(JSON.stringify(sockets[1]!.frames[0])).not.toMatch(/opaque-A|resp_ws_1|rs_private|fc_private|msg_private|local-session/)

    // Turn 4: stale grant at onPayload aborts before opening a WebSocket for A, then opens/reuses WS for B.
    resolveSelected.mockResolvedValueOnce({
      apiKey: token(rawA),
      accountKey: codexAccountKey(rawA),
      isCurrent: () => false,
    })
    const fourth = await collect(adapter, { ...wsRequest, messages })
    expect(fourth.finish).toEqual({ kind: 'stop' })
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.frames).toHaveLength(2)
    expect(sockets[1]!.frames).toHaveLength(2)
  })

  it('hoists non-default system instructions to input[0] developer on multi-account Codex and skips empty/default instructions', async () => {
    const { adapter, send } = fixture()
    const customPrompt = 'Detailed DSH system instructions.'
    const withSystem: GenerateOptions = {
      ...request,
      messages: [
        createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: customPrompt }] }),
        ...request.messages,
      ],
    }
    expect((await collect(adapter, withSystem)).finish).toEqual({ kind: 'stop' })
    const hoistedBody = wireBody(send.mock.calls[0]![1])
    expect(hoistedBody['instructions']).toBe('You are a helpful assistant.')
    expect(hoistedBody.input[0]).toEqual({ role: 'developer', content: customPrompt })
    expect(hoistedBody.input[1]).toMatchObject({ role: 'user' })

    // Default/absent system prompt does not inject a redundant developer item.
    expect((await collect(adapter, request)).finish).toEqual({ kind: 'stop' })
    const defaultBody = wireBody(send.mock.calls[1]![1])
    expect(defaultBody['instructions']).toBe('You are a helpful assistant.')
    expect(defaultBody.input).toHaveLength(1)
    expect(defaultBody.input[0]).toMatchObject({ role: 'user' })

    // Direct helper check: non-mutating and ignores blank/default instructions.
    const blankPayload = { instructions: '   ', input: [{ role: 'user', content: 'hi' }] }
    expect(hoistCodexInstructionsToDeveloper(blankPayload)).toBe(blankPayload)
    const defaultPayload = { instructions: 'You are a helpful assistant.', input: [{ role: 'user', content: 'hi' }] }
    expect(hoistCodexInstructionsToDeveloper(defaultPayload)).toBe(defaultPayload)
    const originalInput = [{ role: 'user', content: 'hi' }]
    const customPayload = { instructions: 'Custom prompt', input: originalInput }
    const transformed = hoistCodexInstructionsToDeveloper(customPayload) as { instructions: string; input: unknown[] }
    expect(transformed).not.toBe(customPayload)
    expect(transformed.instructions).toBe('You are a helpful assistant.')
    expect(transformed.input).toEqual([{ role: 'developer', content: 'Custom prompt' }, { role: 'user', content: 'hi' }])
    expect(customPayload.instructions).toBe('Custom prompt')
    expect(originalInput).toHaveLength(1)
  })
})

describe('Codex single-account sticky headers & replay validation', () => {
  it('sets session_id and captures/replays x-codex-turn-state on single-account openai-codex routes', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply('Single 1.', false, { 'X-Codex-Turn-State': 'single-turn-1' }))
      .mockResolvedValueOnce(reply('Single 2.'))
    vi.stubGlobal('fetch', fetchMock)

    const longSessionId = `single-${'x'.repeat(80)}`
    const expectedClamped = longSessionId.slice(0, 64)
    const profiles = resolveProfiles({
      [provider]: {
        transport: 'sse',
        headers: {
          'SESSION-ID': 'bad',
          Session_Id: 'bad-underscore',
          'X-Client-Request-ID': 'bad',
          'X-Codex-Turn-State': 'spoofed',
          'x-tier': 'priority',
        },
      },
    })
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: async () => undefined,
      auth: memoryAuth({
        [provider]: {
          type: 'oauth',
          access: token('single-account-id'),
          refresh: 'unused',
          expires: Number.MAX_SAFE_INTEGER,
        },
      }),
    })

    const singleRequest: GenerateOptions = {
      ...request,
      sessionId: longSessionId as NonNullable<GenerateOptions['sessionId']>,
      messages: [
        createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Single-account system prompt.' }] }),
        ...request.messages,
      ],
    }
    expect((await collect(adapter, singleRequest)).finish).toEqual({ kind: 'stop' })
    expect((await collect(adapter, singleRequest)).finish).toEqual({ kind: 'stop' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const body1 = wireBody(fetchMock.mock.calls[0]![1])
    expect(body1['instructions']).toBe('You are a helpful assistant.')
    expect(body1.input[0]).toEqual({ role: 'developer', content: 'Single-account system prompt.' })
    expect(body1.input[1]).toMatchObject({ role: 'user' })

    const headers1 = new Headers(fetchMock.mock.calls[0]![1]?.headers)
    expect(headers1.get('session-id')).toBe(expectedClamped)
    expect(headers1.get('session_id')).toBe(expectedClamped)
    expect(headers1.get('x-client-request-id')).toBe(expectedClamped)
    expect(headers1.has('x-codex-turn-state')).toBe(false)
    expect(headers1.get('x-tier')).toBe('priority')

    const headers2 = new Headers(fetchMock.mock.calls[1]![1]?.headers)
    expect(headers2.get('session-id')).toBe(expectedClamped)
    expect(headers2.get('session_id')).toBe(expectedClamped)
    expect(headers2.get('x-codex-turn-state')).toBe('single-turn-1')
  })

  it('validates accountKey in readReplayState and stamps it only on Codex responses in toStreamChunks', async () => {
    const onDegrade = vi.fn()
    const badContext = toPiContext({
      provider,
      model,
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        source: {
          kind: 'model',
          provider,
          model,
          replayState: {
            response: {
              kind: 'pi-ai',
              version: 2,
              api: 'openai-codex-responses',
              provider,
              model,
              accountKey: '',
              stopReason: 'stop',
            },
            blocks: [{ type: 'text' }],
          },
        },
      })],
    }, undefined, onDegrade)
    expect(badContext.messages[0]).toMatchObject({ role: 'assistant', api: 'dsh-foreign' })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('accountKey must be a non-empty string'))

    const nonCodexChunks = []
    for await (const chunk of toStreamChunks((async function* () {
      yield {
        type: 'done' as const,
        reason: 'stop' as const,
        message: {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: 'hi' }],
          api: 'openai-completions' as const,
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop' as const,
          timestamp: 0,
        },
      }
    })(), undefined, undefined, 'deepseek-v4-flash', () => 'deadbeef01234567')) {
      nonCodexChunks.push(chunk)
    }
    const finish = nonCodexChunks.find(chunk => chunk.type === 'finish')
    expect(finish?.replayState?.response).not.toHaveProperty('accountKey')
  })
})

describe('Codex account route configuration', () => {
  it.each([
    { api: 'openai-responses' },
    { baseURL: 'https://example.invalid' },
    { apiKeyEnv: 'SYNTHETIC_KEY' },
  ])('rejects conflicting Codex profile %j', (profile) => {
    expect(() => assertServiceable({ codexAccounts: true, providers: { [provider]: profile } }))
      .toThrow(/codexAccounts/)
  })

  it('cannot enable OAuth dispatch on another route through stored provider settings', () => {
    const stored = JSON.parse('{"openai":{"selectedCodex":true}}')
    expect(resolveProfiles(stored, 'deferred', true).get('openai')?.selectedCodex).toBe(false)
  })

  it.each([{}, { apiKeyEnv: 'SYNTHETIC_KEY' }] satisfies PiAiProviderProfile[])('uses ordinary credential resolution without opt-in (%j)', async (profile) => {
    const profiles = resolveProfiles({ [provider]: profile })
    // Malformed fixture keys stop inside the SDK before it opens any connection.
    const auth = memoryAuth({ [provider]: { type: 'oauth', access: 'legacy-fixture', refresh: 'unused', expires: Number.MAX_SAFE_INTEGER } })
    const resolveApiKey = vi.fn(async () => 'apiKeyEnv' in profile ? 'explicit-fixture' : undefined)
    const resolveSelected = vi.fn(async () => { throw new Error('Unexpected account lookup') })
    const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey, auth,
      codexAccounts: { resolveSelected } })
    expect((await collect(adapter)).finish).toMatchObject({ kind: 'error', failure: { message: 'Failed to extract accountId from token' } })
    expect(resolveApiKey).toHaveBeenCalledWith(provider, profiles.get(provider))
    expect(resolveSelected).not.toHaveBeenCalled()
  })
})
