/** Request-local OAuth selection for native Codex SSE inference. */
import type { AssistantMessageEvent, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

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
    isCurrent: () => boolean
  }>
}

interface BindingSlot {
  get(): CodexBinding | undefined
  bind(binding: CodexBinding): void
}

/**
 * Drop account-bound replay metadata, never the local conversation or tool results.
 * @param request - immutable Harness request with projected local history.
 * @returns provider-neutral assistant history for any selected account.
 */
export function localCodexRequest(request: GenerateOptions): GenerateOptions {
  return { ...request, messages: request.messages.map(message => message.role === 'assistant'
    ? { ...message, source: { kind: message.source.kind, model: message.source.model, provider: message.source.provider } }
    : message) }
}

/**
 * Rebuild an unsent SDK request when the selection changes. Once fetch begins, its result is final.
 * @param accounts - selected grant resolver for this plugin instance.
 * @param options - request-owned headers, cancellation and model knobs.
 * @param stream - native SDK stream for the frozen model and local history.
 * @param slot - logical generation’s account binding, established only at dispatch.
 * @param send - actual HTTP transport; tests supply a request-local fake.
 * @returns events from the dispatched attempt, or the original failure.
 */
export async function* streamSelectedCodex(
  accounts: CodexAccountDispatch,
  options: SimpleStreamOptions,
  stream: (options: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>,
  slot: BindingSlot,
  send: typeof globalThis.fetch = globalThis.fetch,
): AsyncIterable<AssistantMessageEvent> {
  // A moving selection must not spin without ever dispatching.
  for (let rebuilds = 0; rebuilds < 4; rebuilds++) {
    options.signal?.throwIfAborted()
    const bound = slot.get()
    const grant = await accounts.resolveGrant(bound, options.signal)
    options.signal?.throwIfAborted()
    let sent = false
    let refused = false
    let stale = false
    let unavailable = false
    const events = stream({ ...options, apiKey: grant.apiKey, transport: 'sse', cacheRetention: 'none', maxRetries: 0,
      fetch: (input, init) => {
        if (input !== 'https://chatgpt.com/backend-api/codex/responses' || init?.method !== 'POST' || sent) {
          refused = true
          throw new Error('Unexpected native Codex dispatch')
        }
        const headers = new Headers(init?.headers)
        headers.delete('session-id')
        headers.delete('x-client-request-id')
        options.signal?.throwIfAborted()
        init.signal?.throwIfAborted()
        if (headers.get('authorization') !== `Bearer ${grant.apiKey}` || headers.get('chatgpt-account-id') !== grant.binding.accountId) {
          refused = true
          throw new Error('Unexpected native Codex authorization')
        }
        if (slot.get() !== bound || !grant.isCurrent()) {
          stale = true
          throw new Error('Codex account changed before dispatch')
        }
        try { slot.bind(grant.binding) }
        catch (error) {
          refused = true
          throw error
        }
        sent = true
        return send(input, { ...init, headers, redirect: 'error' }).then((response) => {
          // pi-ai flattens HTTP errors to provider text. Do not consume a 503 body.
          if (response.status === 503) {
            unavailable = true
            void response.body?.cancel().catch((_error: unknown) => {}) // The rejected body will not be read.
            throw new Error('Native Codex service unavailable')
          }
          return response
        })
      },
    })
    // SDK setup failures and fetch refusals are terminal events. Only a stale, unsent attempt may be rebuilt.
    for await (const event of events) {
      if (refused) throw new LlmError('Refusing unexpected native Codex dispatch', 'INVALID_CONFIG')
      if (!sent && event.type === 'error') stale ||= slot.get() !== bound || !grant.isCurrent()
      if (stale) break
      if (event.type === 'error' && event.reason !== 'aborted' && unavailable) {
        throw new LlmError('Codex inference failed (HTTP 503)', 'SERVER', { status: 503 })
      }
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
