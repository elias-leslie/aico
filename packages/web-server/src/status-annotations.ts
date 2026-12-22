import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileDurable } from '@aico/shared/durable-file'
import { maskKnownSecrets } from '@aico/shared/secrets'
import type { StatusAsset } from '@aico/shared/status-assets'
import { objectBody, requiredString } from './http'
import { HttpError } from './tether'

type Annotation = Partial<
  Pick<StatusAsset, 'label' | 'group' | 'project' | 'expected' | 'dependsOn'>
>
const assetId = { pattern: /^[^\s\p{Cc}]+$/u, max: 512 }

/** Owner-only display metadata. These records cannot grant access, change
 * health, schedule checks, or affect the retention of a discovered asset. */
export class AssetAnnotations {
  private readonly path: string
  constructor(dir: string) {
    this.path = join(dir, 'status-assets.json')
  }

  private read(): Map<string, Annotation> {
    try {
      return new Map(Object.entries(JSON.parse(readFileSync(this.path, 'utf8'))))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
      throw new HttpError(503, 'Asset annotations could not be read.')
    }
  }

  apply(assets: StatusAsset[]): StatusAsset[] {
    const records = this.read()
    if (!records.size) return assets
    const result = assets.map((asset) => {
      const annotation = records.get(asset.id)
      records.delete(asset.id)
      if (!annotation) return asset
      return {
        ...asset,
        ...annotation,
        project: asset.project || annotation.project,
        expected: asset.expected || annotation.expected,
        dependsOn: [...new Set([...(asset.dependsOn ?? []), ...(annotation.dependsOn ?? [])])],
      }
    })
    for (const [id, item] of records) {
      result.push({
        id,
        label: item.label ?? id,
        kind: 'data',
        source: 'Inventory',
        state: 'unknown',
        detail: 'No current discovery report for this asset.',
        ...item,
      })
    }
    return result
  }

  update(input: unknown, assets: StatusAsset[]) {
    const body = objectBody(input)
    const id = requiredString(body, 'id', assetId)
    const records = this.read()
    if (body.op === 'clear') {
      if (!records.delete(id)) throw new HttpError(404, 'No annotation for this asset.')
    } else if (body.op === 'set') {
      const existing = assets.find((a) => a.id === id)
      if (!existing && !id.startsWith('manual:'))
        throw new HttpError(422, 'Use a discovered ID, or manual:<name> to register a new asset.')
      const fields = objectBody(body.fields)
      const next = { ...records.get(id) }
      if (!Object.keys(fields).length) throw new HttpError(422, 'Provide an inventory field.')
      for (const key of Object.keys(fields)) {
        if (key === 'dependsOn') {
          const ids = fields[key]
          if (
            !Array.isArray(ids) ||
            ids.some(
              (dep) => typeof dep !== 'string' || dep === id || !assets.some((a) => a.id === dep),
            )
          )
            throw new HttpError(422, 'Choose other known assets as dependencies.')
          next.dependsOn = [...new Set<string>(ids)]
          continue
        }
        if (key !== 'label' && key !== 'group' && key !== 'project' && key !== 'expected')
          throw new HttpError(422, 'Unsupported inventory field.')
        const value = requiredString(fields, key, { max: 160, pattern: /^[^\p{Cc}]+$/u }).trim()
        if (
          !value ||
          maskKnownSecrets(value) !== value ||
          (key === 'project' && !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(value))
        )
          throw new HttpError(422, 'Use a plain label or project ID.')
        if ((key === 'project' || key === 'expected') && existing?.[key] && existing[key] !== value)
          throw new HttpError(422, 'This field comes from the discovery source.')
        next[key] = value
      }
      if (!existing && !next.label) throw new HttpError(422, 'A manual asset needs a label.')
      records.set(id, next)
    } else throw new HttpError(422, 'Choose set or clear.')
    writeFileDurable(this.path, JSON.stringify(Object.fromEntries(records), null, 2) + '\n', {
      mode: 0o600,
    })
    return { id, annotation: records.get(id) ?? null }
  }
}
