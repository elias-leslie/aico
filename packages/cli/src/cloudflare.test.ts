import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain ESM script, no types
import * as cf from '../../../native/cloudflare/cloudflare.mjs'

describe('st cloudflare', () => {
  it('derives the RFC 7636 S256 challenge', () => {
    expect(cf.challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    )
  })

  it('reads the reply for the request id from JSON or an event stream', () => {
    const msg = { jsonrpc: '2.0', id: 2, result: { ok: true } }
    expect(cf.parseRpc(JSON.stringify(msg), 'application/json', 2)).toEqual(msg)
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`
    expect(cf.parseRpc(sse, 'text/event-stream', 2)).toEqual(msg)
    expect(() => cf.parseRpc(sse, 'text/event-stream', 9)).toThrow('No reply')
    expect(() => cf.parseRpc('invalid remote reply', 'application/json', 9)).toThrow(
      /^Invalid JSON\.$/,
    )
    expect(() => cf.parseRpc('data: invalid remote reply', 'text/event-stream', 9)).toThrow(
      /^Invalid JSON\.$/,
    )
  })

  it('builds execute code that quotes the path and projects server side', () => {
    const code = cf.requestCode({ path: '/zones?name=a"b', project: cf.projections.zones })
    expect(code).toContain('cloudflare.request({ method: "GET", path: "/zones?name=a\\"b" })')
    expect(code).toContain('return (')
    expect(cf.requestCode({ method: 'POST', path: '/x', body: { a: 1 } })).toContain(
      'body: {"a":1}',
    )
  })

  it('requests only DNS, Access and Tunnel scopes plus read basics', () => {
    const scopes = cf.DEFAULT_SCOPES.split(' ')
    expect(scopes).toEqual(
      expect.arrayContaining(['dns.write', 'access-app.write', 'argotunnel.write']),
    )
    expect(scopes.some((s: string) => /^(zone\.write|account\.write|workers|r2|d1)/.test(s))).toBe(
      false,
    )
  })
})

describe('Cloudflare profiles', () => {
  const profile = ['--profile', 'seeyousunday']
  const personal = 'cloudflare-mcp-oauth'
  const named = personal + '-seeyousunday'
  const account = '1'.repeat(32)
  const other = '2'.repeat(32)
  const zone = '3'.repeat(32)
  const launch = fileURLToPath(new URL('../../../native/cloudflare/st-cloudflare', import.meta.url))
  const saved = {
    profile: 'seeyousunday',
    account_id: account,
    scope: 'account:read dns.read',
    access_token: 'synthetic',
    expires_at: 0,
    refresh_token: 'synthetic',
  }
  let dir: string, aico: string, calls: string, pending: string
  const executions: { account_id: string; code: string }[] = []
  let accounts: unknown
  let zoneAccount: string
  const mocked = vi.fn(async (url: string, init: RequestInit) => {
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/.well-known/oauth-authorization-server'))
      return json({ token_endpoint: 'https://oauth.invalid/token' })
    if (url === 'https://oauth.invalid/token')
      return json({ access_token: 'synthetic', expires_in: 3600 })
    const { method, params, id } = JSON.parse(String(init.body))
    if (method !== 'tools/call') return json({ id, result: {} })
    const args = params.arguments
    if (params.name === 'execute') executions.push(args)
    const value = args.code?.includes('/accounts?')
      ? accounts
      : args.code?.includes('/zones?')
        ? { zones: [{ name: 'unit.example', id: zone }] }
        : args.code?.includes('r.result?.account?.id')
          ? { success: true, id: zone, account: zoneAccount }
          : { success: true }
    return json({ id, result: { content: [{ text: JSON.stringify(value) }] } })
  })
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cf-profile-'))
    calls = join(dir, 'actions')
    aico = join(dir, 'fake-aico')
    pending = join(dir, 'st-cloudflare-login-seeyousunday.json')
    // Record only the selected login name. Never echo arguments, input or environment.
    writeFileSync(
      aico,
      `#!/usr/bin/env bash
set -eu
test "$1" = logins
test -z "${'${CLOUDFLARE_MCP_OAUTH:-}'}"
case "$2" in
run) test "$3" = --with; echo "${'${4%=*}'}" >> "$XDG_RUNTIME_DIR/actions" ;;
show) exit 1 ;;
set|rotate) cat >/dev/null; echo "$2 $3" >> "$XDG_RUNTIME_DIR/actions" ;;
*) exit 1 ;;
esac
`,
      { mode: 0o700 },
    )
    vi.stubEnv('AICO_BIN', aico)
    vi.stubEnv('XDG_RUNTIME_DIR', dir)
    vi.stubEnv('CLOUDFLARE_MCP_URL', undefined)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', undefined)
    vi.stubGlobal('fetch', mocked)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    executions.length = 0
    zoneAccount = account
    accounts = { success: true, result: [{ id: account }], result_info: { count: 1, per_page: 2 } }
    mocked.mockClear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  it('launches the one selected login, whether the flag comes first or last', () => {
    const run = (...args: string[]) =>
      spawnSync(launch, args, {
        env: {
          PATH: '/usr/bin:/bin',
          AICO_NODE: process.execPath,
          AICO_BIN: aico,
          XDG_RUNTIME_DIR: dir,
          CLOUDFLARE_MCP_OAUTH: 'must not inherit',
        },
      }).status
    expect(run('status')).toBe(0)
    expect(run(...profile, 'tunnels')).toBe(0)
    expect(run('zones', '--profile=seeyousunday')).toBe(0)
    expect(run('status', '--profile', 'other')).not.toBe(0)
    expect(run('status', '--profile=')).not.toBe(0)
    expect(run('status', '--profile', '--raw')).not.toBe(0)
    expect(run('status', '--raw=--profile', 'seeyousunday')).not.toBe(0)
    expect(run('status', ...profile, ...profile)).not.toBe(0)
    expect(run('login', ...profile)).not.toBe(0)
    expect(run('dns', ...profile)).not.toBe(0)
    expect(run('status', '--account', 'invalid')).not.toBe(0)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([personal, named, named])
  })

  it('rejects missing, mismatched or overbroad settings before making any request', async () => {
    await expect(cf.main([...profile, 'login'])).rejects.toThrow(/account/)
    await expect(
      cf.main([...profile, 'login', '--account', account, '--scopes', 'dns.write']),
    ).rejects.toThrow(/read/)
    await expect(cf.main([...profile, 'status'])).rejects.toThrow(/signed in/)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify({ ...saved, profile: undefined }))
    await expect(cf.main([...profile, 'status'])).rejects.toThrow(/profile/)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    await expect(cf.main(['status'])).rejects.toThrow(/profile/)
    await expect(cf.main([...profile, 'status', '--account', other])).rejects.toThrow(/account/)
    await expect(cf.main([...profile, 'dns'])).rejects.toThrow(/zone/)
    await expect(cf.main([...profile, 'call', 'execute'])).rejects.toThrow(/api GET/)
    await expect(
      cf.main([...profile, 'call', 'docs', '--json', JSON.stringify({ account_id: other })]),
    ).rejects.toThrow(/account/)
    for (const path of [
      `/accounts/${other}`,
      `/accounts/${account}/members`,
      `/accounts/${account}/billing`,
      `/accounts/${account}/../${other}`,
      `/zones?account.id=${other}`,
      `/zones?account_id=${other}`,
    ])
      await expect(cf.main([...profile, 'api', 'GET', path])).rejects.toThrow()
    await expect(cf.main([...profile, 'api', 'POST', '/zones'])).rejects.toThrow(/read-only/)
    expect(mocked).not.toHaveBeenCalled()
    expect(existsSync(calls)).toBe(false)
  })

  it('keeps the account selection on refresh, zone lookup and DNS read', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    await cf.main(['dns', '--zone', 'unit.example', ...profile])
    expect(readFileSync(calls, 'utf8').trim()).toBe('rotate ' + named)
    expect(executions.map((a) => a.account_id)).toEqual([account, account, account])
    expect(executions[0].code).toContain('/accounts?per_page=2')
    expect(executions[1].code).toContain(`/zones?name=unit.example&account.id=${account}`)
    expect(executions[2].code).toContain(`/zones/${zone}/dns_records`)
  })

  it('does not save or use a refreshed grant if its account list changed', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    accounts = { success: true, result: [{ id: account }, { id: other }] }
    await expect(cf.main([...profile, 'tunnels'])).rejects.toThrow(/only/)
    expect(executions).toHaveLength(1)
    expect(executions[0].code).toContain('/accounts?per_page=2')
    expect(existsSync(calls)).toBe(false)
  })

  it('checks zone ownership before reading a direct records path', async () => {
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, expires_at: Date.now() + 3600000 }),
    )
    zoneAccount = other
    const command = [...profile, 'api', 'GET', `/zones/${zone}/dns_records`]
    await expect(cf.main(command)).rejects.toThrow(/belong/)
    expect(executions).toHaveLength(1)
    expect(executions[0].code).not.toContain('dns_records')
    zoneAccount = account
    await cf.main(command)
    expect(executions[2].code).toContain('dns_records')
  })

  it('ignores unrelated callback requests so the pending approval remains usable', () => {
    const redirect = 'http://127.0.0.1:4567/callback'
    const req = {
      method: 'GET',
      headers: { host: '127.0.0.1:4567' },
      url: '/callback?state=test&code=example',
    }
    for (const change of [
      { method: 'POST' },
      { headers: { host: 'anything.example' } },
      { url: '/else?state=test&code=example' },
      { url: '/callback?state=wrong&code=example' },
      { url: '/callback?state=test' },
    ])
      expect(cf.callbackUrl({ ...req, ...change }, redirect, 'test')).toBeNull()
    expect(cf.callbackUrl(req, redirect, 'test')).toBe(redirect + '?state=test&code=example')
  })

  it('preserves the original personal login, default zone and refresh destination', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify({ ...saved, profile: undefined }))
    await expect(cf.main(['dns'])).rejects.toThrow('No zone')
    expect(readFileSync(calls, 'utf8').trim()).toBe('rotate ' + personal)
    expect(executions[0].code).toContain('/zones?name=summitflow.dev')
  })

  it('keeps pending approvals separate and verifies exactly one selected account before saving', async () => {
    const original = join(dir, 'st-cloudflare-login.json')
    writeFileSync(original, '{}')
    const redirect_uri = 'http://127.0.0.1:4567/callback'
    const input = () => redirect_uri + '?state=test&code=example'
    const finish = (...extra: string[]) =>
      cf.main([...profile, 'finish', '-', ...extra], false, input)
    await expect(cf.main([...profile, 'finish', input()])).rejects.toThrow(/standard input/)
    await expect(finish()).rejects.toThrow('No login')
    writeFileSync(
      pending,
      JSON.stringify({
        profile: saved.profile,
        scope: saved.scope,
        account_id: account,
        state: 'test',
        redirect_uri,
      }),
    )
    await expect(finish('--account', other)).rejects.toThrow(/account/)
    expect(mocked).not.toHaveBeenCalled()
    for (const response of [
      { success: true, result: [{ id: other }] },
      { success: true, result: [{ id: account }, { id: other }] },
      { success: true, result: [{ id: account }], result_info: { total_count: 2 } },
      { success: true, result: [{ id: account }], result_info: { total_pages: 2 } },
    ]) {
      accounts = response
      await expect(finish()).rejects.toThrow(/only/)
      expect(existsSync(calls)).toBe(false)
    }
    accounts = { success: true, result: [{ id: account }], result_info: { count: 1, per_page: 2 } }
    await finish()
    expect(readFileSync(calls, 'utf8').trim()).toBe('set ' + named)
    expect(existsSync(pending)).toBe(false)
    expect(readFileSync(original, 'utf8')).toBe('{}')
  })
})
