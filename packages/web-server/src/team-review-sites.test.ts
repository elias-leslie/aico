import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { readTeamReviewSites } from './team-review-sites'

const preview = {
  name: 'Shared preview',
  origin: 'https://test.example.org',
  branch: 'review/landing',
}
const live = { name: 'Live site', origin: 'https://www.example.com' }

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'aico-team-review-sites-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'team-review-sites.json')
  const write = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
  return { directory, file, write }
}

it('returns only the selected project’s current owner-configured sites', () => {
  const { file, write } = fixture()
  expect(readTeamReviewSites('app', file)).toEqual([])
  write({
    projects: {
      app: [preview, live],
      other: [{ name: 'Private to other', origin: 'https://other.example.com' }],
    },
  })
  expect(readTeamReviewSites('app', file)).toEqual([preview, live])
  expect(readTeamReviewSites('missing', file)).toEqual([])
  expect(readTeamReviewSites('constructor', file)).toEqual([])
  write({ projects: { app: [live], other: [preview] } })
  expect(readTeamReviewSites('app', file)).toEqual([live])
  expect(readTeamReviewSites('other', file)).toEqual([preview])
})

it('uses the signed guest preset only in the absence of local settings', () => {
  const { directory, file, write } = fixture()
  const bundle = join(directory, 'release-review-sites.json')
  const writeBundle = (projects: unknown) =>
    writeFileSync(bundle, JSON.stringify({ projects }), { mode: 0o644 })
  writeBundle({ app: [live, preview], other: [live] })
  expect(readTeamReviewSites('app', file, bundle)).toEqual([])
  writeBundle({ app: [live, preview] })
  expect(readTeamReviewSites('app', file, bundle)).toEqual([live, preview])
  expect(readTeamReviewSites('other', file, bundle)).toEqual([])
  write({ projects: { app: [preview] } })
  expect(readTeamReviewSites('app', file, bundle)).toEqual([preview])
  write({ projects: {} })
  expect(readTeamReviewSites('app', file, bundle)).toEqual([])
  writeFileSync(file, '{bad JSON')
  expect(readTeamReviewSites('app', file, bundle)).toEqual([])
  rmSync(file)
  writeBundle({ app: [{ ...preview, origin: 'https://preview.example.org?login=fixture' }] })
  expect(readTeamReviewSites('app', file, bundle)).toEqual([])
})

it.each([
  'http://test.example.org',
  'https://test.example.org/',
  'https://test.example.org/path',
  'https://test.example.org?x=1',
  'https://test.example.org#section',
  'https://member:password@test.example.org',
  'https://127.0.0.1',
  'https://[::1]',
  'https://localhost',
  'https://test.localhost',
  'https://admin.internal',
  'https://home.arpa',
  'https://test.home.arpa',
])('drops a review list containing a nonpublic or non-origin URL %s', (origin) => {
  const { file, write } = fixture()
  write({ projects: { app: [live, { ...preview, origin }], other: [live] } })
  expect(readTeamReviewSites('app', file)).toEqual([])
  expect(readTeamReviewSites('other', file)).toEqual([live])
})

it('rejects unknown fields, malformed entries, and credential-looking labels', () => {
  const { file, write } = fixture()
  for (const row of [
    { ...preview, token: 'fixture' },
    { ...preview, branch: null },
    { ...preview, name: 'Preview\nlabel' },
    { ...preview, name: 'Authorization: fixture-secret' },
    { ...preview, branch: 'https://code.example.org/path' },
    { ...preview, origin: 17 },
    [],
  ]) {
    write({ projects: { app: [row] } })
    expect(readTeamReviewSites('app', file)).toEqual([])
  }
  write({ projects: { app: { sites: [preview] } } })
  expect(readTeamReviewSites('app', file)).toEqual([])
  write({ projects: { app: [preview] }, unrelated: [live] })
  expect(readTeamReviewSites('app', file)).toEqual([])
})

it('treats malformed JSON, symlinks and writable settings as unconfigured', () => {
  const { directory, file, write } = fixture()
  writeFileSync(file, '{bad JSON')
  expect(readTeamReviewSites('app', file)).toEqual([])
  write({ projects: { app: [preview] } })
  const link = join(directory, 'link')
  symlinkSync(file, link)
  expect(readTeamReviewSites('app', link)).toEqual([])
  chmodSync(file, 0o662)
  expect(readTeamReviewSites('app', file)).toEqual([])
})
