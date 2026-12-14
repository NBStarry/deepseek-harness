import { zstdDecompressSync } from 'node:zlib'
import { closeOpenAICodexWebSocketSessions } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlockAssembler, createToolResultMessage, createUserMessage, LlmRequestScope } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmRequestAttempt, PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import { codexAccountKey, codexScopedSessionId, CodexTurnStateStore, streamSelectedCodex, withCodexHeaders } from '../src/codex-dispatch.ts'
import { PiAiAdapter } from '../src/adapter.ts'
import { assertServiceable, resolveProfiles, type PiAiProviderProfile } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

afterEach(() => { vi.unstubAllGlobals() })

const provider = 'openai-codex'
const model = getBuiltinModels(provider)[0]!.id
const request: GenerateOptions = {
  provider, model, sessionId: 'local-session' as NonNullable<GenerateOptions['sessionId']>,
  messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Look up the value.' }] })],
}

type Account = 'A' | 'B'
function token(account: Account): string {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: account } }
  return `e30.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.fixture`
}

function codexEvents(text: string, tool = false, id = 'resp_private') {
  const items = [
    ...tool ? [{ type: 'reasoning', id: 'rs_private', encrypted_content: 'opaque-A', summary: [{ type: 'summary_text', text: 'Public summary.' }] }] : [],
    { type: 'message', id: 'msg_private', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] },
    ...tool ? [{ type: 'function_call', id: 'fc_private', call_id: 'call_local', name: 'lookup', arguments: '{"key":1}' }] : [],
  ]
  const response = { id, status: 'completed', output: items, usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } }
  return [
    { type: 'response.created', response: { id: response.id } },
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response },
  ]
}

function reply(text: string, tool = false): Response {
  return new Response(codexEvents(text, tool).map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const bindingA = { ref: 'fixture-a', accountId: 'A', epoch: {} }
const bindingB = { ref: 'fixture-b', accountId: 'B', epoch: {} }
const bindingFor = (account: Account) => account === 'A' ? bindingA : bindingB

function fixture(profile: PiAiProviderProfile = {}) {
  const state = { selected: 'A' as Account }
  const grant = (account: Account) => ({
    apiKey: token(account), binding: bindingFor(account), isCurrent: () => state.selected === account,
  })
  const resolveGrant = vi.fn(async () => grant(state.selected))
  const send = vi.fn<typeof fetch>(async () => reply('Success.'))
  const profiles = resolveProfiles({ [provider]: { transport: 'sse', headers: {
    'SESSION-ID': 'bad', 'Session_Id': 'bad', 'X-Codex-Turn-State': 'spoofed', 'X-Client-Request-ID': 'bad', 'x-tier': 'priority',
  }, ...profile } }, 'strict', true)
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: async () => { throw new Error('Unexpected legacy credential resolution') },
    auth: memoryAuth(),
    codexAccounts: { resolveGrant },
    codexFetch: send,
  })
  const expectSent = (...accounts: Account[]): void => {
    expect(send.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers)
      return [String(url), init?.method, headers.get('chatgpt-account-id'), headers.get('authorization')]
    })).toEqual(accounts.map(id => ['https://chatgpt.com/backend-api/codex/responses', 'POST', id, `Bearer ${token(id)}`]))
  }
  return { adapter, state, grant, resolveGrant, send, expectSent }
}

async function collect(call: Pick<PreparedAdapterCall, 'stream'>, options = request, attempt?: LlmRequestAttempt): Promise<BlockAssembler> {
  const blocks = new BlockAssembler()
  for await (const chunk of call.stream(options, attempt)) blocks.push(chunk)
  return blocks
}

function wireBody(init: RequestInit | undefined): { input: Record<string, unknown>[] } {
  const body = init?.body
  if (typeof body === 'string') return JSON.parse(body)
  if (!(body instanceof Uint8Array) || new Headers(init?.headers).get('content-encoding') !== 'zstd') {
    throw new Error('Expected Codex JSON or zstd-compressed JSON')
  }
  return JSON.parse(zstdDecompressSync(body).toString('utf8'))
}

