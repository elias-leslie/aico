import { execFile } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  listsModel,
  parseModelTable,
  parseModelTableEntries,
  parseVersionOutput,
  probeToolModels,
  probeToolVersion,
} from './models'
import type { TuiSpec } from './spec'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

const TABLE = `provider     model                context  max-out  thinking  images
opencode-go  deepseek-v4.1-flash  1M       384K     yes       yes
openai       gpt-6-sol            400K     128K     yes       yes
`

const pi = {
  slug: 'pi',
  command: ['pi'],
  env: { PATH: '/pane/path' },
  versionArgs: ['--version'],
  modelSelection: {
    model: ['--model'],
    modelProvider: ['--provider'],
    listModels: ['--list-models'],
  },
} as unknown as TuiSpec

function answer(error: Error | null, stdout: string, stderr = ''): void {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const cb = args.at(-1) as (e: Error | null, out: string, err?: string) => void
    cb(error, stdout, stderr)
  }) as never)
}

describe('model list and version probes', () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset()
  })

  it('reads provider/model pairs and token limits under the header', () => {
    expect(parseModelTable(`Loading…\n${TABLE}`)).toEqual(
      new Set(['opencode-go/deepseek-v4.1-flash', 'openai/gpt-6-sol']),
    )
    expect(parseModelTableEntries(`Loading…\n${TABLE}`)).toEqual([
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        contextWindow: 1_000_000,
        maxOutputTokens: 384_000,
      },
      {
        id: 'openai/gpt-6-sol',
        provider: 'openai',
        model: 'gpt-6-sol',
        contextWindow: 400_000,
        maxOutputTokens: 128_000,
      },
    ])
    expect(parseModelTable('Error: something')).toBeNull()
  })

  it('extracts semver versions from varied CLI --version formats', () => {
    expect(parseVersionOutput('2.1.345 (Claude Code)\n')).toBe('2.1.345')
    expect(parseVersionOutput('codex-cli 0.174.0\n')).toBe('0.174.0')
    expect(parseVersionOutput('v1.9.1-beta.2\n')).toBe('1.9.1-beta.2')
    expect(parseVersionOutput('no version here')).toBeNull()
  })

  it('collects Agy picker IDs without turning the picker into a launch restriction', async () => {
    const agy: TuiSpec = {
      ...pi,
      command: ['agy'],
      modelSelection: { model: ['--model'], listModels: ['models'], listFormat: 'agy' },
    }
    answer(
      null,
      'Fetching available models...\ngemini-4-neon-low\tNeon (Low)\nclaude-opus-5-5-high\tOpus (High)\n',
    )
    expect(await probeToolModels(agy)).toEqual([
      { id: 'gemini-4-neon-low', model: 'Neon (Low)', provider: 'gemini' },
      { id: 'claude-opus-5-5-high', model: 'Opus (High)', provider: 'antigravity-3p' },
    ])
    expect(await listsModel(agy, 'gemini-4-neon')).toBeNull()
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('asks the tool on the pane PATH for version and models', async () => {
    answer(null, '1.9.1\n')
    expect(await probeToolVersion(pi)).toEqual({ version: '1.9.1', raw: '1.9.1' })
    expect(execFile).toHaveBeenCalledWith(
      '/bin/sh',
      ['-c', 'exec "$@"', 'aico-tool-version', 'pi', '--version'],
      expect.objectContaining({ env: expect.objectContaining({ PATH: '/pane/path' }) }),
      expect.any(Function),
    )

    answer(null, TABLE)
    expect(await listsModel(pi, 'opencode-go/deepseek-v4.1-flash')).toBe(true)
    expect(await listsModel(pi, 'nope/nope')).toBe(false)
    const discovered = await probeToolModels(pi)
    expect(discovered?.map((entry) => entry.id)).toEqual([
      'opencode-go/deepseek-v4.1-flash',
      'openai/gpt-6-sol',
    ])
    expect(execFile).toHaveBeenCalledWith(
      '/bin/sh',
      ['-c', 'exec "$@"', 'aico-list-models', 'pi', '--list-models'],
      expect.objectContaining({ env: expect.objectContaining({ PATH: '/pane/path' }) }),
      expect.any(Function),
    )
  })

  it('handles missing flags or probe failures gracefully', async () => {
    answer(new Error('no credentials'), '')
    expect(await listsModel(pi, 'nope/nope')).toBeNull()
    expect(await probeToolVersion(pi)).toEqual({ version: null, raw: null })
    answer(null, 'provider  model\n')
    expect(await listsModel(pi, 'nope/nope')).toBeNull()
    const codex = {
      ...pi,
      versionArgs: undefined,
      modelSelection: { model: ['--model'] },
    } as TuiSpec
    expect(await listsModel(codex, 'gpt-6')).toBeNull()
    expect(await probeToolVersion(codex)).toEqual({ version: null, raw: null })
    expect(execFile).toHaveBeenCalledTimes(3)
  })
})
