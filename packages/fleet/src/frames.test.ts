import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Decoder, encodeFrame, MAX_FRAME_BYTES, MAX_WINDOW_BYTES, parseFrame } from './frames'

const fixtures = JSON.parse(
  readFileSync(new URL('../../../contracts/fleet-frames-fixtures.json', import.meta.url), 'utf8'),
) as { name: string; valid: boolean; frame: unknown }[]
const schema = JSON.parse(
  readFileSync(new URL('../../../contracts/fleet-frames.schema.json', import.meta.url), 'utf8'),
)
describe('fleet frame drift fixtures', () => {
  it.each(fixtures)('$name', ({ valid, frame }) => {
    if (!valid) expect(() => parseFrame(frame)).toThrow()
    else {
      expect(parseFrame(frame)).toEqual(frame)
      const decoder = new Decoder()
      const bytes = encodeFrame(parseFrame(frame))
      expect(decoder.push(bytes.subarray(0, 3))).toEqual([])
      expect(decoder.push(bytes.subarray(3))).toEqual([frame])
    }
  })
  it('keeps every frame kind and channel op in the schema and fixture corpus', () => {
    const types = schema.oneOf.flatMap(
      (variant: { properties: { type: { const?: string; enum?: string[] } } }) =>
        variant.properties.type.enum ?? [variant.properties.type.const],
    )
    expect(new Set(types)).toEqual(
      new Set(['hello', 'auth', 'control', 'event', 'sync', 'terminal-view']),
    )
    for (const type of types)
      expect(fixtures.some((f) => f.valid && (f.frame as { type: string }).type === type)).toBe(
        true,
      )
    const ops = schema.oneOf
      .map((variant: { properties: { op?: { const?: string } } }) => variant.properties.op?.const)
      .filter((op: string | undefined): op is string => Boolean(op))
    expect(new Set(ops)).toEqual(new Set(['open', 'data', 'window', 'end', 'close']))
    for (const op of ops)
      expect(fixtures.some((f) => f.valid && (f.frame as { op?: string }).op === op)).toBe(true)
    const windowVariant = schema.oneOf.find(
      (variant: { properties: { op?: { const?: string } } }) =>
        variant.properties.op?.const === 'window',
    )
    expect(windowVariant).toMatchObject({
      additionalProperties: false,
      required: ['type', 'id', 'op', 'bytes'],
      properties: {
        bytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_WINDOW_BYTES,
        },
      },
    })
  })
  it('rejects non-finite, non-integer, out-of-range, and extra-field window frames', () => {
    for (const invalid of [
      { type: 'control', id: 'c-1', op: 'window', bytes: 0 },
      { type: 'control', id: 'c-1', op: 'window', bytes: -10 },
      { type: 'control', id: 'c-1', op: 'window', bytes: 1.5 },
      { type: 'control', id: 'c-1', op: 'window', bytes: Number.NaN },
      { type: 'control', id: 'c-1', op: 'window', bytes: Number.POSITIVE_INFINITY },
      { type: 'control', id: 'c-1', op: 'window', bytes: Number.NEGATIVE_INFINITY },
      { type: 'control', id: 'c-1', op: 'window', bytes: '1024' },
      { type: 'control', id: 'c-1', op: 'window', bytes: MAX_WINDOW_BYTES + 1 },
      { type: 'control', id: 'c-1', op: 'window', bytes: 1024, extra: 1 },
    ]) {
      expect(() => parseFrame(invalid)).toThrow()
    }
  })
  it('refuses oversize frames before allocating their payload', () => {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(MAX_FRAME_BYTES + 1)
    expect(() => new Decoder().push(header)).toThrow('too large')
  })
})
