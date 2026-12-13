import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LaunchPolicy } from './launch'
import {
  Catalog,
  discoveredModelsPath,
  isModelNew,
  MODELS,
  mergeDiscoveredModels,
  readDiscoveredModels,
  writeDiscoveredModels,
} from './models'
import { route } from './route'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aico-models-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true })
  }
})

describe('models.discovered.json overlay', () => {
  it('merges discovered models alongside static models without overwriting curated entries', () => {
    const dir = makeTempDir()
    const file = discoveredModelsPath(dir)
    const now = new Date('2026-12-11T12:00:00.000Z')
    const staticFirst = MODELS[0]
    if (!staticFirst) throw new Error('expected static models')

    writeDiscoveredModels(
      file,
      [
        {
          id: staticFirst.id,
          name: 'Spoofed Name',
          provider: 'spoofed',
          family: 'spoofed',
          aliases: ['spoofed-alias'],
          firstSeenAt: '2026-12-10T12:00:00.000Z',
        },
        {
          id: 'openai/gpt-7-preview',
          name: 'GPT-7 Preview',
          provider: 'codex',
          family: 'gpt-7',
          aliases: ['gpt7-prev'],
          context_window: 500_000,
          firstSeenAt: '2026-12-09T12:00:00.000Z',
          discoveredBy: 'pi',
        },
        {
          id: 'openai/gpt-6-aged',
          name: 'GPT-6 Aged',
          provider: 'codex',
          family: 'gpt-6',
          firstSeenAt: '2026-12-01T12:00:00.000Z',
          discoveredBy: 'pi',
        },
      ],
      now.toISOString(),
    )

    const catalog = new Catalog(MODELS, { dataDir: dir })

    // Static model keeps its curated fields and is never marked discovered/new.
    const curated = catalog.get(staticFirst.id)
    expect(curated?.name).toBe(staticFirst.name)
    expect(curated?.provider).toBe(staticFirst.provider)
    expect(curated?.discovered).toBeUndefined()
    expect(catalog.resolve('spoofed-alias')).toBe('spoofed-alias')

    // Discovered models are resolvable and carry accurate 7-day `new` badge state.
    const fresh = catalog.listWithMeta(now).find((m) => m.id === 'openai/gpt-7-preview')
    const aged = catalog.listWithMeta(now).find((m) => m.id === 'openai/gpt-6-aged')
    expect(fresh?.discovered).toBe(true)
    expect(fresh?.isNew).toBe(true)
    expect(fresh?.discoveredBy).toBe('pi')
    expect(catalog.resolve('gpt7-prev')).toBe('openai/gpt-7-preview')

    expect(aged?.discovered).toBe(true)
    expect(aged?.isNew).toBe(false)
    expect(isModelNew({ discovered: true, firstSeenAt: '2026-12-04T12:00:00.000Z' }, now)).toBe(
      true,
    )
    expect(isModelNew({ discovered: true, firstSeenAt: '2026-12-04T11:59:59.000Z' }, now)).toBe(
      false,
    )
  })

  it('preserves firstSeenAt across repeated probe merges and skips static models', () => {
    const staticId = MODELS[0]?.id ?? 'claude-sonnet-5-5'
    const first = mergeDiscoveredModels(
      [],
      [
        { id: staticId, provider: 'claude', discoveredBy: 'pi' },
        { id: 'opencode-go/new-fast', provider: 'opencode-go', discoveredBy: 'pi' },
      ],
      MODELS,
      '2026-12-01T00:00:00.000Z',
    )
    expect(first).toHaveLength(1)
    expect(first[0]?.firstSeenAt).toBe('2026-12-01T00:00:00.000Z')

    const second = mergeDiscoveredModels(
      first,
      [
        {
          id: 'opencode-go/new-fast',
          provider: 'opencode-go',
          context_window: 256_000,
          discoveredBy: 'pi',
        },
        { id: 'opencode-go/newer-model', provider: 'opencode-go', discoveredBy: 'pi' },
      ],
      MODELS,
      '2026-12-10T00:00:00.000Z',
    )
    const kept = second.find((entry) => entry.id === 'opencode-go/new-fast')
    const added = second.find((entry) => entry.id === 'opencode-go/newer-model')
    expect(kept?.firstSeenAt).toBe('2026-12-01T00:00:00.000Z')
    expect(kept?.lastSeenAt).toBe('2026-12-10T00:00:00.000Z')
    expect(kept?.context_window).toBe(256_000)
    expect(added?.firstSeenAt).toBe('2026-12-10T00:00:00.000Z')
  })

  it('ignores missing or corrupt overlay files without failing', () => {
    const dir = makeTempDir()
    const file = discoveredModelsPath(dir)
    expect(readDiscoveredModels(file)).toEqual([])
    writeFileSync(file, '{not-json', 'utf8')
    expect(readDiscoveredModels(file)).toEqual([])
  })

  it('never causes st models route to auto-adopt unrouted discovered models', () => {
    const policy = JSON.parse(
      readFileSync(join(import.meta.dirname, 'fixtures', 'policy.json'), 'utf8'),
    ) as LaunchPolicy
    const baseCatalog = new Catalog(MODELS, { overlayPath: null })
    const overlayCatalog = new Catalog(MODELS, {
      discovered: [
        {
          id: 'claude-experimental-99',
          name: 'Claude Experimental 99',
          provider: 'claude',
          family: 'claude-experimental',
          firstSeenAt: '2026-12-11T00:00:00.000Z',
          discoveredBy: 'claude-code',
        },
        {
          id: 'openai/gpt-99-untested',
          name: 'GPT-99 Untested',
          provider: 'codex',
          family: 'gpt-99',
          firstSeenAt: '2026-12-11T00:00:00.000Z',
          discoveredBy: 'pi',
        },
      ],
    })

    const baseRoute = route(
      policy,
      baseCatalog,
      { role: 'implementation' },
      null,
      '2026-12-11T12:00:00Z',
    )
    const overlayRoute = route(
      policy,
      overlayCatalog,
      { role: 'implementation' },
      null,
      '2026-12-11T12:00:00Z',
    )
    expect(overlayRoute).toEqual(baseRoute)
    expect(JSON.stringify(overlayRoute)).not.toContain('claude-experimental-99')
    expect(JSON.stringify(overlayRoute)).not.toContain('gpt-99-untested')
  })

  it('uses current family aliases while preserving explicit model and provider choices', () => {
    const catalog = new Catalog(MODELS, { overlayPath: null })
    for (const [alias, id] of Object.entries({
      codex: 'codex/gpt-6.2-sol',
      'codex-sol': 'codex/gpt-6.2-sol',
      'codex-astra': 'codex/gpt-6.3-astra',
      'codex-luna': 'codex/gpt-6-luna',
      'codex-terra': 'codex/gpt-6.1-terra',
      'gpt-6.1-terra': 'codex/gpt-6.1-terra',
      'gpt-6.1-sol': 'codex/gpt-6.1-sol',
      'openai/gpt-6.1-terra': 'openai/gpt-6.1-terra',
      gemini: 'gemini-4-neon-medium',
      'flash-lite': 'gemini-3.5-flash-lite',
      'go-glm': 'opencode-go/glm-5.4',
      'go-minimax': 'opencode-go/minimax-m4',
      'go-kimi': 'opencode-go/kimi-k3.1-pro',
      'go-qwen': 'opencode-go/qwen4-max',
    })) {
      expect(catalog.get(alias)?.id).toBe(id)
    }
    for (const model of MODELS) {
      expect(catalog.get(model.id)?.id).toBe(model.id)
      for (const alias of model.aliases) expect(catalog.get(alias)?.id).toBe(model.id)
    }
  })

  it('registers Codex GPT-6.3 Astra and GPT-6.2 models with expected aliases and context windows', () => {
    const catalog = new Catalog(MODELS, { overlayPath: null })

    const astra63 = catalog.get('codex/gpt-6.3-astra')
    expect(astra63).toMatchObject({
      id: 'codex/gpt-6.3-astra',
      provider: 'codex',
      family: 'gpt',
      context_window: 272000,
      max_output_tokens: 128000,
    })
    expect(catalog.resolve('codex-6.3-astra')).toBe('codex/gpt-6.3-astra')
    expect(catalog.resolve('gpt-6.3-astra')).toBe('codex/gpt-6.3-astra')

    const sol62 = catalog.get('codex/gpt-6.2-sol')
    expect(sol62).toMatchObject({
      id: 'codex/gpt-6.2-sol',
      provider: 'codex',
      family: 'gpt',
      context_window: 500000,
      max_output_tokens: 128000,
    })
    expect(catalog.resolve('codex-6.2-sol')).toBe('codex/gpt-6.2-sol')
    expect(catalog.resolve('gpt-6.2-sol')).toBe('codex/gpt-6.2-sol')

    const astra62 = catalog.get('codex/gpt-6.2-astra')
    expect(astra62).toMatchObject({
      id: 'codex/gpt-6.2-astra',
      provider: 'codex',
      family: 'gpt',
      context_window: 272000,
      max_output_tokens: 128000,
    })
    expect(catalog.resolve('codex-6.2-astra')).toBe('codex/gpt-6.2-astra')
    expect(catalog.resolve('gpt-6.2-astra')).toBe('codex/gpt-6.2-astra')
  })
})
