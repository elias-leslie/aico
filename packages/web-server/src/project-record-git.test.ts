import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PROJECT_RECORD_BRANCH } from './collab-state-sync'
import { type ProjectRecordRow, WebStore } from './db'
import type { RecordProject } from './project-record-config'
import { decodeChange, signedRecord } from './project-record-format'
import {
  gitRunner,
  RecordsAccessError,
  RecordsBlocked,
  RecordsOffline,
  syncProjectRecords,
} from './project-record-git'

const url = 'https://github.com/team/records.git'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'record-git-'))
  const repo = join(root, 'remote.git')
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  execFileSync('git', ['init', '--bare', '-q', repo])
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const project: RecordProject = {
    id: 'app',
    repoId: 1234,
    repoUrl: repo,
    scope: 'app:1234',
    owner: 'alice',
    patLoginName: 'project-login',
    members: new Map(),
    devices: new Map([
      ['hub', { id: 'device', role: 'editor', key: publicKey, authors: ['alice', 'bob'] }],
    ]),
  }
  const stores: WebStore[] = []
  const marker = 'synthetic-login-' + randomUUID()
  function hub(hostName: string) {
    const dataDir = join(root, hostName)
    const store = new WebStore(join(dataDir, 'web.db'), { hostName })
    stores.push(store)
    const options = {
      store,
      dataDir,
      now: Date.now,
      allowLocalRepo: true,
      secrets: { hasSecret: () => true, readSecret: () => marker },
      fetchFn: async () =>
        Response.json({ id: 1234, full_name: 'team/records', private: true, fork: false }),
    }
    function save(author = 'alice', parent?: ProjectRecordRow) {
      const row = signedRecord(
        {
          schema: 'aico.project.v1',
          project: project.id,
          repo: project.repoId,
          kind: 'decision',
          id: parent ? decodeChange(parent.document).id : randomUUID(),
          device: 'device',
          author,
          at: Date.now(),
          parents: parent ? [parent.version] : [],
          data: { title: 'Vote', body: 'Café 🌊' },
        },
        privateKey,
      )
      store.appendProjectRecord(project.scope, () => row)
      return row
    }
    return {
      store,
      save,
      options,
      sync: (authorize: (rows: ProjectRecordRow[], receiving: boolean) => void = vi.fn()) =>
        syncProjectRecords(project, options, authorize),
    }
  }
  onTestFinished(() => {
    vi.unstubAllEnvs()
    for (const store of stores) store.close()
    rmSync(root, { recursive: true, force: true })
  })
  // Only file transport is possible. Count command names, never arguments or environment.
  writeFileSync(
    join(root, 'git'),
    `#!/bin/bash
set -eu
export PATH="\${PATH#*:}" GIT_ALLOW_PROTOCOL=file
echo "$1" >> "$HOME/commands"
case "$1" in
  cat-file)
    if [[ -f "$HOME/truncate" ]]; then git "$@" | head -c -1; exit 0; fi
    ;;
  push|ls-remote|fetch)
    case "$*$(env)$(git config --local --includes --list)" in
      *synthetic-login-*|*'Authorization: Basic '*) exit 1 ;;
    esac
    if [[ -f "$HOME/failure" ]]; then cat "$HOME/failure" >&2; exit 1; fi
    if [[ "$1" == ls-remote && -f "$HOME/probe" ]]; then
      "$HOME/probe" "$2"
      if [[ "$2" == --symref ]]; then exit 0; fi
    fi
    set -- "\${@/#origin/$HOME/remote.git}"
    ;;
esac
exec git "$@"
`,
    { mode: 0o700 },
  )
  vi.stubEnv('HOME', root)
  vi.stubEnv('XDG_CONFIG_HOME', root)
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, '.gitconfig'))
  vi.stubEnv('PATH', root + ':' + process.env.PATH)
  const commands = () => readFileSync(join(root, 'commands'), 'utf8').trim().split('\n')
  return { project, hub, git, root, commands, marker }
}

