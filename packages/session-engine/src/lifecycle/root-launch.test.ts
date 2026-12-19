import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { allocateWidgetId, insertWidget } from './catalog'
import {
  initialLaunchLine,
  relaunchLine,
  rootLaunchEnvironment,
  withRootPrompt,
} from './root-launch'
import { initStore } from './testing'
import { getTui } from './tui/registry'
import type { TuiSpec } from './tui/spec'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** A tool that prints the arguments it was launched with. */
function echoTool(resume: NonNullable<TuiSpec['resume']>): TuiSpec {
  return {
    slug: 'echo-args',
    displayName: 'Echo',
    icon: '',
    accent: '',
    order: 0,
    enabled: true,
    command: ['node', '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--'],
    processName: 'node',
    resume,
  }
}

/** The arguments the launch line gives the tool for a first launch with this prompt
 * (a plain session with a launch prompt takes the same line as a root). */
async function launchedArgs(spec: TuiSpec, prompt: string): Promise<string[]> {
  const widgetId = 'echo-widget'
  let out = ''
  await withRootPrompt(widgetId, prompt, async () => {
    const line = initialLaunchLine(widgetId, spec) as string
    out = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', line], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...rootLaunchEnvironment(widgetId) },
      encoding: 'utf8',
    })
  })
  return JSON.parse(out)
}

describe('agent launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'root-launch-'))
  beforeAll(() => {
    initStore(join(dir, 'catalog.db'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it.each([
    ['pi', '--session-id', '--session'],
    ['aico-agent', '--run-id', '--resume'],
  ])(
    'hands a plain %s session its chosen ID on launch, restart and resume',
    async (slug, fresh, resume) => {
      const widgetId = allocateWidgetId()
      insertWidget(widgetId, slug)
      const tool = getTui(slug) as TuiSpec
      const spec = {
        ...tool,
        command: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({args:process.argv.slice(1),id:process.env.TETHER_AGENT_SESSION_ID}))',
          '--',
          ...tool.command.slice(1),
        ],
      }
      const run = (launch: typeof initialLaunchLine, flag: string, ...suffix: string[]) => {
        const env = rootLaunchEnvironment(widgetId)
        const id = env.AICO_ROOT_RESUME_SESSION_ID || env.AICO_ROOT_FRESH_SESSION_ID
        expect(id).toMatch(UUID)
        const output = execFileSync(
          '/bin/bash',
          ['--noprofile', '--norc', '-c', launch(widgetId, spec) as string],
          {
            env: { PATH: process.env.PATH, ...env },
            encoding: 'utf8',
          },
        )
        expect(JSON.parse(output)).toEqual({
          args: [...tool.command.slice(1), flag, id, ...suffix],
          id,
        })
        return id
      }
      const first = run(initialLaunchLine, fresh)
      expect(run(relaunchLine, fresh)).not.toBe(first)
      await withRootPrompt(
        widgetId,
        'Continue.',
        async () => {
          expect(run(initialLaunchLine, resume, '--', 'Continue.')).toBe(first)
        },
        first,
      )
    },
  )

  it('puts the prompt after `--` by default', async () => {
    const spec = echoTool({ sessionIdPattern: UUID, arguments: ['--session'] })
    expect(await launchedArgs(spec, 'hello there')).toEqual(['--', 'hello there'])
  })

  it("puts it after the tool's own flag when the adapter names one (agy's -i)", async () => {
    const spec = echoTool({
      sessionIdPattern: UUID,
      arguments: ['--conversation'],
      promptArguments: ['-i'],
    })
    expect(await launchedArgs(spec, 'hello there')).toEqual(['-i', 'hello there'])
  })
})
