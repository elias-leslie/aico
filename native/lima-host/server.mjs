#!/usr/bin/env node
// Standalone CLI entrypoint for `aico-lima-host` on macOS.
// Reads its Bearer token from AICO_LIMA_HOST_TOKEN_FILE (mode 0600) or
// AICO_LIMA_HOST_TOKEN and listens strictly on 127.0.0.1.

import { readFileSync } from 'node:fs'
import { createLimaHostServer } from './lima-host.mjs'

function loadToken() {
  const file = process.env.AICO_LIMA_HOST_TOKEN_FILE?.trim()
  if (file) return readFileSync(file, 'utf8').trim()
  return process.env.AICO_LIMA_HOST_TOKEN?.trim() ?? ''
}

const port = Number(process.env.AICO_LIMA_HOST_PORT || 7489)
const prefix = process.env.AICO_LIMA_PREFIX?.trim() || 'collab-'
const limaHome = process.env.LIMA_HOME?.trim() || undefined
const hubUrl = process.env.AICO_HUB_URL?.trim() || undefined

const server = createLimaHostServer({
  token: loadToken(),
  prefix,
  limaHome,
  hubUrl,
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[aico-lima-host] listening on http://127.0.0.1:${port} (prefix=${prefix}*)`)
})