it('reauthenticates the stripped new-ref lookup with the fresh login only for this repository', async () => {
  const { project, hub, root, marker } = fixture()
  project.repoUrl = url
  const a = hub('one')
  a.save()
  const refreshed = 'synthetic-login-' + randomUUID()
  let reads = 0
  a.options.secrets.readSecret = () => (++reads === 1 ? marker : refreshed)
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const response = (value: string) => digest('username=x-access-token\npassword=' + value + '\n\n')
  writeFileSync(join(root, '.gitconfig'), '[core]\n hooksPath = ' + root + '\n')
  // Same boundary as git_outgoing.outgoing._git. The nested Git process
  // checks the helper's reply privately. The hook sees only an exit status.
  writeFileSync(
    join(root, 'pre-push'),
    `#!/bin/bash
set -eu
read -r local_ref local_oid remote_ref old
[[ "$old" =~ ^0+$ ]]
for key in \${!GIT_@}; do unset "$key"; done
PATH="$HOME:$PATH" git ls-remote --symref "$2" HEAD
echo checked > "$HOME/checked"
`,
    { mode: 0o700 },
  )
  writeFileSync(
    join(root, 'probe'),
    `#!/bin/bash
set -euo pipefail
url='${url}'
[[ "$(git config --get-urlmatch credential.useHttpPath "$url")" == true ]]
[[ "$(git config --get-urlmatch http.followRedirects "$url")" == false ]]
helper=$(git config --get-urlmatch credential.helper "$url")
[[ "$helper" == '!'* ]]
check() {
  local actual
  actual=$(printf 'protocol=%s\\nhost=%s\\npath=%s\\n\\n' "$1" "$2" "$3" |
    sh -c "\${helper:1} $4" | sha256sum)
  [[ "\${actual%% *}" == "$5" ]]
}
expected='${response(marker)}'
if [[ "$1" == --symref ]]; then expected='${response(refreshed)}'; fi
check https github.com team/records.git get "$expected"
check https github.com team/records.git/other get '${digest('quit=true\n\n')}'
check https github.com.invalid team/records.git get '${digest('quit=true\n\n')}'
check http github.com team/records.git get '${digest('quit=true\n\n')}'
check https github.com team/records.git store '${digest('')}'
check https github.com team/records.git erase '${digest('')}'
`,
    { mode: 0o700 },
  )
  await a.sync()
  expect(readFileSync(join(root, 'checked'), 'utf8')).toContain('checked')
  const dir = join(a.options.dataDir, 'project-record-repos', 'app-1234')
  expect(existsSync(join(dir, 'aico-records.auth'))).toBe(false)
  const config = readFileSync(join(dir, 'config'), 'utf8')
  expect(
    [marker, refreshed, 'credential.helper', 'extraHeader'].some((value) => config.includes(value)),
  ).toBe(false)
})

it('separates access and configuration failures from outages without forwarding diagnostics', async () => {
  const { hub, project, root, marker } = fixture()
  project.repoUrl = url
  const a = hub('one')
  a.save()
  for (const [reason, kind] of [
    ['Authentication failed', RecordsAccessError],
    ['The requested URL returned error: 403', RecordsAccessError],
    ['bad config line', RecordsAccessError],
    ['Could not resolve host', RecordsOffline],
    ['The requested URL returned error: 503', RecordsOffline],
  ] as const) {
    writeFileSync(join(root, 'failure'), reason)
    await expect(a.sync()).rejects.toBeInstanceOf(kind)
    expect(
      existsSync(join(a.options.dataDir, 'project-record-repos', 'app-1234', 'aico-records.auth')),
    ).toBe(false)
  }
  a.options.fetchFn = async () => {
    throw new Error(marker)
  }
  const error = await a.sync().catch((error: unknown) => error)
  expect(error).toBeInstanceOf(RecordsOffline)
  expect(String(error).includes(marker)).toBe(false)
  a.options.fetchFn = async () => new Response(null, { status: 401 })
  await expect(a.sync()).rejects.toBeInstanceOf(RecordsAccessError)
  expect(a.store.projectRecords(project.scope)[0].state).toBe('saved')
})

it('fails closed on a refused outgoing scan without acknowledging the outbox', async () => {
  const { hub, project, root, git } = fixture()
  const a = hub('one')
  a.save()
  writeFileSync(join(root, '.gitconfig'), '[core]\n hooksPath = ' + root + '\n')
  writeFileSync(join(root, 'pre-push'), '#!/bin/sh\necho "Publication refused" >&2\nexit 1\n', {
    mode: 0o700,
  })
  await expect(a.sync()).rejects.toThrow(/outgoing/)
  expect(git('for-each-ref')).toBe('')
  expect(a.store.projectRecords(project.scope)[0].state).toBe('saved')
})

