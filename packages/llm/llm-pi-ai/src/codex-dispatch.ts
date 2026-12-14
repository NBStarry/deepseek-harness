/** Request-local OAuth selection for native Codex WebSocket and SSE inference. */
import { createHash } from 'node:crypto'
import type { AssistantMessageEvent, ProviderResponse, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const NATIVE_CODEX_BASE_URL = 'https://chatgpt.com/backend-api'
const NATIVE_CODEX_HTTP_URL = NATIVE_CODEX_BASE_URL + '/codex/responses'
const MAX_TURN_STATE_ENTRIES = 512
const CODEX_RESERVED_HEADERS = new Set(['session-id', 'session_id', 'x-client-request-id', 'x-codex-turn-state'])

/** Identity of the grant that owns an already-sent logical request. */
export interface CodexBinding {
  readonly ref: string
  readonly accountId: string
  /** Owner-local revocation epoch; a replacement never revives an old binding. */
  readonly epoch: object
}

/** Host-only access to fresh material for a selected or already-bound grant. */
export interface CodexAccountDispatch {
  /**
   * Resolve a usable credential without exposing it outside the dispatch consumer.
   * @param bound - identity required by an already-sent request, if any.
   * @param signal - cancellation of the attempt; an already rotating grant still commits.
   * @returns fresh credential and a synchronous check for the SDK’s send callback.
   */
  resolveGrant(bound: CodexBinding | undefined, signal?: AbortSignal): Promise<{
    apiKey: string
    binding: CodexBinding
    isCurrent: (pinned?: CodexBinding) => boolean
  }>
}

interface BindingSlot {
  get(): CodexBinding | undefined
  bind(binding: CodexBinding): void
}

/**
 * Compute an opaque, non-reversible short hash for a Codex account identifier.
 * @param accountId - raw ChatGPT account identifier from the OAuth grant or JWT.
 * @returns 16-hex-character opaque account key safe to persist in durable replay state.
 */
export function codexAccountKey(accountId: string): string {
  return createHash('sha256').update(`codex-account:${accountId}`).digest('hex').slice(0, 16)
}

function tokenAccountId(apiKey: string): string | undefined {
  try {
    const segment = apiKey.split('.')[1]
    if (!segment) return undefined
    const claims: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    if (typeof claims !== 'object' || claims === null || !('https://api.openai.com/auth' in claims)) return undefined
    const auth = claims['https://api.openai.com/auth']
    if (typeof auth !== 'object' || auth === null || !('chatgpt_account_id' in auth)) return undefined
    return typeof auth.chatgpt_account_id === 'string' ? auth.chatgpt_account_id : undefined
  } catch {
    return undefined
  }
}

/**
 * Drop account-bound replay metadata without losing local text or tool results.
 * @param request - immutable Harness request with projected local history.
 * @param accountKey - account hash selected for this dispatch.
 * @returns history containing native replay data only for that account.
 */
export function codexRequestForAccount(request: GenerateOptions, accountKey: string): GenerateOptions {
  return { ...request, messages: request.messages.map((message) => {
    if (message.role !== 'assistant' || !message.source.replayState) return message
    const replay = message.source.replayState
    const response = typeof replay === 'object' && 'response' in replay ? replay.response : undefined
    if (message.source.provider === 'openai-codex' && typeof response === 'object' && response !== null
      && 'accountKey' in response && response.accountKey === accountKey) return message
    const { replayState: _replayState, ...source } = message.source
    return { ...message, source }
  }) }
}

/**
 * Derive a session id for the SDK's socket and prompt caches.
 * @param sessionId - original Harness session id.
 * @param accountKey - opaque account hash.
 * @returns a 52-character key scoped to this account and session.
 */
export function codexScopedSessionId(sessionId: string, accountKey: string): string {
  const digest = createHash('sha256')
    .update('codex-session:')
    .update(JSON.stringify([sessionId, accountKey]))
    .digest('hex')
    .slice(0, 48)
  return `dsh_${digest}`
}

/**
 * Remove caller/profile-supplied sticky Codex routing headers case-insensitively.
 * @param headers - request headers assembled from profile and contributors.
 * @returns sanitized header record without reserved sticky Codex headers.
 */
export function stripCodexStickyHeaders(
  headers: Record<string, string | null> | undefined,
): Record<string, string | null> {
  const result: Record<string, string | null> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!CODEX_RESERVED_HEADERS.has(name.toLowerCase())) {
      result[name] = value
    }
  }
  return result
}

