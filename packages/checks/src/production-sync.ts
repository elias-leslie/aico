import { isAbsolute, normalize } from 'node:path'
import type { ReviewSourceRepo } from './deploy-source'
import { productionSnapshot } from './review-source'

type Setup = {
  actor: string
  project: string
  source: string
  checkout: string
  run(args: string[], input?: string): Promise<string>
}

// The configured sibling is a separate repository, even for guests with a
// full Review clone. The first commit contains only the approved snapshot.
// An existing path, including a dangling link, is never used as scratch.
const provision = String.raw`
import json, os, subprocess, sys, tempfile
project, actor, source, dest, *install = sys.argv[1:]
home = os.path.expanduser("~")
with open(os.path.join(home, ".config/aico/delivery.json")) as f:
    route = json.load(f)["projects"][project]
root = json.loads(subprocess.check_output([os.path.join(home, ".local/bin/st"), "projects", "show", project]))["root_path"]
parent = os.path.dirname(dest)
if (route["actor"] != actor or route["reviewHub"]["source"] != source or
    route.get("productionCheckout") != dest or dest == root or
    os.path.realpath(route["reviewHub"].get("checkout", root)) == dest or
    parent != os.path.dirname(root) or os.path.realpath(parent) != parent or
    os.path.lexists(dest)):
    print("protected")
    sys.exit()
if not install:
    print("ready")
    sys.exit()
snapshot, upstream = install
with tempfile.TemporaryDirectory(dir=parent) as scratch:
    clone = os.path.join(scratch, "site")
    os.mkdir(clone, 0o700)
    def git(*args, stdin=None):
        return subprocess.check_output(["/usr/bin/git", *args], cwd=clone, stdin=stdin,
            env={"PATH": "/usr/bin:/bin", "HOME": home, "GIT_CONFIG_GLOBAL": "/dev/null",
                 "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}).decode().strip()
    git("init", "-q", "-b", "release/public", "--template=")
    git("remote", "add", "-t", "release/public", "origin", "https://github.com/" + source + ".git")
    git("config", "push.default", "nothing")
    git("apply", "--index", "--whitespace=nowarn", "-", stdin=sys.stdin.buffer)
    if git("write-tree") != snapshot:
        sys.exit(1)
    revision = git("-c", "user.name=Aico", "-c", "user.email=aico@localhost",
                   "commit-tree", snapshot, "-m", "Sync shared Production website and tests from " + upstream)
    git("update-ref", "refs/heads/release/public", revision, "0"*40)
    if git("status", "--porcelain") or git("rev-parse", "HEAD^{tree}") != snapshot:
        sys.exit(1)
    subprocess.run(["/usr/bin/mv", "-nT", "--", clone, dest], check=True)
    if os.path.exists(clone):
        print("protected")
    else:
        print(revision)
`

function args({ project, actor, source, checkout }: Setup) {
  if (!isAbsolute(checkout) || normalize(checkout) !== checkout || /[\p{C}]/u.test(checkout))
    throw new Error('Invalid production checkout.')
  return ['/usr/bin/python3', '-I', '-B', '-c', provision, project, actor, source, checkout]
}

export async function productionDestination(options: Setup): Promise<'ready' | 'protected'> {
  const state = (await options.run(args(options))).trim()
  if (state !== 'protected' && state !== 'ready') throw new Error('Unexpected destination.')
  return state
}

export async function provisionProduction(
  options: Setup & { upstream: string; repo: ReviewSourceRepo; recheck(): Promise<void> },
) {
  const { snapshot, patch } = productionSnapshot(options.repo, options.source, options.upstream)
  await options.recheck()
  const guestBase = (
    await options.run([...args(options), snapshot, options.upstream], patch)
  ).trim()
  if (guestBase === 'protected') return
  if (!/^[a-f0-9]{40}$/.test(guestBase)) throw new Error('Could not verify production checkout.')
  return { guestBase, sourceBase: options.upstream }
}
