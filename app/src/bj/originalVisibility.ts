import type {AssemblyLayer, AssemblyDocument} from './assemblyTypes'
import type {Raster} from './imaging'

export type OriginalVisibility = {
  id: string
  name: string
  status: 'empty-in-trim' | 'fully-covered' | 'exposed'
}

// Use only the actual placed alpha. Two layers of the same colour can still
// be independent. Partial transparency does not count as an opaque cover.
export function inspectOriginals(
  {width, height}: Pick<AssemblyDocument, 'width' | 'height'>,
  layers: ReadonlyArray<{layer: AssemblyLayer; raster: Raster}>,
): OriginalVisibility[] {
  const first = layers.findIndex(({layer}) => layer.visible && layer.sourceRule === 'original')
  if (first < 0) return []
  const results: OriginalVisibility[] = []
  // One byte per trim pixel, independent of layer count. A topmost original
  // needs no mask if there are no originals below it.
  const opaque = first < layers.length - 1 ? new Uint8Array(width * height) : undefined
  for (let i = layers.length - 1; i >= first; --i) {
    const {layer, raster: r} = layers[i]
    if (!layer.visible) continue
    const original = layer.sourceRule === 'original'
    const left = Math.max(0, r.left), top = Math.max(0, r.top)
    const right = Math.min(width, r.left + r.width), bottom = Math.min(height, r.top + r.height)
    let inTrim = false, exposed = false
    scan: for (let y = top; y < bottom; ++y) {
      let offset = ((y - r.top) * r.width + left - r.left) * 4 + 3
      for (let x = left; x < right; ++x, offset += 4) {
        const alpha = r.rgba[offset]
        if (!alpha) continue
        const pixel = y * width + x
        if (original) {
          inTrim = true
          if (!opaque?.[pixel]) {
            exposed = true
            if (i === first) break scan
          }
        }
        if (alpha === 255 && opaque && i > first) opaque[pixel] = 1
      }
    }
    if (original) results.push({
      id: layer.id, name: layer.name,
      status: !inTrim ? 'empty-in-trim' : exposed ? 'exposed' : 'fully-covered',
    })
  }
  return results.reverse()
}