function isNativeCodexBaseUrl(baseUrl: string): boolean {
  const normalized = baseUrl.replace(/\/+$/u, '')
  return normalized === NATIVE_CODEX_BASE_URL || normalized === NATIVE_CODEX_BASE_URL + '/codex'
    || normalized === NATIVE_CODEX_HTTP_URL
}

/** Bounded in-memory LRU cache of `x-codex-turn-state` sticky routing headers. */
export class CodexTurnStateStore {
  private readonly states = new Map<string, string>()

  constructor(private readonly maxEntries = MAX_TURN_STATE_ENTRIES) {}

  /**
   * Look up a stored turn-state header and refresh its recency.
   * @param key - isolated scope key for the account and session.
   * @returns stored turn-state header value, or undefined if absent.
   */
  get(key: string): string | undefined {
    const value = this.states.get(key)
    if (value === undefined) return undefined
    this.states.delete(key)
    this.states.set(key, value)
    return value
  }

  /**
   * Store a non-empty turn-state header value, evicting the oldest entry when full.
   * @param key - isolated scope key for the account and session.
   * @param value - raw `x-codex-turn-state` response header value.
   */
  set(key: string, value: string): void {
    const trimmed = value.trim()
    if (trimmed.length === 0) return
    this.states.delete(key)
    this.states.set(key, trimmed)
    if (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value
      if (oldest !== undefined) this.states.delete(oldest)
    }
  }

  /**
   * Capture `x-codex-turn-state` from a successful (2xx) provider HTTP response.
   * @param key - isolated scope key for the account and session.
   * @param response - HTTP status and headers reported by pi-ai.
   */
  captureFromResponse(key: string, response: ProviderResponse): void {
    if (response.status < 200 || response.status >= 300) return
    for (const [name, value] of Object.entries(response.headers)) {
      if (name.toLowerCase() === 'x-codex-turn-state') {
        this.set(key, value)
        return
      }
    }
  }
}

/**
 * Apply trusted Codex routing headers without replacing pi-ai response diagnostics.
 * @param options - request options with the original local session id.
 * @param states - adapter-owned routing state.
 * @param accountKey - selected account hash, absent on a single-account route.
 * @returns isolated SDK session and headers; the SDK owns prompt-cache key limits.
 */
export function withCodexHeaders(
  options: SimpleStreamOptions,
  states: CodexTurnStateStore,
  accountKey?: string,
): SimpleStreamOptions {
  const { sessionId: raw, ...rest } = options
  const headers = stripCodexStickyHeaders(options.headers)
  if (!raw || options.cacheRetention === 'none') return { ...rest, headers }
  const sessionId = accountKey === undefined ? raw : codexScopedSessionId(raw, accountKey)
  const key = accountKey === undefined ? 'single:' + raw : 'account:' + sessionId
  headers['session_id'] = Array.from(sessionId).slice(0, 64).join('')
  const state = states.get(key)
  if (state !== undefined) headers['x-codex-turn-state'] = state
  return {
    ...rest, sessionId, headers,
    onResponse: (response, model) => {
      states.captureFromResponse(key, response)
      return options.onResponse?.(response, model)
    },
  }
}

/**
 * Rebuild only unsent attempts. pi-ai owns WebSocket reuse and its SSE fallback.
 * @param accounts - selected grant resolver for this plugin instance.
 * @param options - request-owned headers, cancellation and model knobs.
 * @param stream - create the SDK stream with history filtered for this grant.
 * @param slot - logical generation's binding, established at the transport handoff.
 * @param states - adapter-local sticky routing cache.
 * @param send - HTTP transport for SSE and WebSocket fallback.
 * @returns the dispatched attempt's events, or its original failure.
 */
