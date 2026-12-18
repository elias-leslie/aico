// One ephemeral text turn through the installed Codex subscription. Keep auth
// inside Codex and disable environment access. Do not load the user's project.
import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { AskOutcome } from './outcomes'

// Codex merges tables, so mcp_servers={} leaves configured servers active, and
// `-c mcp_servers."a.b".enabled=false` breaks Codex's dotted key-path parser.
// Emit one TOML inline-table override (parsed with a real TOML parser and deep-merged).
// Only server names leave tomllib. An absent config is an empty config.
async function disableMcpServers(cwd: string): Promise<string[]> {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const { stdout } = await promisify(execFile)(
    'python3',
    [
      '-I',
      '-c',
      `import json, sys, tomllib
try:
    with open(sys.argv[1], 'rb') as config:
        servers = tomllib.load(config).get('mcp_servers', {})
except FileNotFoundError:
    servers = {}
print(json.dumps(list(servers.keys())))`,
      resolve(cwd, home, 'config.toml'),
    ],
    { timeout: 5000 },
  )
  const names = JSON.parse(stdout) as string[]
  if (!names.length) return []
  return [
    '-c',
    `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(',')}}`,
  ]
}

export async function codexAnswer(
  bin: string,
  model: string,
  system: string,
  text: string,
  request: { schema?: unknown; effort?: string },
  cwd: string,
  watch: { arm: () => void; signal: AbortSignal },
  dispatch: () => void,
) {
  const tokens = { input: 0, output: 0 }
  let servers: string[]
  try {
    servers = await disableMcpServers(cwd)
  } catch {
    // An unreadable or malformed config may hide servers. Never echo parser errors.
    return {
      outcome: { kind: 'error' as const, model, detail: 'Could not isolate Codex MCP servers.' },
      tokens,
    }
  }
  dispatch()
  const child = spawn(
    bin,
    [
      'app-server',
      '-c',
      'project_doc_max_bytes=0',
      ...servers,
      '-c',
      'skills.include_instructions=false',
      '-c',
      'web_search="disabled"',
      ...[
        'apps',
        'plugins',
        'shell_tool',
        'unified_exec',
        'image_generation',
        'hooks',
        'memories',
        'remote_plugin',
      ].flatMap((name) => ['--disable', name]),
    ],
    { cwd, stdio: ['pipe', 'pipe', 'pipe'], signal: watch.signal },
  )
  const lines = createInterface({ input: child.stdout })
  const send = (id: number, method: string, params: unknown) =>
    child.stdin.write(JSON.stringify({ method, id, params }) + '\n')
  let answer = ''
  let threadId = ''
  let stage = 'initialize'
  function failure(error?: { message?: string; codexErrorInfo?: unknown }) {
    // Only return known categories, never server text that may contain private inputs.
    const code = error?.codexErrorInfo
    const info = typeof code === 'object' ? JSON.stringify(code) : String(code)
    const description = info + ' ' + (error?.message ?? '')
    const outcome: AskOutcome = {
      kind: 'error',
      model,
      detail: 'Codex could not complete ' + stage + '.',
    }
    if (/unauthorized|authentication|sign[ -]?in|login required|\b401\b/i.test(description))
      outcome.provider_unavailable = 'auth'
    else if (/LimitExceeded|usage limit|rate limit|\b429\b/i.test(description))
      outcome.provider_unavailable = 'quota'
    else if (
      /modelNotFound|unknown model|model.{0,60}(?:not supported|not found|does not exist)/i.test(
        description,
      )
    )
      outcome.detail = 'Unknown model'
    return { outcome, tokens }
  }
  const name = model.slice(model.indexOf('/') + 1)
  child.on('error', () => lines.close())
  child.stdin.on('error', () => lines.close())
  child.stdout.on('data', watch.arm)
  child.stderr.on('data', watch.arm)
  try {
    watch.arm()
    send(1, 'initialize', {
      clientInfo: { name: 'aico', title: 'Aico', version: '1' },
      capabilities: { experimentalApi: true },
    })
    for await (const line of lines) {
      const event = JSON.parse(line)
      const { id, result, method, params } = event
      if (event.error) return failure(event.error)
      if (id !== undefined && method) return failure()
      if (id === 1) {
        child.stdin.write('{"method":"initialized"}\n')
        stage = 'account/read'
        send(4, stage, { refreshToken: false })
      } else if (id === 4) {
        if (result?.account?.type !== 'chatgpt') return failure({ codexErrorInfo: 'unauthorized' })
        stage = 'thread/start'
        send(2, stage, {
          model: name,
          allowProviderModelFallback: false,
          ephemeral: true,
          cwd,
          sandbox: 'read-only',
          approvalPolicy: 'never',
          baseInstructions: system,
          environments: [],
          dynamicTools: [],
          selectedCapabilityRoots: [],
          runtimeWorkspaceRoots: [],
        })
      } else if (id === 2) {
        if (result.model !== name)
          return {
            outcome: {
              kind: 'model_swap' as const,
              requested: model,
              served: String(result.model),
            },
            tokens,
          }
        threadId = result.thread.id
        stage = 'turn/start'
        send(3, stage, {
          threadId,
          model: name,
          effort: request.effort,
          outputSchema: request.schema,
          environments: [],
          input: [{ type: 'text', text, text_elements: [] }],
        })
      } else if (id === 3) stage = 'turn'
      if (!threadId || params?.threadId !== threadId) continue
      if (method === 'model/rerouted')
        return {
          outcome: {
            kind: 'model_swap' as const,
            requested: model,
            served: String(params.toModel),
          },
          tokens,
        }
      if (
        (method === 'item/started' || method === 'item/completed') &&
        !['userMessage', 'reasoning', 'agentMessage', 'plan'].includes(params.item.type)
      )
        return {
          outcome: {
            kind: 'tool_denied' as const,
            model,
            detail: 'Unexpected action in a text-only response.',
          },
          tokens,
        }
      if (method === 'thread/tokenUsage/updated') {
        tokens.input = params.tokenUsage.total.inputTokens
        tokens.output = params.tokenUsage.total.outputTokens
      }
      if (method === 'item/completed' && params.item.type === 'agentMessage')
        answer = params.item.text
      if (method === 'turn/completed')
        return params.turn.status === 'completed' && answer
          ? { outcome: { text: answer }, tokens }
          : failure(params.turn.error)
    }
  } catch {
    return failure()
  } finally {
    child.stdout.off('data', watch.arm)
    child.stderr.off('data', watch.arm)
    child.stdin.end()
    lines.close()
  }
  return failure()
}
