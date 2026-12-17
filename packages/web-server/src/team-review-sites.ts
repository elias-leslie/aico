import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isGlobalIp } from '@aico/shared/network-address'
import { maskKnownSecrets } from '@aico/shared/secrets'
import { objectBody } from './http'
import { configContents } from './project-record-config'
import { plainText } from './project-record-format'
import { guestPreset } from './team-presets'

interface ReviewSite {
  name: string
  origin: string
  branch?: string
}

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const privateSuffix =
  /(?:^|\.)(?:example|internal|invalid|lan|local|localhost|onion|test|home\.arpa)$/

function publicHost(hostname: string) {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
  if (isIP(host)) return isGlobalIp(host)
  return (
    host.length <= 253 &&
    host.includes('.') &&
    !privateSuffix.test(host) &&
    host.split('.').every((label) => dnsLabel.test(label))
  )
}

function label(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value ||
    value !== value.trim() ||
    /[\p{Cc}\p{Cf}\u2028\u2029]|:\/\//u.test(value)
  ) {
    throw new Error('Expected a plain review site label')
  }
  plainText(value)
  return value
}

function site(value: unknown): ReviewSite {
  const row = objectBody(value)
  if (Object.keys(row).some((key) => key !== 'name' && key !== 'origin' && key !== 'branch')) {
    throw new Error('Unexpected review site field')
  }
  const { origin } = row
  if (typeof origin !== 'string' || !URL.canParse(origin) || maskKnownSecrets(origin) !== origin) {
    throw new Error('Expected a public HTTPS origin')
  }
  const url = new URL(origin)
  if (url.origin !== origin || url.protocol !== 'https:' || !publicHost(url.hostname)) {
    throw new Error('Expected a public HTTPS origin')
  }
  const name = label(row.name)
  return Object.hasOwn(row, 'branch')
    ? { name, origin, branch: label(row.branch) }
    : { name, origin }
}

export function readTeamReviewSites(
  projectId: string,
  file = join(homedir(), '.config/aico/team-review-sites.json'),
  bundledFile?: string,
): ReviewSite[] {
  try {
    const local = configContents(file)
    const raw = local ?? (bundledFile ? configContents(bundledFile) : guestPreset('review-sites'))
    if (raw === undefined) return []
    const config = objectBody(JSON.parse(raw))
    if (Object.keys(config).length !== 1 || !Object.hasOwn(config, 'projects')) return []
    const projects = objectBody(config.projects)
    if (local === undefined && Object.keys(projects).length !== 1) return []
    if (!Object.hasOwn(projects, projectId)) return []
    const sites = projects[projectId]
    return Array.isArray(sites) ? sites.map(site) : []
  } catch {
    return []
  }
}
