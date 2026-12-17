// Dedicated, single-purpose Worker. Its config contains public project device
// grants only. Never ship the records file or any service/agent credentials.
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const { AICO_PROJECT_RECORDS_CONFIG } = process.env
const [name, ...projects] = process.argv.slice(2)
if (!/^[a-z][a-z0-9-]+$/.test(name ?? '') || !projects.length)
  throw new Error('Supply a dedicated Worker name and the complete list of enrolled projects.')
const source = JSON.parse(
  readFileSync(
    AICO_PROJECT_RECORDS_CONFIG ?? join(homedir(), '.config/aico/project-records.json'),
    'utf8',
  ),
)
const grants = {}
for (const project of projects) {
  const cfg = source.projects[project]
  if (!Number.isSafeInteger(cfg?.repoId) || !/^[a-z0-9][a-z0-9._-]*$/.test(project))
    throw new Error('Unknown project')
  const room = hash('aico-team-v1:' + project + ':' + cfg.repoId)
  grants[room] = {}
  for (const { publicKey, authors, expiresAt } of Object.values(cfg.devices)) {
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))
      continue
    const der = Buffer.from(publicKey, 'base64')
    if (
      createPublicKey({ format: 'der', type: 'spki', key: der }).asymmetricKeyType !== 'ed25519' ||
      !Array.isArray(authors) ||
      !authors.every((a) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(a))
    )
      throw new Error('Check device public key and author configuration')
    grants[room][hash(der)] = { publicKey, authors, expiresAt }
  }
}

// Write only to an operator-owned temporary config outside the repository.
console.log(
  JSON.stringify({
    name,
    main: join(import.meta.dirname, 'worker.mjs'),
    compatibility_date: '2026-06-01',
    workers_dev: true,
    preview_urls: false,
    vars: { GRANTS: JSON.stringify(grants) },
    durable_objects: { bindings: [{ name: 'ROOMS', class_name: 'TeamRoom' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['TeamRoom'] }],
  }),
)