export async function* streamSelectedCodex(
  accounts: CodexAccountDispatch,
  options: SimpleStreamOptions,
  stream: (accountKey: string, options: SimpleStreamOptions) => Promise<AsyncIterable<AssistantMessageEvent>>,
  slot: BindingSlot,
  states: CodexTurnStateStore,
  send: typeof globalThis.fetch = globalThis.fetch,
): AsyncIterable<AssistantMessageEvent> {
  const transport = options.transport ?? 'auto'
  for (let rebuilds = 0; rebuilds < 4; rebuilds++) {
    options.signal?.throwIfAborted()
    const bound = slot.get()
    const grant = await accounts.resolveGrant(bound, options.signal)
    options.signal?.throwIfAborted()
    const accountKey = codexAccountKey(grant.binding.accountId)
    let sent = false
    let fetched = false
    let stale = false
    let refused = false
    function refuse(): never {
      refused = true
      throw new LlmError('Refusing unexpected native Codex dispatch', 'INVALID_CONFIG')
    }
    function bind(baseUrl: string): void {
      if (!isNativeCodexBaseUrl(baseUrl)) refuse()
      if (sent) return
      options.signal?.throwIfAborted()
      if (slot.get() !== bound || !grant.isCurrent()) {
        stale = true
        throw new Error('Codex account changed before dispatch')
      }
      if (tokenAccountId(grant.apiKey) !== grant.binding.accountId || (bound !== undefined && grant.binding !== bound)) refuse()
      try { slot.bind(grant.binding) }
      catch (error) {
        refused = true
        throw error
      }
      sent = true
    }
    const events = await stream(accountKey, {
      ...withCodexHeaders(options, states, accountKey), apiKey: grant.apiKey, transport, maxRetries: 0,
      onPayload: (payload, model) => {
        // Last SDK hook before opening or reusing a socket. Explicit SSE binds at fetch instead.
        if (transport !== 'sse') bind(model.baseUrl)
        else if (!isNativeCodexBaseUrl(model.baseUrl)) refuse()
        return options.onPayload?.(payload, model)
      },
      onProviderStreamEvent: (event, model) => {
        bind(model.baseUrl)
        return options.onProviderStreamEvent?.(event, model)
      },
      fetch: (input, init) => {
        if (input !== NATIVE_CODEX_HTTP_URL || init?.method !== 'POST' || fetched) refuse()
        const headers = new Headers(init.headers)
        if (headers.get('authorization') !== 'Bearer ' + grant.apiKey || headers.get('chatgpt-account-id') !== grant.binding.accountId) refuse()
        options.signal?.throwIfAborted()
        init.signal?.throwIfAborted()
        if (sent && (slot.get() !== grant.binding || !grant.isCurrent(grant.binding))) refuse()
        bind(NATIVE_CODEX_HTTP_URL)
        fetched = true
        return send(input, { ...init, headers, redirect: 'error' })
      },
    })
    // SDK setup failures and fetch refusals are terminal events. Only a stale, unsent attempt may be rebuilt.
    for await (const event of events) {
      if (refused) throw new LlmError('Refusing unexpected native Codex dispatch', 'INVALID_CONFIG')
      if (!sent && event.type === 'error') stale ||= slot.get() !== bound || !grant.isCurrent()
      if (stale) break
      if (event.type === 'error' && event.error.errorMessage !== undefined) {
        const errorMessage = event.error.errorMessage.replaceAll(grant.apiKey, '[redacted]')
        yield { ...event, error: { ...event.error, errorMessage } }
      } else {
        yield event
      }
    }
    if (!stale) return
  }
  throw new LlmError('Codex account could not be verified before dispatch', 'INVALID_CREDENTIAL')
}
