// Scoped macOS Lima VM controller (`aico-lima-host`).
//
// Binds 127.0.0.1 only (reached remotely only via a Cloudflare TCP tunnel),
// requires a constant-time Bearer token, and restricts every operation to
// Lima instances whose name begins with `prefix` (default `collab-`).
// Zero arbitrary shell execution, zero access to macOS user files.
//
// Because Lima's built-in `limactl snapshot` supports QEMU only (not Apple's
// fast `vz` driver), snapshots here use instant APFS copy-on-write clones
// (`cp -c` on darwin, regular copy fallback on non-APFS filesystems) of the
// stopped VM's `diffdisk`.

import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GUEST_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const SNAPSHOT_TAG = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/
const MAX_BODY_BYTES = 16 * 1024
const SNAPSHOT_SUFFIX = '.diffdisk'

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.setHeader('Cache-Control', 'no-store')
  res.end(body)
}

function sendHtml(res, status, html) {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(html))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  )
  res.end(html)
}

function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string') return false
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(hostHeader.trim())
}

function isSameLoopbackOrigin(originHeader, hostHeader) {
  if (typeof originHeader !== 'string' || !isLoopbackHost(hostHeader)) return false
  try {
    const origin = new URL(originHeader)
    return origin.protocol === 'http:' && origin.host.toLowerCase() === hostHeader.trim().toLowerCase()
  } catch {
    return false
  }
}