describe('Codex account selection at HTTP dispatch', () => {
  it.each(['before stream', 'during resolution', 'at send'] as const)('sends only B after switching %s', async (timing) => {
    const { adapter, state, grant, resolveGrant, send, expectSent } = fixture()
    const prepared = await adapter.prepareCall(provider, model)
    expect(resolveGrant).not.toHaveBeenCalled()
    if (timing === 'before stream') state.selected = 'B'
    if (timing === 'during resolution') resolveGrant.mockImplementationOnce(async () => {
      const stale = grant(state.selected)
      await Promise.resolve()
      state.selected = 'B'
      return stale
    })
    if (timing === 'at send') {
      resolveGrant.mockResolvedValueOnce({ apiKey: token('A'), binding: bindingA, isCurrent: () => { state.selected = 'B'; return false } })
      // A yield after the final successful check would let another switch race the send.
      let insideCheckTurn = false
      resolveGrant.mockResolvedValueOnce({ apiKey: token('B'), binding: bindingB, isCurrent: () => {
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
    const { adapter, resolveGrant, expectSent } = fixture()
    let checked = false
    resolveGrant.mockResolvedValueOnce({ apiKey: token('A'), binding: bindingA, isCurrent: () => {
      const current = checked
      checked = true
      return current
    } })
    expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
    expect(resolveGrant).toHaveBeenCalledTimes(2)
    expectSent('A')
  })

  it('replaces only a stale unsent grant when setup fails before the fetch hook', async () => {
    const { adapter, state, resolveGrant, expectSent } = fixture()
    resolveGrant.mockResolvedValueOnce({ apiKey: 'malformed-fixture', binding: bindingA, isCurrent: () => { state.selected = 'B'; return false } })
    expect((await collect(adapter)).finish).toEqual({ kind: 'stop' })
    expectSent('B')
    resolveGrant.mockResolvedValueOnce({ apiKey: 'malformed-fixture', binding: bindingA, isCurrent: () => true })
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
    if (status === 200) expect((await collect(prepared)).blocks()).toEqual([{ type: 'text', text: 'From A.' }])
    else expect((await collect(prepared)).finish).toMatchObject({ kind: 'error', failure: { code: 'SERVER', status: 503 } })
    expectSent('A')
    // A direct adapter call without a shared request scope starts a new logical request.
    expect((await collect(prepared)).blocks()).toEqual([{ type: 'text', text: 'Success.' }])
    expectSent('A', 'B')
  })

  it('rejects a token for another account without dispatch', async () => {
    const { adapter, resolveGrant, send } = fixture()
    resolveGrant.mockResolvedValueOnce({ apiKey: token('B'), binding: bindingA, isCurrent: () => true })
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    expect(send).not.toHaveBeenCalled()
  })

  it('retains status classification without leaking a reflected bearer', async () => {
    const { adapter, send, expectSent } = fixture()
    send.mockResolvedValueOnce(new Response('Unauthorized Bearer ' + token('A'), { status: 401 }))
    const result = await collect(adapter)
    expect(result.finish).toMatchObject({ kind: 'error', failure: { message: 'Unauthorized Bearer [redacted]' } })
    expect(JSON.stringify(result.finish)).not.toContain(token('A'))
    expectSent('A')
  })

  it('retains visible history and tool pairing without replaying account-bound state', async () => {
    const { adapter, state, send, expectSent } = fixture()
    send.mockResolvedValueOnce(reply('Checking the value.', true))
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
    const init = send.mock.calls[1]![1]
    const body = wireBody(init)
    expect(body).not.toHaveProperty('previous_response_id')
    const key = codexScopedSessionId('local-session', codexAccountKey('B'))
    expect(body).toHaveProperty('prompt_cache_key', key)
    const headers = new Headers(init?.headers)
    expect(init?.redirect).toBe('error')
    expect(headers.get('x-tier')).toBe('priority')
    expect(headers.get('session-id')).toBe(key)
    expect(headers.get('session_id')).toBe(key)
    expect(headers.get('x-client-request-id')).toBe(key)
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
    const resolveGrant = vi.fn(async () => { throw new Error('Unexpected account lookup') })
    const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey, auth,
      codexAccounts: { resolveGrant } })
    expect((await collect(adapter)).finish).toMatchObject({ kind: 'error', failure: { message: 'Failed to extract accountId from token' } })
    expect(resolveApiKey).toHaveBeenCalledWith(provider, profiles.get(provider))
    expect(resolveGrant).not.toHaveBeenCalled()
  })
})

describe('Codex account-scoped replay and routing', () => {
  it('keeps same-account replay, drops legacy state and rebuilds history after a late switch', async () => {
    const { adapter, state, resolveGrant, send, expectSent } = fixture()
    const result = reply('Calling a tool.', true)
    result.headers.set('X-Codex-Turn-State', 'sticky-A')
    send.mockResolvedValueOnce(result)
    const first = await collect(adapter)
    const key = codexAccountKey('A')
    expect(key).toMatch(/^[0-9a-f]{16}$/u)
    expect(first.replayState).toMatchObject({ response: { accountKey: key } })
    const message = first.message({ provider, model, replayState: first.replayState! })
    const call = message.content.find(block => block.type === 'tool-call')!
    const answer = createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: '42' }], isError: false,
    })
    const next = { ...request, messages: [...request.messages, message, answer] }
    await collect(adapter, next)
    const scoped = codexScopedSessionId('local-session', key)
    expect(scoped).toHaveLength(52)
    expect(wireBody(send.mock.calls[1]![1])).toHaveProperty('prompt_cache_key', scoped)
    expect(JSON.stringify(wireBody(send.mock.calls[1]![1]))).toContain('opaque-A')
    const headers = new Headers(send.mock.calls[1]![1]?.headers)
    expect(headers.get('session_id')).toBe(scoped)
    expect(headers.get('x-codex-turn-state')).toBe('sticky-A')
    const legacy = JSON.parse(JSON.stringify(message))
    delete legacy.source.replayState.response.accountKey
    await collect(adapter, { ...request, messages: [...request.messages, legacy, answer] })
    expect(JSON.stringify(wireBody(send.mock.calls[2]![1]))).not.toContain('opaque-A')
    resolveGrant.mockResolvedValueOnce({ apiKey: token('A'), binding: bindingA, isCurrent: () => { state.selected = 'B'; return false } })
    const switched = await collect(adapter, next)
    expect(switched.replayState).toMatchObject({ response: { accountKey: codexAccountKey('B') } })
    expect(JSON.stringify(wireBody(send.mock.calls[3]![1]))).not.toContain('opaque-A')
    expect(new Headers(send.mock.calls[3]![1]?.headers).has('x-codex-turn-state')).toBe(false)
    expectSent('A', 'A', 'A', 'B')
  })

  it.each([false, true])('removes spoofed sticky headers when caching is disabled or no session exists (%s)', async (disabled) => {
    const { adapter, send } = fixture(disabled ? { cacheRetention: 'none' } : {})
    const { sessionId: _sessionId, ...sessionless } = request
    await collect(adapter, disabled ? request : sessionless)
    const init = send.mock.calls[0]![1]
    expect(wireBody(init)).not.toHaveProperty('prompt_cache_key')
    for (const name of ['session-id', 'session_id', 'x-client-request-id', 'x-codex-turn-state']) {
      expect(new Headers(init?.headers).has(name)).toBe(false)
    }
  })

  it('preserves upstream HTTP retry facts without accepting routing state from an error', async () => {
    const { adapter, send } = fixture()
    send.mockResolvedValueOnce(new Response('retry later', { status: 503, headers: {
      'Retry-After': '3', 'X-Request-ID': 'synthetic-request', 'X-Codex-Turn-State': 'not-trusted',
    } }))
    expect((await collect(adapter)).finish).toMatchObject({ kind: 'error', failure: {
      code: 'SERVER', status: 503, requestId: 'synthetic-request', providerRetryAfterMs: 3000,
    } })
    await collect(adapter)
    expect(new Headers(send.mock.calls[1]![1]?.headers).has('x-codex-turn-state')).toBe(false)
  })

  it('bounds turn state to 512 recent sessions and caps only the additional sticky header', async () => {
    const states = new CodexTurnStateStore()
    for (let i = 0; i < 512; i++) states.set(String(i), 'value')
    expect(states.get('0')).toBe('value')
    states.set('new', 'value')
    expect(states.get('1')).toBeUndefined()
    expect(states.get('0')).toBe('value')
    const sessionId = 'a'.repeat(83)
    const onResponse = vi.fn()
    const opts = withCodexHeaders({ sessionId, headers: { 'Session_Id': 'bad' }, onResponse }, states)
    expect(opts.sessionId).toBe(sessionId)
    expect(opts.headers?.['session_id']).toBe(sessionId.slice(0, 64))
    await opts.onResponse?.({ status: 201, headers: { 'X-Codex-Turn-State': ' next ' } }, getBuiltinModels(provider)[0]!)
    expect(onResponse).toHaveBeenCalledOnce()
    expect(withCodexHeaders({ sessionId }, states).headers?.['x-codex-turn-state']).toBe('next')
  })

  it.each(['auto', 'sse'] as const)('rejects a non-native endpoint before %s can dispatch', async (transport) => {
    const { grant } = fixture()
    const send = vi.fn<typeof fetch>()
    const bind = vi.fn()
    const events = streamSelectedCodex({ resolveGrant: async () => grant('A') }, { transport }, async (_key, opts) => {
      await opts.onPayload?.({}, { ...getBuiltinModels(provider)[0]!, baseUrl: 'https://example.invalid/backend-api' })
      throw new Error('Provider was allowed to dispatch')
    }, { get: () => undefined, bind }, new CodexTurnStateStore(), send)
    await expect(events[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    expect(send).not.toHaveBeenCalled()
    expect(bind).not.toHaveBeenCalled()
  })
})

