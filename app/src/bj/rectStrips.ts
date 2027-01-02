import type {AssemblyDocument, AssemblyLayer} from './assemblyTypes'

// Only straight, contiguous runs of visible rectangles with an identical
// cross-section. Do not pack unrelated rows, images or intentional overlays.
export function fitRectStrips(doc: AssemblyDocument, target: AssemblyLayer[],
  axis: 'x' | 'y', scale: number) {
  if (scale >= 1) return
  const source = doc.layers
  const size = axis === 'x' ? 'width' : 'height'
  const bands = new Map<string, number[]>()
  source.forEach((l, index) => {
    if (!l.visible || l.kind !== 'shape' || l.shape !== 'rect' ||
        l.x < 0 || l.y < 0 || l.x + l.width > doc.width || l.y + l.height > doc.height) return
    const key = axis === 'x' ? [l.y, l.height].join() : [l.x, l.width].join()
    const band = bands.get(key) ?? []
    band.push(index)
    bands.set(key, band)
  })
  const start = (i: number) => source[i][axis]
  const end = (i: number) => start(i) + source[i][size]
  const px = (v: number) => Math.round(v * scale)
  for (const band of bands.values()) {
    band.sort((a, b) => start(a) - start(b) || end(b) - end(a))
    for (let first = 0; first < band.length;) {
      let last = first
      while (last + 1 < band.length && Math.abs(end(band[last]) - start(band[last + 1])) < 1e-8) ++last
      if (last > first) {
        // Keep both outside edges fixed. Reserve one pixel for each remaining
        // rectangle before rounding the next internal boundary.
        let cursor = px(start(band[first]))
        const limit = px(end(band[last]))
        if (limit - cursor < last - first + 1) {
          const name = source[band[first]].name
          throw Error(`「${name}」所在的相邻色块缩小后像素不足，无法为每块保留 1 px。请调整色块宽高或净尺寸后重试。`)
        }
        for (let i = first; i <= last; ++i) {
          const layer = target[band[i]]
          const edge = Math.min(limit - (last - i), Math.max(cursor + 1, px(end(band[i]))))
          layer[axis] = cursor
          layer[size] = edge - cursor
          cursor = edge
        }
      }
      first = last + 1
    }
  }
}
