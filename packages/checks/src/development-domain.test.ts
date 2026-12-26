import { expect, it, vi } from 'vitest'
import { ReviewUnavailable } from './deploy-source'
import { verifyDevelopmentDomain } from './development-domain'

const route = {
  project: 'seeyousunday',
  actor: 'hunt',
  worker: 'seeyousunday-development-hunt',
  hostname: 'hunt.seeyousunday.com',
}
const zone = {
  id: 'a'.repeat(32),
  name: 'seeyousunday.com',
  status: 'active',
  account: { id: 'b'.repeat(32) },
}
const domain = {
  id: 'one',
  zone_id: zone.id,
  hostname: route.hostname,
  service: route.worker,
  enabled: true,
  previews_enabled: false,
  environment: 'production',
}
const other = { ...domain, id: 'two', service: 'other', hostname: 'other.seeyousunday.com' }
const page = (result: unknown[], number = 1, total = result.length) =>
  JSON.stringify({
    success: true,
    result,
    result_info: { page: number, count: result.length, total_count: total },
  })

function reader(...results: string[]) {
  return vi.fn(async (_project: string, _path: string) => {
    const next = results.shift()
    if (!next) throw new Error('Private error text')
    return next
  })
}

it('matches the service and active zone through the project profile across pages', async () => {
  const read = reader(page([zone]), page([other], 1, 2), page([domain], 2, 2))
  await verifyDevelopmentDomain(route, read)
  const path = '/accounts/' + zone.account.id + '/workers/domains?per_page=100&page='
  expect(read.mock.calls).toEqual([
    [route.project, '/zones?name=seeyousunday.com'],
    [route.project, path + '1'],
    [route.project, path + '2'],
  ])
})

it('skips unrelated projects and rejects swapped routes before looking up metadata', async () => {
  const read = reader()
  await verifyDevelopmentDomain({ ...route, project: 'other' }, read)
  await expect(verifyDevelopmentDomain({ ...route, actor: 'nate' }, read)).rejects.toThrow(
    ReviewUnavailable,
  )
  expect(read).not.toHaveBeenCalled()
})

it.each([
  [page([{ ...zone, name: 'wrong.com' }]), page([domain])],
  [page([zone], 1, 2), page([domain])],
  [page([zone]), page([other])],
  [page([zone]), page([{ ...domain, enabled: false }])],
  [page([zone]), page([{ ...domain, previews_enabled: true }])],
  [page([zone]), page([{ ...domain, environment: 'staging' }])],
  [page([zone]), page([{ ...domain, zone_id: 'c'.repeat(32) }])],
  [page([zone]), page([domain], 1, 2), page([{ ...other, hostname: route.hostname }], 2, 2)],
  [page([zone]), page([domain], 1, 2), page([{ ...other, service: route.worker }], 2, 2)],
  [page([zone]), page([domain], 1, 2), page([domain], 2, 2)],
  [page([zone]), page([domain], 1, 2), page([], 2, 2)],
  [page([zone]), page([domain], 1, 2), page([other], 2, 3)],
  [page([zone]), page([domain], 1, 2), page([other], 1, 2)],
  [page([zone]), page([domain], 1, 2)],
  [page([zone]), JSON.stringify({ success: true, result: [domain] })],
])('rejects conflicting or incomplete account metadata %#', async (...pages) => {
  await expect(verifyDevelopmentDomain(route, reader(...pages))).rejects.toThrow(
    /^Cannot verify the private Worker domain\./,
  )
})