it('uses auto by default, reuses one socket for A, pins its retry and opens a separate socket for B', async () => {
  const sockets: { headers: Record<string, string>; frames: Record<string, unknown>[] }[] = []
  const session = 'ws-isolation'
  const key = (account: Account) => codexScopedSessionId(session, codexAccountKey(account))
  const state = { selected: 'A' as Account }
  const calls: (string | undefined)[] = []
  const profiles = resolveProfiles({ [provider]: { headers: { Session_Id: 'spoof', 'X-Codex-Turn-State': 'spoof' } } }, 'strict', true)
  const adapter = new PiAiAdapter({
    profiles: () => profiles, auth: memoryAuth(), resolveApiKey: async () => undefined,
    codexAccounts: { resolveGrant: async (bound) => {
      calls.push(bound?.accountId)
      const binding = bound ?? bindingFor(state.selected)
      return { binding, apiKey: token(binding.accountId === 'A' ? 'A' : 'B'), isCurrent: () => true }
    } },
  })
  const attempt = { scope: new LlmRequestScope(), bind: vi.fn() }
  let turns = 0
  class FakeWebSocket extends EventTarget {
    readyState = 1
    private readonly frames: Record<string, unknown>[] = []
    constructor(url: string, init: { headers: Record<string, string> }) {
      super()
      expect(url).toBe('wss://chatgpt.com/backend-api/codex/responses')
      expect(attempt.bind).toHaveBeenCalled()
      sockets.push({ headers: init.headers, frames: this.frames })
      queueMicrotask(() => { this.dispatchEvent(new Event('open')) })
    }
    send(raw: string): void {
      this.frames.push(JSON.parse(raw))
      turns++
      const events = codexEvents('Reply', false, 'resp_ws_' + String(turns))
      queueMicrotask(() => {
        for (const event of events) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      })
    }
    close(): void { this.readyState = 3 }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket)
  const send = vi.fn(() => { throw new Error('Unexpected SSE fallback') })
  vi.stubGlobal('fetch', send)
  const input = { ...request, sessionId: session as NonNullable<GenerateOptions['sessionId']> }
  try {
    expect((await collect(adapter, input, attempt)).finish).toEqual({ kind: 'stop' })
    state.selected = 'B'
    expect((await collect(adapter, input, attempt)).finish).toEqual({ kind: 'stop' })
    expect((await collect(adapter, input)).finish).toEqual({ kind: 'stop' })
    expect(calls).toEqual([undefined, 'A', undefined])
    expect(attempt.bind).toHaveBeenCalledTimes(2)
    expect(sockets.map(socket => socket.frames.length)).toEqual([2, 1])
    for (const account of ['A', 'B'] as const) {
      const socket = sockets[account === 'A' ? 0 : 1]!
      expect(socket.headers).toMatchObject({ 'chatgpt-account-id': account, 'session-id': key(account), session_id: key(account) })
      expect(socket.headers).not.toHaveProperty('x-codex-turn-state')
      expect(socket.frames[0]).toMatchObject({ type: 'response.create', prompt_cache_key: key(account) })
    }
    expect(send).not.toHaveBeenCalled()
  } finally {
    closeOpenAICodexWebSocketSessions(key('A'))
    closeOpenAICodexWebSocketSessions(key('B'))
  }
})

it('binds only once when auto falls back to SSE and rejects a revoked grant before fallback', async () => {
  let revoked = false
  vi.stubGlobal('WebSocket', function unavailableSocket() { throw new Error('Simulated socket outage') })
  for (const revoke of [false, true]) {
    const { adapter, send, resolveGrant } = fixture({ transport: 'auto' })
    const attempt = { scope: new LlmRequestScope(), bind: vi.fn(() => { revoked = revoke }) }
    resolveGrant.mockResolvedValueOnce({ apiKey: token('A'), binding: bindingA, isCurrent: () => !revoked })
    const input = { ...request, sessionId: ('ws-fallback-' + String(revoke)) as NonNullable<GenerateOptions['sessionId']> }
    if (revoke) await expect(collect(adapter, input, attempt)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    else expect((await collect(adapter, input, attempt)).finish).toEqual({ kind: 'stop' })
    expect(attempt.bind).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(revoke ? 0 : 1)
  }
})
