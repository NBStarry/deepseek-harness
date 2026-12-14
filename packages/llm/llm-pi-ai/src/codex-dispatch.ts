/** Request-local OAuth selection, caching, and account isolation for native Codex inference. */
import { createHash } from 'node:crypto'
import type { Api, AssistantMessageEvent, Model, ProviderResponse, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const NATIVE_CODEX_BASE_URL = 'https://chatgpt.com/backend-api'
const NATIVE_CODEX_HTTP_URL = 'https://chatgpt.com/backend-api/codex/responses'
const NATIVE_CODEX_WS_URL = 'wss://chatgpt.com/backend-api/codex/responses'
const DEFAULT_CODEX_INSTRUCTIONS = 'You are a helpful assistant.'
const CODEX_SESSION_ID_MAX_LENGTH = 64
const MAX_TURN_STATE_ENTRIES = 512
const CODEX_RESERVED_HEADERS = new Set([
  'session-id',
  'session_id',
  'x-client-request-id',
  'x-codex-turn-state',
])

/** Host-only access to the selected grant; isCurrent reads committed selection synchronously. */
export interface CodexAccountDispatch {
  resolveSelected(): Promise<{ apiKey: string; accountKey?: string; isCurrent: () => boolean }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

/**
 * Move non-default Codex `instructions` to a leading `developer` input item so
 * `chatgpt.com/backend-api/codex/responses` prompt-caches the system prompt.
 * @param payload - Codex Responses request body built by pi-ai.
 * @returns a new payload with hoisted instructions, or the original payload unchanged.
 */
export function hoistCodexInstructionsToDeveloper(payload: unknown): unknown {
  if (!isRecord(payload)) return payload
  const instructions = payload['instructions']
  const input = payload['input']
  if (
    typeof instructions !== 'string'
    || instructions.trim().length === 0
    || instructions === DEFAULT_CODEX_INSTRUCTIONS
    || !isUnknownArray(input)
  ) {
    return payload
  }
  return {
    ...payload,
    instructions: DEFAULT_CODEX_INSTRUCTIONS,
    input: [{ role: 'developer', content: instructions }, ...input],
  }
}

function applyCodexOnPayload(
  payload: unknown,
  payloadModel: Model<Api>,
  previousOnPayload: SimpleStreamOptions['onPayload'],
): unknown {
  if (previousOnPayload === undefined) return hoistCodexInstructionsToDeveloper(payload)
  const next = previousOnPayload(payload, payloadModel)
  if (next instanceof Promise) {
    return next.then((resolved: unknown) => hoistCodexInstructionsToDeveloper(resolved === undefined ? payload : resolved))
  }
  return hoistCodexInstructionsToDeveloper(next === undefined ? payload : next)
}

/**
 * Compute an opaque, non-reversible short hash for a Codex account identifier.
 * @param accountId - raw ChatGPT account identifier from the OAuth grant or JWT.
 * @returns 16-hex-character opaque account key safe to persist in durable replay state.
 */
export function codexAccountKey(accountId: string): string {
  return createHash('sha256').update(`codex-account:${accountId}`).digest('hex').slice(0, 16)
}

function extractCodexAccountId(token: string): string | undefined {
  try {
    const parts = token.split('.')
    const segment = parts[1]
    if (parts.length !== 3 || segment === undefined || segment.length === 0) return undefined
    const raw: unknown = JSON.parse(
      Buffer.from(segment.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'),
    )
    if (!isRecord(raw)) return undefined
    const claim = raw['https://api.openai.com/auth']
    if (!isRecord(claim)) return undefined
    const accountId = claim['chatgpt_account_id']
    return typeof accountId === 'string' && accountId.length > 0 ? accountId : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the opaque account key from an explicit grant field or its JWT claim.
 * @param grant - resolved OAuth token with optional precomputed opaque account key.
 * @returns opaque account key, or undefined if neither source supplies a valid identifier.
 */
export function resolveCodexAccountKey(grant: { apiKey: string; accountKey?: string }): string | undefined {
  if (grant.accountKey !== undefined && grant.accountKey.length > 0) return grant.accountKey
  const accountId = extractCodexAccountId(grant.apiKey)
  return accountId === undefined ? undefined : codexAccountKey(accountId)
}

function replayAccountKey(replayState: unknown): string | undefined {
  if (!isRecord(replayState)) return undefined
  const response = replayState['response']
  if (!isRecord(response)) return undefined
  const key = response['accountKey']
  return typeof key === 'string' && key.length > 0 ? key : undefined
}

/**
 * Keep replay metadata only for Codex assistant messages produced by the active account;
 * strip replay metadata for other accounts, legacy unkeyed messages, and foreign providers.
 * @param request - immutable Harness request with projected local history.
 * @param accountKey - opaque account hash of the target Codex account.
 * @returns request with replay state filtered for the target account.
 */
export function codexRequestForAccount(request: GenerateOptions, accountKey: string | undefined): GenerateOptions {
  return {
    ...request,
    messages: request.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const sameAccount = accountKey !== undefined
        && accountKey.length > 0
        && message.source.provider === 'openai-codex'
        && replayAccountKey(message.source.replayState) === accountKey
      if (sameAccount) return message
      return {
        ...message,
        source: { kind: message.source.kind, model: message.source.model, provider: message.source.provider },
      }
    }),
  }
}

/**
 * Clamp a raw session identifier to Codex's 64-character prompt-cache ceiling.
 * @param sessionId - raw local session identifier.
 * @returns clamped non-empty session identifier, or undefined when empty or absent.
 */
export function clampCodexSessionId(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || sessionId.length === 0) return undefined
  const chars = Array.from(sessionId)
  return chars.length <= CODEX_SESSION_ID_MAX_LENGTH
    ? sessionId
    : chars.slice(0, CODEX_SESSION_ID_MAX_LENGTH).join('')
}

/**
 * Derive an opaque, deterministic, <=64-character session key isolated per `(sessionId, accountKey)`.
 * @param sessionId - local Harness session identifier.
 * @param accountKey - opaque non-reversible Codex account hash.
 * @returns account-scoped opaque session key for prompt caching and sticky routing.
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

function isNativeCodexBaseUrl(baseUrl: string | undefined): boolean {
  const raw = baseUrl !== undefined && baseUrl.trim().length > 0 ? baseUrl : NATIVE_CODEX_BASE_URL
  const normalized = raw.replace(/\/+$/, '')
  const httpUrl = normalized.endsWith('/codex/responses')
    ? normalized
    : normalized.endsWith('/codex')
      ? `${normalized}/responses`
      : `${normalized}/codex/responses`
  if (httpUrl !== NATIVE_CODEX_HTTP_URL) return false
  try {
    const wsUrl = new URL(httpUrl)
    wsUrl.protocol = 'wss:'
    return wsUrl.toString() === NATIVE_CODEX_WS_URL
  } catch {
    return false
  }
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
 * Apply sticky Codex session/turn-state headers and response capture for a single-account Codex route.
 * @param options - base pi-ai stream options prepared for the request.
 * @param rawSessionId - optional local Harness session identifier.
 * @param turnStates - adapter-owned bounded turn-state store.
 * @returns stream options with sanitized sticky headers and response header capture.
 */
export function withSingleAccountCodexHeaders(
  options: SimpleStreamOptions,
  rawSessionId: string | undefined,
  turnStates: CodexTurnStateStore,
): SimpleStreamOptions {
  const { sessionId: _ignoredSessionId, ...restOptions } = options
  const headers = stripCodexStickyHeaders(options.headers)
  const effectiveSessionId = options.cacheRetention === 'none'
    ? undefined
    : clampCodexSessionId(rawSessionId)
  const turnStateKey = effectiveSessionId === undefined ? undefined : `single:${effectiveSessionId}`
  if (effectiveSessionId !== undefined) {
    headers['session_id'] = effectiveSessionId
    const turnState = turnStateKey === undefined ? undefined : turnStates.get(turnStateKey)
    if (turnState !== undefined) headers['x-codex-turn-state'] = turnState
  }
  const previousOnPayload = options.onPayload
  const previousOnResponse = options.onResponse
  return {
    ...restOptions,
    ...effectiveSessionId === undefined ? {} : { sessionId: effectiveSessionId },
    headers,
    onPayload: (payload, payloadModel) => applyCodexOnPayload(payload, payloadModel, previousOnPayload),
    ...turnStateKey === undefined ? {} : {
      onResponse: (response, responseModel) => {
        turnStates.captureFromResponse(turnStateKey, response)
        return previousOnResponse?.(response, responseModel)
      },
    },
  }
}

/**
 * Rebuild an unsent SDK request when the selection changes. Once dispatch begins, its result is final.
 * @param accounts - selected grant resolver for this plugin instance.
 * @param options - request-owned headers, cancellation, and model knobs.
 * @param rawSessionId - optional local Harness session identifier, hashed per account before egress.
 * @param stream - account-filtered SDK stream builder for the frozen model and local history.
 * @param send - actual HTTP transport for SSE; tests supply a request-local fake.
 * @param turnStates - bounded store for per-(account, session) `x-codex-turn-state` values.
 * @param onAccountSelected - notified with the active attempt's opaque account key for replay stamping.
 * @returns events from the dispatched attempt, or the original failure.
 */
export async function* streamSelectedCodex(
  accounts: CodexAccountDispatch,
  options: SimpleStreamOptions,
  rawSessionId: string | undefined,
  stream: (accountKey: string | undefined, options: SimpleStreamOptions) => Promise<AsyncIterable<AssistantMessageEvent>>,
  send: typeof globalThis.fetch = globalThis.fetch,
  turnStates: CodexTurnStateStore = new CodexTurnStateStore(),
  onAccountSelected?: (accountKey: string | undefined) => void,
): AsyncIterable<AssistantMessageEvent> {
  const { sessionId: _ignoredSessionId, ...restOptions } = options
  const baseHeaders = stripCodexStickyHeaders(options.headers)
  const transport = options.transport ?? (send !== globalThis.fetch ? 'sse' : 'auto')
  const previousOnPayload = options.onPayload
  const previousOnResponse = options.onResponse
  const previousOnStreamEvent = options.onProviderStreamEvent

  for (;;) {
    options.signal?.throwIfAborted()
    const grant = await accounts.resolveSelected()
    const accountKey = resolveCodexAccountKey(grant)
    onAccountSelected?.(accountKey)

    const effectiveSessionId = options.cacheRetention === 'none'
      || rawSessionId === undefined
      || rawSessionId.length === 0
      || accountKey === undefined
      ? undefined
      : codexScopedSessionId(rawSessionId, accountKey)
    const turnStateKey = effectiveSessionId === undefined || accountKey === undefined
      ? undefined
      : `acct:${accountKey}:${effectiveSessionId}`

    const headers: Record<string, string | null> = { ...baseHeaders }
    if (effectiveSessionId !== undefined) {
      headers['session_id'] = effectiveSessionId
      const turnState = turnStateKey === undefined ? undefined : turnStates.get(turnStateKey)
      if (turnState !== undefined) headers['x-codex-turn-state'] = turnState
    }

    const attempt = { sent: false, stale: false, refused: false }

    const events = await stream(accountKey, {
      ...restOptions,
      ...effectiveSessionId === undefined ? {} : { sessionId: effectiveSessionId },
      apiKey: grant.apiKey,
      transport,
      maxRetries: 0,
      headers,
      onPayload: (payload, payloadModel) => {
        if (!isNativeCodexBaseUrl(payloadModel.baseUrl)) {
          attempt.refused = true
          throw new LlmError('Refusing to send Codex OAuth credentials to a non-native endpoint', 'INVALID_CONFIG')
        }
        if (!grant.isCurrent()) {
          attempt.stale = true
          throw new Error('Codex account changed before dispatch')
        }
        return applyCodexOnPayload(payload, payloadModel, previousOnPayload)
      },
      onProviderStreamEvent: (data, eventModel) => {
        attempt.sent = true
        return previousOnStreamEvent?.(data, eventModel)
      },
      onResponse: (response, responseModel) => {
        if (turnStateKey !== undefined) {
          turnStates.captureFromResponse(turnStateKey, response)
        }
        return previousOnResponse?.(response, responseModel)
      },
      fetch: (input, init) => {
        if (input !== NATIVE_CODEX_HTTP_URL) {
          attempt.refused = true
          throw new LlmError('Refusing to send Codex OAuth credentials to a non-native endpoint', 'INVALID_CONFIG')
        }
        const requestHeaders = new Headers(init?.headers)
        if (effectiveSessionId === undefined) {
          requestHeaders.delete('session-id')
          requestHeaders.delete('session_id')
          requestHeaders.delete('x-client-request-id')
          requestHeaders.delete('x-codex-turn-state')
        }
        if (!grant.isCurrent()) {
          attempt.stale = true
          throw new Error('Codex account changed before dispatch')
        }
        attempt.sent = true
        return send(input, { ...init, headers: requestHeaders, redirect: 'error' })
      },
    })

    // SDK setup failures and endpoint refusals are terminal events. Only a stale, unsent attempt may be rebuilt.
    for await (const event of events) {
      if (!attempt.sent && !attempt.refused && event.type === 'error') attempt.stale ||= !grant.isCurrent()
      if (attempt.stale) break
      yield event
    }
    if (!attempt.stale) return
  }
}