it('refuses a rewritten push destination before offering Git a login', async () => {
  const { hub, project, root, commands } = fixture()
  project.repoUrl = url
  const a = hub('one')
  a.save()
  writeFileSync(
    join(root, '.gitconfig'),
    '[url "https://example.invalid/other"]\n pushInsteadOf = ' + url + '\n',
  )
  await expect(a.sync()).rejects.toBeInstanceOf(RecordsAccessError)
  expect(commands()).not.toContain('ls-remote')
})

it('does not apply any part of a truncated object batch', async () => {
  const { hub, root, project } = fixture()
  const a = hub('one')
  const b = hub('two')
  a.save()
  a.save()
  await a.sync()
  writeFileSync(join(root, 'truncate'), '')
  await expect(b.sync()).rejects.toBeInstanceOf(RecordsBlocked)
  expect(b.store.projectRecords(project.scope)).toEqual([])
  expect(b.store.projectCheckpoint(project.scope)).toBeNull()
})

it('batches object IO and skips a repeated fetch and tree walk for a clean checkpoint', async () => {
  const { hub, commands } = fixture()
  const a = hub('one')
  const b = hub('two')
  for (let i = 0; i < 12; i++) a.save()
  await a.sync()
  await b.sync()
  expect(b.store.projectRecords('app:1234')).toHaveLength(12)
  const before = commands()
  const authorize = vi.fn()
  const documents = vi.spyOn(b.store, 'projectRecords')
  await b.sync(authorize)
  expect(authorize).toHaveBeenCalledWith([], true)
  expect(documents).not.toHaveBeenCalled()
  expect(before.filter((c) => ['fast-import', 'hash-object'].includes(c))).toEqual(['fast-import'])
  expect(before.filter((c) => c === 'cat-file')).toHaveLength(1)
  expect(commands().slice(before.length)).toEqual(['config', 'remote', 'remote', 'ls-remote'])
})

it.each(['initial', 'final'])(
  'isolates revoked edits and descendants at the %s access check',
  async (stage) => {
    const { project, hub, git } = fixture()
    const a = hub('one')
    const revoked = a.save('bob')
    const child = a.save('alice', revoked)
    a.save('alice', child)
    const independent = a.save()
    let checks = 0
    const authorize = vi.fn((rows: ProjectRecordRow[], receiving: boolean) => {
      if (receiving || (++checks === 1 && stage === 'final')) return
      if (rows.some((r) => r.version === revoked.version)) throw new RecordsBlocked('Revoked')
    })
    await expect(a.sync(authorize)).rejects.toThrow(RecordsBlocked)
    expect(a.store.projectRecords(project.scope).map((r) => r.state)).toEqual([
      'saved',
      'saved',
      'saved',
      'published',
    ])
    expect(git('ls-tree', '--name-only', PROJECT_RECORD_BRANCH)).toBe(independent.version + '.json')
    expect(git('rev-list', '--count', PROJECT_RECORD_BRANCH)).toBe('1')
    await a.sync()
    expect(git('ls-tree', '--name-only', PROJECT_RECORD_BRANCH).split('\n')).toHaveLength(4)
  },
)

it('separates GitHub CLI outages from sign-in failures without forwarding diagnostics', async () => {
  const { hub, project, root, marker } = fixture()
  project.repoUrl = url
  delete project.patLoginName
  project.githubCli = { login: 'sam', id: 456 }
  const a = hub('one')
  a.save()
  writeFileSync(join(root, 'gh'), '#!/bin/sh\ncat "$HOME/failure" >&2\nexit 1\n', { mode: 0o700 })
  for (const [reason, kind] of [
    ['error connecting to api.github.com', RecordsOffline],
    ['dial tcp: lookup api.github.com: no such host', RecordsOffline],
    ['read tcp: i/o timeout', RecordsOffline],
    ['gh: Request Timeout (HTTP 408)', RecordsOffline],
    ['gh: Too Many Requests (HTTP 429)', RecordsOffline],
    ['HTTP 502: Bad Gateway', RecordsOffline],
    ['gh: Service Unavailable (HTTP 503)', RecordsOffline],
    ['gh: Bad credentials (HTTP 401)', RecordsAccessError],
    ['gh: Forbidden (HTTP 403)', RecordsAccessError],
    ['gh: Not Found (HTTP 404)', RecordsAccessError],
    ['Run gh auth login', RecordsAccessError],
  ] as const) {
    writeFileSync(join(root, 'failure'), reason + '\n' + marker)
    const error = await a.sync().catch((error: unknown) => error)
    expect(error).toBeInstanceOf(kind)
    expect(String(error).includes(marker)).toBe(false)
  }
  expect(a.store.projectRecords(project.scope)[0].state).toBe('saved')
})