function renderDashboardHtml(uiNonce, hubUrl) {
  const safeHub = hubUrl.replace(/["'<>]/g, '')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Aico VM Control</title>
<style>
  :root { color-scheme: dark; --bg:#111317; --card:#191d24; --border:#2a303b; --text:#eef1f6; --muted:#9aa3b2; --ok:#3ecf8e; --off:#6b7280; --accent:#e8a948; --danger:#ef6461; }
  * { box-sizing: border-box; }
  body { margin:0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); padding:24px; }
  main { max-width:680px; margin:0 auto; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:18px; }
  h1 { margin:0; font-size:19px; font-weight:600; }
  .sub { margin:4px 0 0; color:var(--muted); font-size:13px; }
  .links { display:flex; gap:8px; flex-wrap:wrap; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:12px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  .name { font-size:15px; font-weight:600; }
  .meta { color:var(--muted); font-size:12.5px; margin-top:2px; }
  .chip { display:inline-flex; align-items:center; gap:6px; font-size:12px; padding:2px 9px; border-radius:999px; border:1px solid var(--border); }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--off); }
  .running .dot { background:var(--ok); }
  .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
  button, a.btn { cursor:pointer; font:inherit; font-size:13px; padding:6px 12px; border-radius:7px; border:1px solid var(--border); background:#222832; color:var(--text); text-decoration:none; }
  button.primary, a.btn.primary { background:var(--accent); color:#111; border-color:var(--accent); font-weight:600; }
  button:disabled { opacity:.5; cursor:default; }
  #msg { margin:10px 0 14px; font-size:13px; color:var(--muted); min-height:18px; }
  #msg.err { color:var(--danger); }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Aico VM Control</h1>
      <p class="sub">Start your collab VM when you work, stop it anytime to free Mac RAM &amp; battery.</p>
    </div>
    <div class="links">
      <a class="btn primary" href="http://localhost:3002" target="_blank" rel="noopener">Open Local Aico</a>
      <a class="btn" href="${safeHub}" target="_blank" rel="noopener">Remote Aico</a>
    </div>
  </header>
  <div id="msg" role="status"></div>
  <div id="list">Loading VMs…</div>
</main>
<script>
const NONCE = ${JSON.stringify(uiNonce)};
const listEl = document.getElementById('list');
const msgEl = document.getElementById('msg');
let busy = false;

function fmtGiB(bytes) {
  return bytes ? (bytes / (1024 ** 3)).toFixed(1) + ' GB' : '—';
}
function setMsg(text, err = false) {
  msgEl.textContent = text;
  msgEl.className = err ? 'err' : '';
}
async function call(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Aico-Lima-Token': NONCE, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
async function act(name, action, payload) {
  if (busy) return;
  busy = true;
  setMsg(action + ' ' + name + '…');
  render(lastGuests);
  try {
    await call('/ui/guests/' + encodeURIComponent(name) + '/' + action, 'POST', payload);
    setMsg('Done: ' + action + ' ' + name + '.');
  } catch (e) {
    setMsg(e.message || 'Action failed', true);
  } finally {
    busy = false;
    await refresh();
  }
}
let lastGuests = [];
function render(guests) {
  lastGuests = guests;
  if (!guests.length) {
    listEl.innerHTML = '<div class="card"><div class="meta">No collab VMs found yet. Run collab-join.sh to create one.</div></div>';
    return;
  }
  listEl.innerHTML = '';
  for (const g of guests) {
    const running = g.status === 'running';
    const card = document.createElement('section');
    card.className = 'card ' + (running ? 'running' : 'stopped');
    const row = document.createElement('div');
    row.className = 'row';
    const info = document.createElement('div');
    const n = document.createElement('div'); n.className = 'name'; n.textContent = g.name;
    const m = document.createElement('div'); m.className = 'meta';
    m.textContent = (g.cpus || '?') + ' CPU · ' + fmtGiB(g.memoryBytes) + ' RAM · ' + fmtGiB(g.diskBytes) + ' disk';
    info.append(n, m);
    const chip = document.createElement('span'); chip.className = 'chip';
    const dot = document.createElement('span'); dot.className = 'dot';
    chip.append(dot, document.createTextNode(running ? 'Running' : 'Stopped (0 RAM used)'));
    row.append(info, chip);
    const actions = document.createElement('div'); actions.className = 'actions';
    const mkBtn = (label, cls, fn, disabled) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.textContent = label;
      b.disabled = busy || disabled; b.onclick = fn;
      actions.append(b);
    };
    if (running) {
      mkBtn('Stop VM (free RAM)', '', () => act(g.name, 'stop'));
      mkBtn('Restart', '', () => act(g.name, 'restart'));
    } else {
      mkBtn('Start VM', 'primary', () => act(g.name, 'start'));
      mkBtn('Take Snapshot', '', () => {
        const tag = 'snap-' + new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 12);
        void act(g.name, 'snapshots', { tag });
      });
    }
    card.append(row, actions);
    listEl.append(card);
  }
}
async function refresh() {
  try {
    const data = await call('/ui/guests');
    render(data.guests || []);
  } catch (e) {
    setMsg(e.message || 'Could not reach aico-lima-host', true);
  }
}
void refresh();
setInterval(() => { if (!busy) void refresh(); }, 5000);
</script>
</body>
</html>`
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('Body must be a JSON object'), { status: 400 }))
        }
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }))
      }
    })
  })
}

async function defaultRunLima(args, timeoutMs = 120_000) {
  const { stdout } = await execFileAsync('limactl', args, { timeout: timeoutMs })
  return stdout
}

async function copyCow(src, dst, platform = process.platform) {
  if (platform === 'darwin') {
    await execFileAsync('/bin/cp', ['-c', src, dst], { timeout: 60_000 })
    return
  }
  copyFileSync(src, dst)
}

function parseLimaList(stdout, prefix) {
  const guests = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const name = typeof entry?.name === 'string' ? entry.name : ''
    if (!name || !GUEST_NAME.test(name) || !name.startsWith(prefix)) continue
    const rawStatus = String(entry.status ?? '').toLowerCase()
    guests.push({
      name,
      status: rawStatus === 'running' ? 'running' : 'stopped',
      cpus: Number(entry.cpus ?? 0),
      memoryBytes: Number(entry.memory ?? 0),
      diskBytes: Number(entry.disk ?? 0),
      arch: typeof entry.arch === 'string' ? entry.arch : null,
      vmType: typeof entry.vmType === 'string' ? entry.vmType : null,
    })
  }
  return guests
}

export function createLimaHostServer(options) {
  const token = options.token
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('aico-lima-host requires a Bearer token of at least 16 characters')
  }
  const prefix = options.prefix ?? 'collab-'
  const limaHome = options.limaHome ?? join(homedir(), '.lima')
  const runLima = options.runLima ?? defaultRunLima
  const copyDisk = options.copyDisk ?? copyCow
  const hubUrl = options.hubUrl ?? 'https://aico.summitflow.dev'
  const uiNonce = randomBytes(32).toString('hex')

  function assertAllowedGuest(name) {
    if (!GUEST_NAME.test(name) || !name.startsWith(prefix)) {
      throw Object.assign(
        new Error(`Guest "${name}" is outside the allowed "${prefix}*" scope`),
        { status: 403 },
      )
    }
    return name
  }

  function assertTag(tag) {
    if (typeof tag !== 'string' || !SNAPSHOT_TAG.test(tag)) {
      throw Object.assign(new Error('Invalid snapshot tag'), { status: 400 })
    }
    return tag
  }

  async function listAllowedGuests() {
    const stdout = await runLima(['list', '--format', 'json'], 15_000)
    return parseLimaList(stdout, prefix)
  }

  function guestDiskPath(name) {
    const dir = join(limaHome, name)
    const diffdisk = join(dir, 'diffdisk')
    if (!existsSync(diffdisk)) {
      throw Object.assign(new Error(`No diffdisk found for ${name}`), { status: 404 })
    }
    return { dir, diffdisk, snapDir: join(dir, 'aico-snapshots') }
  }

  function listSnapshots(name) {
    const { snapDir } = guestDiskPath(name)
    if (!existsSync(snapDir)) return []
    return readdirSync(snapDir)
      .filter((file) => file.endsWith(SNAPSHOT_SUFFIX))
      .map((file) => {
        const stat = statSync(join(snapDir, file))
        return {
          tag: file.slice(0, -SNAPSHOT_SUFFIX.length),
          createdAt: stat.mtime.toISOString(),
          sizeBytes: stat.size,
        }
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  async function requireStopped(name) {
    const guests = await listAllowedGuests()
    const match = guests.find((g) => g.name === name)
    if (!match) throw Object.assign(new Error(`Unknown guest ${name}`), { status: 404 })
    if (match.status === 'running') {
      throw Object.assign(
        new Error(`Stop ${name} before creating or rolling back a vz snapshot`),
        { status: 409 },
      )
    }
  }

  return createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const rawPath = url.pathname
      const hostHeader = req.headers.host ?? ''
      const originHeader = req.headers.origin

      // Built-in on-demand local dashboard (loopback only, never cross-site).
      if (method === 'GET' && rawPath === '/') {
        if (!isLoopbackHost(hostHeader) || req.headers['sec-fetch-site'] === 'cross-site') {
          return sendJson(res, 403, { error: 'forbidden_host' })
        }
        return sendHtml(res, 200, renderDashboardHtml(uiNonce, hubUrl))
      }

      // Authenticate either via same-origin dashboard nonce (/ui/*) or Bearer API token.
      let path = rawPath
      if (rawPath.startsWith('/ui/')) {
        if (!isLoopbackHost(hostHeader)) {
          return sendJson(res, 403, { error: 'forbidden_host' })
        }
        if (originHeader !== undefined && !isSameLoopbackOrigin(originHeader, hostHeader)) {
          return sendJson(res, 403, { error: 'forbidden_origin' })
        }
        if (method !== 'GET' && !isSameLoopbackOrigin(originHeader, hostHeader)) {
          return sendJson(res, 403, { error: 'origin_required' })
        }
        const providedNonce = String(req.headers['x-aico-lima-token'] ?? '')
        if (!safeTokenEqual(providedNonce, uiNonce)) {
          return sendJson(res, 403, { error: 'invalid_ui_token' })
        }
        path = rawPath.slice(3)
      } else {
        if (originHeader !== undefined && !isSameLoopbackOrigin(originHeader, hostHeader)) {
          return sendJson(res, 403, { error: 'forbidden_origin' })
        }
        const auth = req.headers.authorization ?? ''
        const provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
        if (!safeTokenEqual(provided, token)) {
          return sendJson(res, 401, { error: 'unauthorized' })
        }
      }

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, prefix })
      }

      if (method === 'GET' && path === '/guests') {
        const guests = await listAllowedGuests()
        return sendJson(res, 200, { guests })
      }

      const actionMatch = /^\/guests\/([^/]+)\/(start|stop|restart|clone|snapshots|rollback)$/.exec(
        path,
      )
      if (actionMatch) {
        const name = assertAllowedGuest(decodeURIComponent(actionMatch[1]))
        const action = actionMatch[2]

        if (method === 'POST' && action === 'start') {
          await runLima(['start', name])
          return sendJson(res, 200, { ok: true, name, status: 'running' })
        }
        if (method === 'POST' && action === 'stop') {
          await runLima(['stop', name])
          return sendJson(res, 200, { ok: true, name, status: 'stopped' })
        }
        if (method === 'POST' && action === 'restart') {
          const guests = await listAllowedGuests()
          const match = guests.find((g) => g.name === name)
          if (match?.status === 'running') {
            await runLima(['stop', name])
          }
          await runLima(['start', name])
          return sendJson(res, 200, { ok: true, name, status: 'running' })
        }
        if (method === 'POST' && action === 'clone') {
          const body = await readJsonBody(req)
          const template = assertAllowedGuest(String(body.template ?? ''))
          const args = ['clone', template, name]
          if (Number.isInteger(body.cpus) && body.cpus >= 1 && body.cpus <= 32) {
            args.push('--cpus', String(body.cpus))
          }
          if (Number.isInteger(body.memoryGiB) && body.memoryGiB >= 1 && body.memoryGiB <= 128) {
            args.push('--memory', String(body.memoryGiB))
          }
          await runLima(args)
          return sendJson(res, 201, { ok: true, name, template })
        }
        if (method === 'GET' && action === 'snapshots') {
          return sendJson(res, 200, { name, snapshots: listSnapshots(name) })
        }
        if (method === 'POST' && action === 'snapshots') {
          const body = await readJsonBody(req)
          const tag = assertTag(body.tag)
          await requireStopped(name)
          const { diffdisk, snapDir } = guestDiskPath(name)
          mkdirSync(snapDir, { recursive: true, mode: 0o700 })
          const target = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
          if (existsSync(target)) {
            return sendJson(res, 409, { error: `Snapshot "${tag}" already exists` })
          }
          await copyDisk(diffdisk, target)
          const stat = statSync(target)
          return sendJson(res, 201, {
            tag,
            createdAt: stat.mtime.toISOString(),
            sizeBytes: stat.size,
          })
        }
        if (method === 'POST' && action === 'rollback') {
          const body = await readJsonBody(req)
          const tag = assertTag(body.tag)
          await requireStopped(name)
          const { diffdisk, snapDir } = guestDiskPath(name)
          const source = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
          if (!existsSync(source)) {
            return sendJson(res, 404, { error: `Snapshot "${tag}" not found` })
          }
          const tmp = `${diffdisk}.restoring`
          await copyDisk(source, tmp)
          // Atomic swap on the same APFS volume.
          const { renameSync } = await import('node:fs')
          renameSync(tmp, diffdisk)
          return sendJson(res, 200, { ok: true, name, rolledBackTo: tag })
        }
      }

      const deleteSnap = /^\/guests\/([^/]+)\/snapshots\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && deleteSnap) {
        const name = assertAllowedGuest(decodeURIComponent(deleteSnap[1]))
        const tag = assertTag(decodeURIComponent(deleteSnap[2]))
        const { snapDir } = guestDiskPath(name)
        const target = join(snapDir, `${tag}${SNAPSHOT_SUFFIX}`)
        if (!existsSync(target)) {
          return sendJson(res, 404, { error: `Snapshot "${tag}" not found` })
        }
        unlinkSync(target)
        return sendJson(res, 200, { ok: true, deleted: tag })
      }

      return sendJson(res, 404, { error: 'not_found' })
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      return sendJson(res, status, { error: error?.message ?? 'internal_error' })
    }
  })
}
