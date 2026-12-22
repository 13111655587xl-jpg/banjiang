/** Render a user-supplied SVG in an isolated image context for the proof and vision model. */
export async function directionProof(file: File): Promise<Blob> {
  if (file.type !== 'image/svg+xml' && !/\.svg$/i.test(file.name)) return file
  if (file.size > 35_000_000) throw Error('SVG 方向稿超过 35 MB')
  const xml = new DOMParser().parseFromString(await file.text(), 'image/svg+xml')
  const svg = xml.documentElement
  if (!(svg instanceof SVGSVGElement) || xml.querySelector('parsererror')) throw Error('无法读取 SVG 方向稿')
  for (const image of svg.querySelectorAll('image')) {
    const href = image.getAttribute('href') || image.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || ''
    if (!/^data:image\/(png|jpeg|webp);base64,/i.test(href)) throw Error('请将 SVG 中的位图内嵌后导入')
  }
  const viewBox = svg.viewBox.baseVal
  const pixelLength = (name: string, fallback: number) => {
    const raw = svg.getAttribute(name) || ''
    return /^\d+(?:\.\d+)?(?:px)?$/.test(raw) ? Math.round(parseFloat(raw)) : Math.round(fallback)
  }
  const width = pixelLength('width', viewBox.width), height = pixelLength('height', viewBox.height)
  if (!(width >= 64 && height >= 64 && width <= 6000 && height <= 6000 && width * height <= 12_000_000)) {
    throw Error('SVG 方向稿须提供像素尺寸或 viewBox，边长 64–6000 像素，总计不超过 1200 万像素')
  }
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  const isolatedImage = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' })
  const url = URL.createObjectURL(isolatedImage)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('无法建立 SVG 预览画布')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(image, 0, 0)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('SVG 预览生成失败')), 'image/png'))
  } finally {
    URL.revokeObjectURL(url)
  }
}