it('uses only the selected GitHub CLI account for the pinned repository and never falls back to stored logins', async () => {
  const { hub, project, root, marker } = fixture()
  project.repoUrl = url
  delete project.patLoginName
  project.githubCli = { login: 'sam', id: 456 }
  const a = hub('one')
  const readSecret = vi.spyOn(a.options.secrets, 'readSecret')
  vi.stubEnv('GH_TOKEN', 'temporary-test')
  vi.stubEnv('GITHUB_TOKEN', 'temporary-test')
  vi.stubEnv('GH_CONFIG_DIR', 'other-profile')
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/bash
set -eu
[[ -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_CONFIG_DIR:-}" ]]
case "$*" in
  'api --hostname github.com user') cat "$HOME/account" ;;
  'api --hostname github.com repos/team/records') cat "$HOME/repository" ;;
  'auth git-credential get')
    [[ "$(cat)" == $'protocol=https\\nhost=github.com\\npath=team/records.git\\nusername=sam' ]]
    echo used >> "$HOME/helper-used"
    printf 'username=sam\\npassword=%s\\n\\n' '${marker}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  const account = join(root, 'account')
  const remote = join(root, 'repository')
  writeFileSync(account, JSON.stringify({ login: 'other', id: 999 }))
  await expect(a.sync()).rejects.toThrow(/active GitHub account/)
  writeFileSync(account, JSON.stringify(project.githubCli))
  const repo = { full_name: 'team/records', fork: false, private: true, id: 1234 }
  for (const changed of [
    { private: false },
    { fork: true },
    { id: 789 },
    { full_name: 'other/repo' },
  ]) {
    writeFileSync(remote, JSON.stringify({ ...repo, ...changed }))
    await expect(a.sync()).rejects.toThrow(/private repository/)
  }
  expect(existsSync(join(root, 'helper-used'))).toBe(false)
  writeFileSync(remote, JSON.stringify(repo))
  const digest = (s: string) => createHash('sha256').update(s).digest('hex')
  writeFileSync(
    join(root, 'probe'),
    `#!/bin/bash
set -euo pipefail
helper=$(git config --get-urlmatch credential.helper '${url}')
check() {
  local answer
  answer=$(printf 'protocol=https\\nhost=github.com\\npath=%s\\nusername=%s\\n\\n' "$1" "$2" | sh -c "\${helper:1} get" | sha256sum)
  [[ "\${answer%% *}" == "$3" ]]
}
check team/records.git/extra sam '${digest('quit=true\n\n')}'
check team/records.git other '${digest('quit=true\n\n')}'
check team/records.git sam '${digest('username=sam\npassword=' + marker + '\n\n')}'
`,
    { mode: 0o700 },
  )
  a.save()
  await a.sync()
  expect(a.store.projectRecords(project.scope)[0].state).toBe('published')
  expect(readFileSync(join(root, 'helper-used'), 'utf8')).toBe('used\n')
  expect(readSecret).not.toHaveBeenCalled()
  const dir = join(a.options.dataDir, 'project-record-repos', 'app-1234')
  expect(existsSync(join(dir, 'aico-records.auth'))).toBe(false)
  expect(readFileSync(join(dir, 'config'), 'utf8')).not.toContain(marker)
})

it('does not treat a closed-pipe EPIPE on stdin as a git failure when git exits cleanly', async () => {
  const { root } = fixture()
  const run = gitRunner(root, url)
  // Exceed the pipe buffer against a git command that never reads stdin so stdin reliably emits EPIPE.
  const out = await run(['--version'], 'x'.repeat(256 * 1024))
  expect(out.toString('utf8')).toMatch(/^git version /)
})
