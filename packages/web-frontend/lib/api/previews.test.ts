// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchPreviews,
  formatPreviewUrl,
  isSafePreviewUrl,
  type PreviewItem,
  pickSelectedPreview,
  previewOwnerLabel,
  resolveViewportDimensions,
  sortPreviews,
} from './previews'

const makePreview = (overrides: Partial<PreviewItem> = {}): PreviewItem => ({
  id: 'kasadis-gem:seeyousunday:hero',
  project_id: 'seeyousunday',
  slug: 'hero',
  host: 'kasadis-gem',
  port: 3100,
  url: 'https://seeyousunday-hero.summitflow.dev',
  branch: 'nate/hero',
  owner_email: 'nate@example.com',
  owner_name: 'Nate Freeman',
  title: 'Hero layout',
  created_at: '2026-11-08T10:00:00Z',
  updated_at: '2026-11-08T10:05:00Z',
  ...overrides,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('preview viewport presets and rotate math', () => {
  it('resolves phone, tablet, fill, rotated, and forced-fill on phone', () => {
    expect(resolveViewportDimensions('phone', false, false)).toEqual({
      width: 390,
      height: 844,
      rotatable: true,
    })
    expect(resolveViewportDimensions('phone', true, false)).toEqual({
      width: 844,
      height: 390,
      rotatable: true,
    })
    expect(resolveViewportDimensions('tablet', false, false)).toEqual({
      width: 820,
      height: 1180,
      rotatable: true,
    })
    expect(resolveViewportDimensions('tablet', true, false)).toEqual({
      width: 1180,
      height: 820,
      rotatable: true,
    })
    expect(resolveViewportDimensions('fill', true, false)).toEqual({
      width: null,
      height: null,
      rotatable: false,
    })
    // Phone form factor always fills the viewport and disables rotation.
    expect(resolveViewportDimensions('phone', false, true)).toEqual({
      width: null,
      height: null,
      rotatable: false,
    })
  })
})

describe('preview URL safety, owner badges, and ordering', () => {
  it('accepts only http(s) URLs and formats them compactly', () => {
    expect(isSafePreviewUrl('https://sys-map.summitflow.dev/')).toBe(true)
    expect(isSafePreviewUrl('http://127.0.0.1:3100')).toBe(true)
    expect(isSafePreviewUrl('javascript:alert(1)')).toBe(false)
    expect(isSafePreviewUrl('data:text/html,<h1>x</h1>')).toBe(false)
    expect(isSafePreviewUrl('')).toBe(false)
    expect(formatPreviewUrl('https://sys-map.summitflow.dev/')).toBe(
      'sys-map.summitflow.dev',
    )
  })

  it('labels the current user as you and collaborators by name', () => {
    const nate = makePreview()
    expect(previewOwnerLabel(nate, 'nate@example.com', true)).toBe('you')
    expect(previewOwnerLabel(nate, 'kasadis@example.com', false)).toBe(
      'Nate Freeman',
    )
    expect(
      previewOwnerLabel(
        makePreview({ owner_email: null, owner_name: null }),
        null,
        false,
      ),
    ).toBe('you')
  })

  it('sorts preferred project and host first, then newest updated_at, and picks selected cleanly', () => {
    const older = makePreview({
      id: 'p1',
      project_id: 'aico',
      host: 'davion-sidarli',
      updated_at: '2026-11-08T09:00:00Z',
    })
    const preferred = makePreview({
      id: 'p2',
      project_id: 'seeyousunday',
      host: 'nate-mbp',
      updated_at: '2026-11-08T08:00:00Z',
    })
    const otherHost = makePreview({
      id: 'p3',
      project_id: 'seeyousunday',
      host: 'kasadis-gem',
      updated_at: '2026-11-08T12:00:00Z',
    })
    const sorted = sortPreviews([older, otherHost, preferred], {
      preferredProject: 'seeyousunday',
      preferredHost: 'nate-mbp',
    })
    expect(sorted.map((p) => p.id)).toEqual(['p2', 'p3', 'p1'])
    expect(pickSelectedPreview(sorted, 'p3')?.id).toBe('p3')
    expect(pickSelectedPreview(sorted, 'missing')?.id).toBe('p2')
  })

  it('filters unsafe URLs from /api/previews responses', async () => {
    const safe = makePreview()
    const unsafe = makePreview({ id: 'bad', url: 'javascript:alert(1)' })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [safe, unsafe],
              total: 2,
              agentBrowserUrl: 'https://browser.summitflow.dev',
            }),
            { status: 200 },
          ),
      ),
    )
    const result = await fetchPreviews({ project: 'seeyousunday' })
    expect(result.items.map((item) => item.id)).toEqual([safe.id])
    expect(result.agentBrowserUrl).toBe('https://browser.summitflow.dev')
  })
})
