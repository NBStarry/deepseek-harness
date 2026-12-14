import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { Api, Model, OpenAIResponsesCompat } from '@earendil-works/pi-ai'
import { catalogModels } from '../src/catalog.ts'
import { Config, resolveProfiles } from '../src/config.ts'
import type { Options } from '../src/config.ts'
import { discoverModels } from '../src/discovery.ts'
import { conversationUpdates, getSupportedThinkingLevels } from '../src/models.ts'

const EXPECTED_CODEX_COMPAT: OpenAIResponsesCompat = {
  supportsOpenAIGrammarTools: true,
  supportsAdditionalTools: true,
  supportsToolSearch: true,
  supportsMidConvoSystemMessages: true,
}

const EXPECTED_CODEX_INPUT_LIMITS = {
  images: {
    resize: {
      maxWidth: 2000,
      maxHeight: 2000,
      maxBytes: 4_718_592,
      jpegQuality: 80,
    },
  },
}

const EXPECTED_DEFAULT_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const OVERLAY_CASES = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000 },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', contextWindow: 272_000 },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 500_000 },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 272_000 },
] as const

describe('openai-codex catalog overlay', () => {
  it.each(OVERLAY_CASES)(
    'supplies full Codex metadata and compat when $id is auto-discovered',
    async ({ id, name, contextWindow }) => {
      const catalogModel = catalogModels('openai-codex').get(id)
      expect(catalogModel).toMatchObject({
        id,
        name,
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        baseUrl: 'https://chatgpt.com/backend-api',
        type: 'chat',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow,
        maxTokens: 128_000,
        compat: EXPECTED_CODEX_COMPAT,
        inputLimits: EXPECTED_CODEX_INPUT_LIMITS,
      })

      const resolvedModels = resolveProfiles({ 'openai-codex': {} }).get('openai-codex')?.piProvider?.getModels() ?? []
      const model = resolvedModels.find(candidate => candidate.id === id)
      expect(model).toBeDefined()
      expect(model?.compat).toEqual(EXPECTED_CODEX_COMPAT)
      expect(model?.inputLimits).toEqual(EXPECTED_CODEX_INPUT_LIMITS)
      expect(conversationUpdates(model!)).toEqual({
        systemPromptUpdate: 'in-history',
        toolUpdate: 'addition-only',
      })
      expect(getSupportedThinkingLevels(model!)).toEqual(EXPECTED_DEFAULT_THINKING_LEVELS)

      const discovered = await discoverModels({ provider: 'openai-codex' })
      expect(discovered.find(candidate => candidate.id === id)).toEqual({
        id,
        name,
        contextWindow,
        maxTokens: 128_000,
        inputModalities: ['text', 'image'],
      })
    },
  )

  it('preserves Codex compat and respects reasoningEfforts overrides for explicit cordis.patch.yml entries', async () => {
    // Match the real settings boundary: schemastery materializes absent compat
    // dicts (`chatTemplateKwargs: {}`, `chatTemplateArgs: {}`), which must not
    // erase the catalog entry's withheld Codex compat flags.
    const parsed = Config({
      codexAccounts: true,
      providers: {
        'openai-codex': {
          models: [
            {
              id: 'gpt-6.3-astra',
              name: 'GPT-6.3 Astra',
              contextWindow: 272_000,
              input: ['text', 'image'],
              reasoningEfforts: {
                low: 'low',
                medium: 'medium',
                high: 'high',
                xhigh: 'xhigh',
                max: 'max',
              },
            },
            {
              id: 'gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              contextWindow: 272_000,
              input: ['text', 'image'],
            },
            {
              id: 'gpt-6.2-sol',
              name: 'GPT-6.2 Sol',
              contextWindow: 500_000,
              input: ['text', 'image'],
            },
            {
              id: 'gpt-6.1-terra',
              name: 'GPT-6.1 Terra',
              contextWindow: 272_000,
              maxTokens: 128_000,
              input: ['text', 'image'],
              reasoningEfforts: {
                off: 'none',
                low: 'low',
                medium: 'medium',
                high: 'high',
                xhigh: 'xhigh',
                max: 'max',
              },
            },
          ],
        },
      },
    })

    const rawProviders = structuredClone(parsed.providers.get()) as NonNullable<Options['providers']>
    const resolved = resolveProfiles(rawProviders, 'strict', parsed.codexAccounts)
    const models = new Map(
      (resolved.get('openai-codex')?.piProvider?.getModels() ?? []).map(model => [model.id, model]),
    )

    for (const { id, contextWindow } of OVERLAY_CASES) {
      const model = models.get(id)
      expect(model).toBeDefined()
      expect(model?.contextWindow).toBe(contextWindow)
      expect(model?.maxTokens).toBe(128_000)
      expect(model?.compat).toEqual(EXPECTED_CODEX_COMPAT)
      expect(model?.inputLimits).toEqual(EXPECTED_CODEX_INPUT_LIMITS)
      expect(conversationUpdates(model!)).toEqual({
        systemPromptUpdate: 'in-history',
        toolUpdate: 'addition-only',
      })
    }

    expect(getSupportedThinkingLevels(models.get('gpt-6.3-astra')!)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(getSupportedThinkingLevels(models.get('gpt-6.2-astra')!)).toEqual(EXPECTED_DEFAULT_THINKING_LEVELS)
    expect(getSupportedThinkingLevels(models.get('gpt-6.2-sol')!)).toEqual(EXPECTED_DEFAULT_THINKING_LEVELS)
    expect(getSupportedThinkingLevels(models.get('gpt-6.1-terra')!)).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])

    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(LlmPiAi, {
        providers: rawProviders,
        ...parsed.codexAccounts === undefined ? {} : { codexAccounts: parsed.codexAccounts },
      })
      const info = await ctx.llm.resolveModelInfo('openai-codex', 'gpt-6.3-astra')
      expect(info).toMatchObject({
        provider: 'openai-codex',
        id: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        context: { contextWindow: 272_000 },
        inputModalities: ['text', 'image'],
        systemPromptUpdate: 'in-history',
        toolUpdate: 'addition-only',
      })
      expect(info.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('merges explicit offered Responses compat switches over inherited Codex compat', () => {
    const resolved = resolveProfiles({
      'openai-codex': {
        models: [{ id: 'gpt-6.3-astra', compat: { supportsDeveloperRole: false } }],
      },
    })
    const model = resolved.get('openai-codex')?.piProvider?.getModels()[0]
    expect(model?.compat).toEqual({
      ...EXPECTED_CODEX_COMPAT,
      supportsDeveloperRole: false,
    })
  })

  it('defers to upstream pi-ai catalog entries when upstream ships the same model id', async () => {
    const upstreamAstra: Model<'openai-codex-responses'> = {
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra (Upstream)',
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      baseUrl: 'https://chatgpt.com/backend-api',
      type: 'chat',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      compat: { supportsMidConvoSystemMessages: true },
    }
    vi.resetModules()
    vi.doMock('@earendil-works/pi-ai/providers/all', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@earendil-works/pi-ai/providers/all')>()
      return {
        ...actual,
        getBuiltinModels: (provider: Parameters<typeof actual.getBuiltinModels>[0]) => {
          const base = actual.getBuiltinModels(provider) as Model<Api>[]
          return provider === 'openai-codex' ? [...base, upstreamAstra] : base
        },
      }
    })
    try {
      const fresh = await import('../src/catalog.ts')
      const models = fresh.catalogModels('openai-codex')
      expect(models.get('gpt-6.3-astra')).toBe(upstreamAstra)
      expect(models.get('gpt-6.2-astra')?.name).toBe('GPT-6.2 Astra')
    } finally {
      vi.doUnmock('@earendil-works/pi-ai/providers/all')
      vi.resetModules()
    }
  })
})
