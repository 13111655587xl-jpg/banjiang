import { buildTxt2, buildTySh } from './psdText'
import { writePsd, type PsdNode } from './psd'
import { composite, cropImg, createImg, fitInto, loadImg, resizeImg, trimTransparent, type Img, type Raster } from './imaging'
import { ornament, paintOrnament } from './ornament'
import { reconcileText, type TextPreview } from './textPreview'
import { inspectOriginals } from './originalVisibility'
import { shiftHue } from './localRepair'
import { assemblyFonts, splitSizes, type AssemblyAsset, type AssemblyAssets, type AssemblyDocument, type AssemblyDirection, type AssemblyLayer, type ReferenceSize, type SplitSize } from './assemblyTypes'
import type { PsdExpected } from './backend'

const hex = /^#[\da-f]{6}$/i
/** 生成素材的 source 字段以此开头（见 AssemblyApp.generate），用于识别“原素材槽位里放了生成图”。 */
export const GENERATED_SOURCE_PREFIX = '独立生成'
const roles = ['background', 'product', 'artwork', 'text', 'shape']
const object = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('工程格式无效'); return v as Record<string, unknown> }
function number(v: unknown, min: number, max: number, label: string): number { if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw Error(`${label}超出范围（${min}–${max}）`); return v }
function string(v: unknown, max: number, label: string): string { if (typeof v !== 'string' || v.length > max) throw Error(`${label}无效或过长`); return v }
function color(v: unknown): string { if (typeof v !== 'string' || !hex.test(v)) throw Error('颜色须为 #RRGGBB'); return v }
export function blankAssembly(): AssemblyDocument {
  return { schema: 'banjiang-assembly.v1', name: '我的包装设计', width: 1800, height: 900, widthMm: 200, heightMm: 100, ppi: 72, background: '#ffffff', layers: [
    { id: 'product', name: '独立产品图', kind: 'image', role: 'product', visible: true, x: 900, y: 230, width: 740, height: 530, prompt: '白色压纹卫生纸产品，两卷，一卷直立一卷横放，柔和棚拍光，完整轮廓，无文字。' },
    { id: 'title', name: '产品名称', kind: 'text', role: 'text', visible: true, x: 110, y: 420, width: 650, height: 100, text: '自然柔软', font: 'SourceHanSansSC-Bold', size: 85, color: '#7651ff' },
    { id: 'spec', name: '数量规格', kind: 'text', role: 'text', visible: true, x: 1450, y: 190, width: 260, height: 80, text: '14卷装', font: 'SourceHanSansSC-Medium', size: 58, color: '#c6aa2b' },
  ] }
}
export function validateAssembly(value: unknown): AssemblyDocument {
  const d = object(value)
  if (d.schema !== 'banjiang-assembly.v1') throw Error('不是版匠素材拼接工程（banjiang-assembly.v1）')
  const width = number(d.width, 64, 6000, '画布宽度'), height = number(d.height, 64, 6000, '画布高度')
  if (!Number.isInteger(width) || !Number.isInteger(height) || width * height > 12_000_000) throw Error('画布须为整数且不超过1200万像素')
  if (!Array.isArray(d.layers) || d.layers.length > 80) throw Error('工程最多80个图层')
  const ids = new Set<string>()
  const layers: AssemblyLayer[] = d.layers.map(raw => {
    const l = object(raw), id = string(l.id, 100, '图层ID')
    if (!id || id === '__canvas' || ids.has(id)) throw Error('图层ID重复或无效'); ids.add(id)
    if (!['image', 'text', 'shape'].includes(String(l.kind)) || !roles.includes(String(l.role))) throw Error('图层类型无效')
    const kind = l.kind as AssemblyLayer['kind']
    if ((kind === 'text' && l.role !== 'text') || (kind === 'image' && !['product', 'background', 'artwork'].includes(String(l.role)))) throw Error('图层用途与类型不一致')
    const layer: AssemblyLayer = { id, name: string(l.name, 100, '图层名称'), kind, role: l.role as AssemblyLayer['role'], visible: l.visible !== false,
      x: number(l.x, -6000, 12000, '横坐标'), y: number(l.y, -6000, 12000, '纵坐标'), width: number(l.width, 1, 6000, '图层宽度'), height: number(l.height, 1, 6000, '图层高度') }
    if (layer.width * layer.height > 16_000_000) throw Error('单层尺寸过大')
    if (l.relation !== undefined) layer.relation = string(l.relation, 700, '元素关系')
    if (l.source !== undefined) layer.source = string(l.source, 20000, '素材来源')
    if (l.prompt !== undefined) layer.prompt = string(l.prompt, 6000, '素材描述')
    if (l.hue !== undefined) layer.hue = number(l.hue, -180, 180, '色相')
    if (l.sourceRule !== undefined) {
      if (kind !== 'image') throw Error(`「${layer.name}」不是图片层，不能设置素材来源要求`)
      if (l.sourceRule !== 'original' && l.sourceRule !== 'generate') throw Error(`「${layer.name}」素材来源要求须为 original 或 generate`)
      layer.sourceRule = l.sourceRule
    }
    if (l.fit !== undefined) { if (kind !== 'image' || l.fit !== 'box') throw Error(`「${layer.name}」素材摆放方式无效`); layer.fit = 'box' }
    if (l.splitSize !== undefined) {
      if (layer.fit !== 'box' || !l.assetId || !splitSizes.includes(l.splitSize as SplitSize)) throw Error('整幅拆层尺寸或素材无效')
      layer.splitSize = l.splitSize as SplitSize
    }
    if (kind === 'image' && l.assetId !== undefined) { const a = string(l.assetId, 100, '素材ID'); if (['__proto__', 'constructor', 'prototype'].includes(a)) throw Error('素材ID无效'); layer.assetId = a }
    if (kind === 'text') {
      layer.text = string(l.text, 1000, '文字'); layer.font = string(l.font, 100, '字体')
      if (!assemblyFonts.some(f => f.ps === layer.font)) throw Error(`暂不支持字体 ${layer.font}`)
      layer.size = number(l.size, 4, 1000, '字号'); layer.color = color(l.color)
      if (l.leading !== undefined) layer.leading = number(l.leading, 4, 1600, '行距')
      if (l.tracking !== undefined && l.tracking !== 0) layer.tracking = Math.round(number(l.tracking, -200, 1000, '字距'))
    }
    if (kind === 'shape') {
      if (!['rect', 'ellipse', 'rounded'].includes(String(l.shape))) throw Error('形状类型无效')
      layer.shape = l.shape as AssemblyLayer['shape']; layer.fill = color(l.fill)
      if (l.fill2 !== undefined) layer.fill2 = color(l.fill2)
      if (l.radius !== undefined) layer.radius = number(l.radius, 0, 3000, '圆角')
    }
    return layer
  })
  const widthMm = d.widthMm !== undefined ? number(d.widthMm, 10, 2000, '物理宽度(mm)') : undefined
  const heightMm = d.heightMm !== undefined ? number(d.heightMm, 10, 2000, '物理高度(mm)') : undefined
  return { schema: 'banjiang-assembly.v1', name: string(d.name, 100, '工程名称'), width, height, ...(widthMm !== undefined ? { widthMm } : {}), ...(heightMm !== undefined ? { heightMm } : {}), ppi: number(d.ppi, 36, 600, '分辨率'), background: color(d.background), layers, ...(d.artDirection !== undefined ? { artDirection: string(d.artDirection, 1500, '整稿视觉设定') } : {}) }
}
/** 画布比例与参考图相差超过此比例即视为规划错误（例如横图被规划成竖图），拒绝而不是拉伸。 */
export const REFERENCE_ASPECT_TOLERANCE = 0.03
/** AI 规划的图层上限（不含画布底色）。提示词和解析共用这一个数；手动编辑的工程仍按 validateAssembly 的 80 层上限。 */
export const MAX_PLANNED_LAYERS = 40
export function checkReferenceSize(reference: ReferenceSize): ReferenceSize {
  const width = number(reference.width, 64, 6000, '参考图宽度'), height = number(reference.height, 64, 6000, '参考图高度')
  if (!Number.isInteger(width) || !Number.isInteger(height) || width * height > 12_000_000) throw Error(`参考图 ${width}×${height} 超出可组装范围（整数、单边64–6000、不超过1200万像素）`)
  return { width, height }
}
/**
 * 把规划结果的画布锁定为参考图的实际像素尺寸。
 * 规划画布与参考图同比例时按比例换算所有坐标、尺寸和字号；比例不一致时直接报错，不做变形拉伸。
 */
export function fitToReference(input: AssemblyDocument, reference: ReferenceSize): AssemblyDocument {
  const d = validateAssembly(input), ref = checkReferenceSize(reference)
  if (d.width === ref.width && d.height === ref.height) return d
  const sx = ref.width / d.width, sy = ref.height / d.height
  const flipped = ref.width !== ref.height && d.width !== d.height && (ref.width > ref.height) !== (d.width > d.height)
  if (flipped) throw Error(`规划画布 ${d.width}×${d.height} 与参考图 ${ref.width}×${ref.height} 横竖方向相反，已拒绝该规划，请重新规划`)
  if (Math.abs(sx / sy - 1) > REFERENCE_ASPECT_TOLERANCE) throw Error(`规划画布 ${d.width}×${d.height} 与参考图 ${ref.width}×${ref.height} 比例不一致，已拒绝该规划，请重新规划`)
  const s = Math.sqrt(sx * sy), r1 = (v: number) => Math.round(v * 10) / 10
  const layers = d.layers.map(l => {
    const next: AssemblyLayer = { ...l, x: Math.round(l.x * sx), y: Math.round(l.y * sy), width: Math.max(1, Math.round(l.width * sx)), height: Math.max(1, Math.round(l.height * sy)) }
    // Map shared shape edges once. Rounding the origin and extent independently
    // opens seams. Split sheets, in contrast, must keep the same scale when moved.
    if (l.kind === 'shape') {
      next.width = Math.max(1, Math.round((l.x + l.width) * sx) - next.x)
      next.height = Math.max(1, Math.round((l.y + l.height) * sy) - next.y)
    }
    if (l.size !== undefined) next.size = Math.max(4, r1(l.size * s))
    if (l.leading !== undefined) next.leading = Math.max(4, r1(l.leading * s))
    if (l.radius !== undefined) next.radius = r1(l.radius * s)
    return next
  })
  return validateAssembly({ ...d, width: ref.width, height: ref.height, layers })
}
export function parseAssemblyPlan(answer: string, reference?: ReferenceSize): AssemblyDocument {
  const start = answer.indexOf('{'), end = answer.lastIndexOf('}')
  if (start < 0 || end <= start) throw Error('没有读到布局JSON，请重试规划或导入布局文件')
  const plan = object(JSON.parse(answer.slice(start, end + 1)))
  // Adapt the seven-field object observed in a real model response only here.
  if (plan.artDirection && typeof plan.artDirection === 'object' && !Array.isArray(plan.artDirection)) {
    const parts = object(plan.artDirection)
    const keys = ['focus', 'readingOrder', 'viewpoint', 'material', 'lighting', 'color', 'valueHierarchy']
    if (Object.keys(parts).length === keys.length && keys.every(key => typeof parts[key] === 'string')) {
      plan.artDirection = keys.map(key => `${key}: ${parts[key]}`).join('\n')
    }
  }
  const document = validateAssembly(plan)
  if (document.layers.length > MAX_PLANNED_LAYERS) throw Error(`规划了 ${document.layers.length} 层，超过上限 ${MAX_PLANNED_LAYERS} 层，请重新规划`)
  return reference ? fitToReference(document, reference) : document
}
export function assemblyPlanPrompt(brief: string, reference?: ReferenceSize): string {
  const size = reference ? `参考图实际尺寸为 ${reference.width}×${reference.height} 像素：width 必须等于 ${reference.width}，height 必须等于 ${reference.height}，所有坐标和尺寸都按这张参考图的像素给出。` : 'width，height（整数64..6000，合计不超过1200万像素）。'
  const commercialFonts = assemblyFonts.filter(f => f.commercial).map(f => f.ps).join(',')
  return `依据参考图规划可编辑的二维包装正面。需求：${brief.slice(0, 4000)}。仅输出JSON，schema="banjiang-assembly.v1"，name，${size}ppi=72，background="#ffffff"，layers按从下到上。最多${MAX_PLANNED_LAYERS}层。普通文字直接text，背景纯色/渐变、底牌用shape。品牌标志（包括品牌字标、英文标准字、带造型的品牌名文字）、认证标志、条码、二维码等客户已有的素材用image层，品牌字标不要用text重排，设sourceRule="original"，不写prompt，等待用户导入原资产，绝不生成替代；需要生成的产品图、插画、背景设sourceRule="generate"。产品图image单独生成，绝不从整图裁切。reference不是可见层，不要添加完整参考图。不把品牌、产品、文字合成在一个image中。每层共同字段id唯一、name、kind、role、visible=true、x/y（文字y为第一行基线）、width/height（正数）。image：role="product"或"background"或"artwork"，sourceRule="original"或"generate"，generate时prompt具体说明独立素材内容，不写assetId；product须透明完整轮廓，background须完整不透明且不含文字/前景。text：role="text",text,font,size,color="#RRGGBB"，参考图里字距明显加宽时填tracking（字距，1/1000 em，常见50..400），font必须从免费商用跨平台字体中选择：${commercialFonts}（英文衬线可用Didot）。shape：role="shape",shape="rect"或"ellipse"或"rounded",fill="#RRGGBB",可选fill2表示纵向渐变、radius表示圆角。顶层 artDirection 必须是一个不超过1500字符的字符串，不是对象或数组，描述焦点、阅读顺序、视角、材质、主光、色彩与明暗。每个图片层的 relation 必须是一个不超过700字符的字符串，不是对象或数组。字段示例：{"artDirection":"焦点为兔子；平视；左上柔光；米白与深青。","layers":[{"id":"brand","name":"品牌字标","kind":"image","role":"artwork","visible":true,"x":50,"y":50,"width":300,"height":100,"sourceRule":"original","relation":"位于背景前，避让标题。"}]}。每个图片层填写 relation，点名它在谁前后、接触位置、阴影归属、须避让的文字及裁切边界。按画面关系分配图层，主体的自阴影和不可拆细节随主体保留。共享背景、可独立移动的装饰或投影各有唯一归属，确保组装后层次连贯。不要用几个通用圆角卡片替代复杂画面，不补写参考图里看不清的认证或功效。`
}
// 原件可大于工作画布，例如 4096 × 4096 的方形图。画布预算另行校验。
export function checkAssetSize({width, height}: ReferenceSize) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 8192 || height > 8192 || width * height > 4096 ** 2)
    throw Error('素材尺寸无效或超过限制（单边 8192，像素总数不超过 4096 × 4096）')
}
export async function makeAssemblyAsset(blob: Blob, name: string, source: string, id = `asset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`): Promise<AssemblyAsset> {
  if (blob.size > 35_000_000) throw Error('单张素材不可超过35MB')
  if (!id || id.length > 100 || ['__proto__', 'constructor', 'prototype'].includes(id)) throw Error('素材ID无效')
  string(name, 200, '素材名称'); string(source, 20000, '素材来源')
  const bytes = await blob.arrayBuffer()
  const signature = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 16))
  const ascii = (from: number, to: number) => String.fromCharCode(...signature.slice(from, to))
  const mime = signature[0] === 137 && ascii(1, 4) === 'PNG' ? 'image/png' : signature[0] === 255 && signature[1] === 216 && signature[2] === 255 ? 'image/jpeg' : ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' ? 'image/webp' : ''
  if (!mime) throw Error('素材须为实际PNG、JPEG或WebP文件')
  // Materialize fetched, file-backed and IndexedDB blobs while their backing data is available.
  blob = new Blob([bytes], { type: mime })
  const bitmap = await createImageBitmap(blob)
  const { width, height } = bitmap; bitmap.close()
  checkAssetSize({width, height})
  const image = await loadImg(blob, 8192)
  let visible = false; for (let i = 3; i < image.data.length; i += 4) if (image.data[i]) { visible = true; break }
  if (!visible) throw Error('素材完全透明，没有可见内容')
  return { id, blob, name, source, image }
}
export function validateAssemblyAsset(layer: AssemblyLayer, asset: AssemblyAsset): string | null {
  let transparent = 0, opaque = 0
  for (let i = 3; i < asset.image.data.length; i += 4) { const a = asset.image.data[i]; if (a <= 8) transparent++; if (a === 255) opaque++ }
  const pixels = asset.image.width * asset.image.height
  if (layer.role === 'product' && transparent < pixels * .02) return '产品素材需要真实透明背景；当前图片没有足够透明像素，请导入透明PNG或重新生成。'
  if (layer.role === 'background' && opaque !== pixels) return '完整背景须全部不透明，请使用完整底图；也可改为装饰素材用途。'
  return null
}
/** 来源为“方向稿截取”的图层：客户没有原件时，沿用方向稿里已确认的字标。 */
export const PROOF_SOURCE_PREFIX = '方向稿截取'
/** fit=box 的素材比例与目标框相差在此以内时，原样铺满目标框，保留透明留白里的位置关系。 */
export const BOX_ASPECT_TOLERANCE = 0.03
// 仅缓存该原件上一次映射的尺寸。移动、改字时复用，重排时始终从原图取样。
const splitCache = new WeakMap<Img, Img>()
export function splitRaster(image: Img, width: number, height: number): Img {
  if (image.width === width && image.height === height) return image
  const cached = splitCache.get(image)
  if (cached?.width === width && cached.height === height) return cached
  const resized = resizeImg(image, width, height)
  splitCache.set(image, resized)
  return resized
}
export function fillsLayerBox(l: AssemblyLayer, image: Img): boolean {
  if (l.splitSize) return true
  return l.role !== 'background' && l.fit === 'box' &&
    Math.abs((image.width / image.height) / (l.width / l.height) - 1) <= BOX_ASPECT_TOLERANCE
}

/**
 * 把图片层放进目标框。
 * 版匠按框生成或截取的素材（fit=box 且比例一致）直接铺满目标框：投影、散落物与主体的相对位置随框保留，不会因裁掉透明边再居中而偏移。
 * 其他情况（旧工程、用户导入、比例不符）保持“裁透明边 + 等比居中”，已有工程的外观不变。
 */
export function placeLayerImage(l: AssemblyLayer, image: Img): Raster {
  // Local paths share the SVG viewBox. Redraw at the new size rather than
  // fitting a thumbnail generated for a different aspect ratio.
  const motif = ornament(l)
  if (motif) {
    const c = canvas(Math.round(l.width), Math.round(l.height))
    paintOrnament(c.getContext('2d')!, motif.style, motif.color)
    return cropCanvas(c, l.x, l.y)
  }
  const box = { x: l.x, y: l.y, w: l.width, h: l.height }
  if (!fillsLayerBox(l, image)) return fitInto(l.role === 'background' ? image : trimTransparent(image), box)
  const width = Math.max(1, Math.round(l.width)), height = Math.max(1, Math.round(l.height))
  // 整幅前景和背景必须采用同一坐标映射，包括允许的 3% 画幅差及重排取整。
  const sized = l.splitSize ? splitRaster(image, width, height) : resizeImg(image, width, height)
  if (l.role === 'background') return { left: Math.round(l.x), top: Math.round(l.y), width, height, rgba: sized.data }
  // 收紧到可见像素，PSD 图层边界不带大片空白，位置不变。
  let minX = width, minY = height, maxX = -1, maxY = -1
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (sized.data[(y * width + x) * 4 + 3] > 0) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y }
  if (maxX < 0) return { left: Math.round(l.x), top: Math.round(l.y), width, height, rgba: sized.data }
  const tight = cropImg(sized, { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 })
  return { left: Math.round(l.x) + minX, top: Math.round(l.y) + minY, width: tight.width, height: tight.height, rgba: tight.data }
}
/**
 * 客户没有字标原件时，从已确认的方向稿里截取该图层目标框，并把与边缘连通的近底色像素变透明。
 * 只适合平铺底色上的字标；底下有复杂图案时请导入原件。
 */
export function cutFromProof(proof: Img, l: AssemblyLayer): Img {
  const x = Math.max(0, Math.round(l.x)), y = Math.max(0, Math.round(l.y))
  const w = Math.min(proof.width - x, Math.round(l.width)), h = Math.min(proof.height - y, Math.round(l.height))
  if (w < 4 || h < 4) throw Error('目标框不在方向稿范围内')
  const img = cropImg(proof, { x, y, w, h }), d = img.data
  // 底色取四条边的中位数
  const edge: number[][] = []
  for (let i = 0; i < w; i++) edge.push([i, 0], [i, h - 1])
  for (let j = 0; j < h; j++) edge.push([0, j], [w - 1, j])
  const median = (c: number) => { const v = edge.map(([i, j]) => d[(j * w + i) * 4 + c]).sort((a, b) => a - b); return v[v.length >> 1] }
  const bg = [median(0), median(1), median(2)]
  const dist = (k: number) => Math.hypot(d[k] - bg[0], d[k + 1] - bg[1], d[k + 2] - bg[2])
  // 从边缘泛洪，只清除连通的近底色区域，字中间的封闭留白也一并按距离羽化。
  const near = 34, soft = 70, seen = new Uint8Array(w * h), stack: number[] = []
  for (const [i, j] of edge) { const n = j * w + i; if (!seen[n] && dist(n * 4) < soft) { seen[n] = 1; stack.push(n) } }
  while (stack.length) {
    const n = stack.pop()!, i = n % w, j = (n / w) | 0
    for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) if (a >= 0 && b >= 0 && a < w && b < h) { const m = b * w + a; if (!seen[m] && dist(m * 4) < soft) { seen[m] = 1; stack.push(m) } }
  }
  for (let n = 0; n < w * h; n++) {
    const k = n * 4, e = dist(k)
    if (seen[n] || e < near) d[k + 3] = e <= near ? 0 : Math.round(d[k + 3] * Math.min(1, (e - near) / (soft - near)))
  }
  // 保持与目标框同尺寸，放回时与方向稿位置一致。
  return img
}
function canvas(width: number, height: number) { const c = document.createElement('canvas'); c.width = width; c.height = height; return c }
function cropCanvas(c: HTMLCanvasElement, x = 0, y = 0): Raster {
  const ctx = c.getContext('2d')!, d = ctx.getImageData(0, 0, c.width, c.height).data
  let left = c.width, top = c.height, right = 0, bottom = 0
  for (let iy = 0; iy < c.height; iy++) for (let ix = 0; ix < c.width; ix++) if (d[(iy * c.width + ix) * 4 + 3]) { left = Math.min(left, ix); right = Math.max(right, ix + 1); top = Math.min(top, iy); bottom = Math.max(bottom, iy + 1) }
  if (!right) return { left: 0, top: 0, width: 1, height: 1, rgba: new Uint8ClampedArray(4) }
  return { left: left + Math.round(x), top: top + Math.round(y), width: right - left, height: bottom - top, rgba: ctx.getImageData(left, top, right - left, bottom - top).data }
}
function cssFontStack(f: (typeof assemblyFonts)[number]) {
  const fallback = f.family.includes('Serif') || f.family.includes('Song') ? '"Songti SC", serif' : '"PingFang SC", sans-serif'
  return `"${f.family}", ${fallback}`
}
function textRaster(l: AssemblyLayer, d: AssemblyDocument): Raster {
  const c = canvas(d.width, d.height), ctx = c.getContext('2d')!, f = assemblyFonts.find(f => f.ps === l.font)!
  ctx.font = `${f.weight} ${l.size}px ${cssFontStack(f)}`; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = l.color!
  const extra = (l.tracking ?? 0) / 1000 * l.size!
  l.text!.split('\n').forEach((line, i) => {
    const y = l.y + i * (l.leading ?? l.size! * 1.2)
    if (!extra) { ctx.fillText(line, l.x, y); return }
    // 与 Photoshop 一致：每个字后面多加 tracking/1000 个字宽
    let x = l.x
    for (const ch of line) { ctx.fillText(ch, x, y); x += ctx.measureText(ch).width + extra }
  })
  return cropCanvas(c)
}
function shapeRaster(l: AssemblyLayer): Raster {
  const c = canvas(Math.round(l.width), Math.round(l.height)), ctx = c.getContext('2d')!
  if (l.fill2) { const g = ctx.createLinearGradient(0, 0, 0, c.height); g.addColorStop(0, l.fill!); g.addColorStop(1, l.fill2); ctx.fillStyle = g } else ctx.fillStyle = l.fill!
  ctx.beginPath()
  if (l.shape === 'ellipse') ctx.ellipse(c.width / 2, c.height / 2, c.width / 2, c.height / 2, 0, 0, Math.PI * 2)
  else if (l.shape === 'rounded') ctx.roundRect(0, 0, c.width, c.height, l.radius ?? 16)
  else ctx.rect(0, 0, c.width, c.height)
  ctx.fill(); return cropCanvas(c, l.x, l.y)
}
export function renderAssembly(input: AssemblyDocument, assets: AssemblyAssets, textPreview?: TextPreview) {
  const d = validateAssembly(input), bg = canvas(d.width, d.height), ctx = bg.getContext('2d')!
  ctx.fillStyle = d.background; ctx.fillRect(0, 0, d.width, d.height)
  const baseLayer: AssemblyLayer = { id: '__canvas', name: '00-画布底色', kind: 'shape', role: 'background', visible: true, x: 0, y: 0, width: d.width, height: d.height, shape: 'rect', fill: d.background }
  const layers: Array<{ layer: AssemblyLayer; raster: Raster }> = [{ layer: baseLayer, raster: cropCanvas(bg) }], issues: string[] = []
  for (const l of d.layers) {
    let raster: Raster
    if (l.kind === 'image') {
      const a = l.assetId && Object.hasOwn(assets, l.assetId) ? assets[l.assetId] : undefined
      if (!a) { if (l.visible) issues.push(l.sourceRule === 'original' ? `「${l.name}」需要导入客户原素材（不可生成替代）` : `「${l.name}」尚未准备素材`); continue }
      const error = validateAssemblyAsset(l, a); if (error && l.visible) issues.push(`「${l.name}」${error}`)
      if (l.sourceRule === 'original' && a.source.startsWith(GENERATED_SOURCE_PREFIX) && l.visible) issues.push(`「${l.name}」要求客户原素材，当前是生成图，请导入原素材`)
      raster = placeLayerImage(l, a.image)
      if (l.hue && !ornament(l)) raster = shiftHue(raster, l.hue)
    } else raster = l.kind === 'text' ? reconcileText(d, l, textRaster(l, d), textPreview) : shapeRaster(l)
    layers.push({ layer: l, raster })
    if (l.kind === 'text' && l.visible && l.text?.trim() && !raster.rgba.some((_, i) => i % 4 === 3 && raster.rgba[i])) issues.push(`「${l.name}」文字在画布外，请调整坐标`)
  }
  const preview = composite(createImg(d.width, d.height), layers.filter(r => r.layer.visible).map(r => r.raster))
  return { preview, layers, issues }
}
export async function sha256(bytes: Uint8Array | Uint8ClampedArray) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))).map(x => x.toString(16).padStart(2, '0')).join('') }
export async function buildAssemblyExport(input: AssemblyDocument, assets: AssemblyAssets, options?: { includeTxt2?: boolean; textPreview?: TextPreview }) {
  const d = validateAssembly(input)
  await document.fonts.ready
  for (const l of d.layers.filter(l => l.kind === 'text')) {
    const f = assemblyFonts.find(f => f.ps === l.font)!
    try { await document.fonts.load(`${f.weight} ${l.size}px "${f.family}"`, l.text || 'A') } catch { /* 缺少该本地字体时退回系统替代字体 */ }
  }
  const rendered = renderAssembly(d, assets, options?.textPreview)
  if (rendered.issues.length) throw Error(rendered.issues.join('\n'))
  let textCount = 0, hiddenTextCount = 0
  const textContents: string[] = []
  const nonCommercialFonts: Array<{ layerId: string; layerName: string; font: string }> = []
  const nodes: PsdNode[] = rendered.layers.map(({ layer: l, raster: r }) => {
    let tySh: Uint8Array | undefined
    if (l.kind === 'text' && l.text?.trim()) {
      const c = l.color!.slice(1), rgb: [number, number, number] = [parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16)]
      textContents.push(l.text)
      tySh = buildTySh({ text: l.text, font: l.font!, sizePx: l.size!, x: l.x, y: l.y, leadingPx: l.leading, tracking: l.tracking, color: rgb, index: textCount++ }, r.width)
      if (!l.visible) hiddenTextCount++
      const fontMeta = assemblyFonts.find(f => f.ps === l.font)
      if (fontMeta && !fontMeta.commercial) nonCommercialFonts.push({ layerId: l.id, layerName: l.name, font: l.font! })
    }
    return { ...r, name: l.name, hidden: !l.visible, tySh }
  })
  const globalBlocks = options?.includeTxt2 && textContents.length ? [{ key: 'Txt2', data: buildTxt2(textContents) }] : undefined
  const bytes = writePsd({ width: d.width, height: d.height, ppi: d.ppi, children: nodes, composite: rendered.preview.data, globalBlocks })
  const expected: PsdExpected = { sha256: await sha256(bytes), width: d.width, height: d.height, artLayerCount: nodes.length, groupCount: 0, editableTextLayerCount: textCount, hiddenTextLayerCount: hiddenTextCount }
  const sources = await Promise.all(Object.values(assets).filter(a => d.layers.some(l => l.assetId === a.id)).map(async a => ({ id: a.id, name: a.name, source: a.source, width: a.image.width, height: a.image.height, sha256: await sha256(new Uint8Array(await a.blob.arrayBuffer())) })))
  const physical = d.widthMm && d.heightMm ? { widthMm: d.widthMm, heightMm: d.heightMm, target300DpiPx: [Math.round(d.widthMm / 25.4 * 300), Math.round(d.heightMm / 25.4 * 300)] } : undefined
  const originals = inspectOriginals(d, rendered.layers)
  return { bytes, preview: rendered.preview, originals, expected, receipt: { schema: 'banjiang-assembly-export.v1', createdAt: new Date().toISOString(), document: d, expected, sources, physical, nonCommercialFonts, includesTxt2: Boolean(globalBlocks?.length), referenceVisible: false, photoshopVerification: 'not_run', limitations: ['按独立素材与布局组装，未宣称和参考逐像素一致。', '字体与半透明边缘、产品阴影和真实印刷条件需目视验收。'] } }
}
export async function loadAssemblyDemo(kind: 'assembly-demo' | 'direction-demo' = 'assembly-demo') {
  const root = './' + kind + '/', response = await fetch(root + 'scene.json'); if (!response.ok) throw Error('样例布局加载失败')
  const data = await response.json() as { document: AssemblyDocument; assets: Array<{ id: string; file: string; source: string }> }
  const assets: AssemblyAssets = {}
  for (const s of data.assets) { const r = await fetch(root + s.file); if (!r.ok) throw Error(`样例素材加载失败：${s.file}`); assets[s.id] = await makeAssemblyAsset(await r.blob(), s.file, s.source, s.id) }
  const ref = await fetch(root + 'reference.png'); if (!ref.ok) throw Error('样例参考加载失败')
  const reference = new Blob([await ref.arrayBuffer()], { type: 'image/png' })
  return { document: validateAssembly(data.document), assets, reference }
}
async function dataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const chunks: string[] = []
  // Base64 chunks must end on a three-byte boundary so only the last chunk is padded.
  const chunkSize = 24 * 1024
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    chunks.push(btoa(String.fromCharCode(...chunk)))
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${chunks.join('')}`
}
export function checkProjectBytes(d: AssemblyDocument, assets: AssemblyAssets, referenceBytes: number) {
  const needed = Object.values(assets).filter(a => d.layers.some(l => l.assetId === a.id))
  if (needed.reduce((n, a) => n + a.blob.size, referenceBytes) > 95_000_000) throw Error('工程素材合计超过95MB，请减少素材尺寸再保存工程')
  return needed
}
export async function packAssemblyProject(d: AssemblyDocument, assets: AssemblyAssets, reference: Blob | null, direction?: AssemblyDirection): Promise<string> {
  const needed = checkProjectBytes(d, assets, (reference?.size ?? 0) + (direction?.image?.size ?? 0))
  const document = validateAssembly(d)
  const packedAssets = []
  for (const { id, name, source, blob } of needed) {
    packedAssets.push({ id, name, source, data: await dataUrl(blob) })
  }
  return JSON.stringify({
    schema: 'banjiang-assembly-project.v1',
    document,
    assets: packedAssets,
    reference: reference ? await dataUrl(reference) : null,
    ...(direction ? { direction: { ...direction, image: direction.image ? await dataUrl(direction.image) : null } } : {})
  })
}

async function decodeDataUrl(value: unknown): Promise<Blob> {
  if (typeof value !== 'string' || value.length > 48_000_000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) throw Error('工程素材须为内嵌PNG/JPEG/WebP，不接受外部链接或SVG')
  const binary = atob(value.slice(value.indexOf(',') + 1)), bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
  return new Blob([bytes], { type: value.slice(5, value.indexOf(';')) })
}
export async function unpackAssemblyProject(text: string) {
  if (text.length > 180_000_000) throw Error('工程文件过大')
  const p = object(JSON.parse(text)); if (p.schema !== 'banjiang-assembly-project.v1' || !Array.isArray(p.assets) || p.assets.length > 80) throw Error('工程文件格式不正确')
  const d = validateAssembly(p.document), assets: AssemblyAssets = {}
  for (const raw of p.assets) { const a = object(raw), id = string(a.id, 100, '素材ID'); if (!id || Object.hasOwn(assets, id) || ['__proto__', 'constructor', 'prototype'].includes(id)) throw Error('素材ID重复或无效'); assets[id] = await makeAssemblyAsset(await decodeDataUrl(a.data), string(a.name, 200, '素材名称'), string(a.source, 20000, '素材来源'), id) }
  const reference = p.reference ? await decodeDataUrl(p.reference) : null
  if (reference) { const ref = await makeAssemblyAsset(reference, 'reference', 'project reference'); if (!ref.image.width) throw Error('参考图无效') }
  let direction: AssemblyDirection | undefined
  if (p.direction !== undefined) {
    const raw = object(p.direction)
    const image = raw.image ? await decodeDataUrl(raw.image) : null
    direction = await validateDirection({ ...raw, image })
  }
  return { document: d, assets, reference, direction }
}

export async function validateDirection(value: unknown): Promise<AssemblyDirection> {
  const raw = object(value)
  const phase = raw.phase
  if (phase !== 'brief' && phase !== 'draft' && phase !== 'approved') throw Error('方向稿状态无效')
  if (typeof raw.layoutReady !== 'boolean' || (phase === 'brief' && (raw.image || raw.layoutReady))) throw Error('方向稿状态与素材不匹配')
  let image: Blob | null = null
  if (phase !== 'brief') {
    if (!(raw.image instanceof Blob)) throw Error('缺少方向稿图像')
    const asset = await makeAssemblyAsset(raw.image, '方向稿', '方向预览')
    checkReferenceSize(asset.image)
    image = asset.blob
  }
  return { phase, brief: string(raw.brief, 4000, '方向需求'), image, layoutReady: raw.layoutReady }
}

export function assetCompositionPrompt(doc: AssemblyDocument, target: AssemblyLayer, brief: string): string {
  const top = (l: AssemblyLayer) => l.y - (l.kind === 'text' ? l.size ?? 0 : 0)
  const overlaps = (l: AssemblyLayer) => target.x < l.x + l.width && l.x < target.x + target.width &&
    top(target) < top(l) + l.height && top(l) < top(target) + target.height
  const ordered = doc.layers.filter(l => l.visible)
  const position = doc.layers.indexOf(target)
  const neighbors = ordered.filter(l => l.id !== target.id && overlaps(l)).slice(0, 12).map(l =>
    l.name + (doc.layers.indexOf(l) < position ? '（后层）' : '（前层）'))
  const palette = [...new Set([doc.background, ...ordered.flatMap(l => [l.color, l.fill, l.fill2].filter((v): v is string => !!v))])].slice(0, 10)
  const requirement = target.role === 'background'
    ? '生成完整不透明底图。保留背景层负责的材质或环境。独立产品、文字和已分层装饰留给其他图层。'
    : '输出单项、真实透明 PNG。画面贴合目标框比例，主体轮廓完整，为遮挡留出可延续的边缘。只包含该层负责的投影，保留主体自身的立体明暗。'
  return [
    '以附图及以下排版为美术指导，为当前包装制作一个能原位合成的独立素材。',
    '需求：' + brief.slice(0, 1500),
    '整稿视觉设定：' + (doc.artDirection || '沿用参考中可见的材质、笔触、视平线和主光方向。'),
    '画布 ' + doc.width + '×' + doc.height + '。底色和排版色：' + palette.join('、'),
    '当前层「' + target.name + '」的位置 x=' + target.x + '，y=' + target.y + '；目标框 ' + target.width + '×' + target.height + '。',
    '与目标框相交的可见层：' + (neighbors.join('、') || '无'),
    '构图与遮挡：' + (target.relation || '对照参考判断接触面、方向和旁边的留白。'),
    '本层内容：' + (target.prompt || ''), requirement,
    '保持整稿统一的比例、光色和透视。参考中的其他对象只提供位置与光照依据。'
  ].join('\n')
}

export function directionDesignPrompt(brief: string, size: ReferenceSize, physical?: { widthMm?: number; heightMm?: number }): string {
  const orientation = size.width > size.height * 1.05 ? '横版构图' : size.height > size.width * 1.05 ? '竖版构图' : '方形构图'
  const phys = physical?.widthMm && physical?.heightMm ? `（成品正面约 ${physical.widthMm}×${physical.heightMm} mm）` : ''
  return [
    '设计一款可在真实零售货架上成立的二维包装正面方向稿，出一张平面成稿供客户确认创意方向。',
    '需求：' + brief.slice(0, 4000),
    `目标画面比例：${size.width}:${size.height}（${orientation}${phys}）。画面覆盖整个画布，正交正视，严格遵守该横竖方向与比例。`,
    '先从产品、品牌性格和购买场景中提取一个具体视觉主张。通过主体姿态、尺度、材料、笔触及字体选择传达它。建立从品牌、主视觉到品类和规格的阅读顺序。',
    '根据需求决定采用摄影、插画或混合媒介。控制背景、主体与前景的层级；让视线通过轮廓呼应、遮挡、负空间或重复节奏自然流动。所有物件共享主光、视角和材质语言。',
    '参考图用于理解已有品牌资产和构图偏好。正文仅使用用户提供或参考中可辨认的文案。保留品牌与条码原件位置，避免虚构认证与功效。',
    '给出完整排版、主视觉和质感。仅输出平面包装图，不含透视包装袋、场景展示、拼版说明、尺寸线、外部白边或软件界面。'
  ].join('\n')
}

export type ProofAlignment = { layer: AssemblyLayer; before: number; after: number; scale: number; dx: number; dy: number }
/**
 * 把一个图层对齐到已确认的方向稿：在当前位置附近搜索平移和缩放，让图层的可见像素与方向稿同位置像素最接近。
 * 只改位置、大小（文字改字号），不改素材本身。差异用截断误差，被别的元素遮住的部分不会把结果拉偏。
 * 返回 null 表示没有找到明显更好的位置，图层保持原样。
 */
export function alignToProof(proof: Img, doc: AssemblyDocument, layer: AssemblyLayer, assets: AssemblyAssets): ProofAlignment | null {
  if (layer.kind !== 'text') return alignOnce(proof, doc, layer, assets)
  // 文字：同时试几档字距，方向稿里字距加宽的标题也能对上
  const base = alignOnce(proof, doc, layer, assets, true); if (!base) return null
  let best = base
  for (const t of [0, 50, 100, 150, 200, 300, 400]) {
    if (t === (layer.tracking ?? 0)) continue
    const r = alignOnce(proof, doc, { ...layer, tracking: t }, assets, true)
    if (r && r.after < best.after * .97) best = r
  }
  return best.after > base.before * .93 ? null : { ...best, before: base.before }
}
function alignOnce(proof: Img, doc: AssemblyDocument, layer: AssemblyLayer, assets: AssemblyAssets, force = false): ProofAlignment | null {
  if (!layer.visible || layer.role === 'background' || layer.kind === 'shape') return null
  const solo = renderAssembly({ ...doc, layers: [layer] }, assets).layers.find(r => r.layer.id === layer.id)
  if (!solo || solo.raster.width < 4 || solo.raster.height < 4) return null
  const R = solo.raster
  // 低分辨率搜索：画布长边约 420 像素
  const f = Math.min(1, 420 / Math.max(doc.width, doc.height))
  const P = proof.width === Math.round(doc.width * f) ? proof : resizeImg(proof, Math.max(1, Math.round(doc.width * f)), Math.max(1, Math.round(doc.height * f)))
  const full: Img = { width: R.width, height: R.height, data: new Uint8ClampedArray(R.rgba) }
  const cap = 70
  // 原本贴着画布边的元素（被画布裁切的猫身、满幅纸巾）对齐后仍须贴边，不能缩进来露出硬边。
  const W = doc.width, H = doc.height, edge = 2
  const touch = { l: R.left <= edge, t: R.top <= edge, r: R.left + R.width >= W - edge, b: R.top + R.height >= H - edge }
  const isText = layer.kind === 'text'
  const ink = isText && layer.color ? [1, 3, 5].map(i => parseInt(layer.color!.slice(i, i + 2), 16)) : null
  // 其他可见文字层及品牌原件框：原本不重叠的文字层，对齐后绝不能叠到它们上面，也不能滑出画布外裁切
  const overlapsBox = (a: [number, number, number, number], b: [number, number, number, number]) =>
    a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
  const selfBox0: [number, number, number, number] = [R.left, R.top, R.left + R.width, R.top + R.height]
  const insideCanvas0 = R.left >= 0 && R.top >= 0 && R.left + R.width <= W && R.top + R.height <= H
  const otherTextBoxes: Array<[number, number, number, number]> = isText
    ? doc.layers.filter(o => o.visible && o.id !== layer.id && (o.kind === 'text' || o.sourceRule === 'original')).map(o => {
        const sr = renderAssembly({ ...doc, layers: [o] }, assets).layers.find(x => x.layer.id === o.id)?.raster
        const box: [number, number, number, number] = sr ? [sr.left, sr.top, sr.left + sr.width, sr.top + sr.height] : [o.x, o.y - (o.kind === 'text' ? o.size ?? 24 : 0), o.x + o.width, o.y + o.height]
        return box
      }).filter(b => !overlapsBox(selfBox0, b))
    : []
  function score(s: number, left: number, top: number): number {
    const w = Math.max(2, Math.round(R.width * f * s)), h = Math.max(2, Math.round(R.height * f * s))
    const L = left / f, T = top / f, Rr = L + R.width * s, Bb = T + R.height * s
    if ((touch.l && L > edge / f) || (touch.t && T > edge / f) || (touch.r && Rr < W - edge / f) || (touch.b && Bb < H - edge / f)) return Infinity
    if (isText && insideCanvas0 && (left < 0 || top < 0 || left + w > P.width || top + h > P.height)) return Infinity
    if (otherTextBoxes.length && otherTextBoxes.some(b => overlapsBox([L, T, Rr, Bb], b))) return Infinity
    const t = templates.get(s) ?? templates.set(s, resizeImg(full, w, h)).get(s)!
    let sum = 0, n = 0, gapSum = 0, gapN = 0
    const step = t.width * t.height > 6000 ? 2 : 1
    for (let y = 0; y < t.height; y += step) {
      const py = top + y; if (py < 0 || py >= P.height) continue
      for (let x = 0; x < t.width; x += step) {
        const px = left + x; if (px < 0 || px >= P.width) continue
        const k = (y * t.width + x) * 4, a = t.data[k + 3]
        const q = (py * P.width + px) * 4
        if (a >= 140) {
          const d = (Math.abs(t.data[k] - P.data[q]) + Math.abs(t.data[k + 1] - P.data[q + 1]) + Math.abs(t.data[k + 2] - P.data[q + 2])) / 3
          sum += Math.min(d, cap); n++
        } else if (ink && a <= 20) {
          // 文字透明间隙不能落在同色大字或深色物体（如绿叶）内部
          const dInk = (Math.abs(ink[0] - P.data[q]) + Math.abs(ink[1] - P.data[q + 1]) + Math.abs(ink[2] - P.data[q + 2])) / 3
          if (dInk < 72) gapSum += (72 - dInk)
          gapN++
        }
      }
    }
    if (n < 12) return Infinity
    const inkErr = sum / n
    const gapErr = gapN ? (gapSum / gapN) * 2.0 : 0
    const scaleReg = Math.abs(s - 1) * (isText ? 5 : 6)
    return inkErr + gapErr + scaleReg
  }
  const templates = new Map<number, Img>()
  const baseL = Math.round(R.left * f), baseT = Math.round(R.top * f)
  const before = score(1, baseL, baseT)
  if (!Number.isFinite(before)) return null
  let best = { s: 1, l: baseL, t: baseT, e: before }
  // 文字特征明显，被挪远了也能找回；小号副标题垂直步长不能超过行高 35%，避免粗搜直接跨过真实行位。
  const wide = isText
  const boxTight = !isText && layer.fit === 'box'
  const rangeX = Math.max(6, Math.round(wide ? P.width * .35 : boxTight ? Math.min(R.width * f * .15, P.width * .12) : R.width * f * .3))
  const rangeY = Math.max(6, Math.round(wide ? P.height * .35 : boxTight ? Math.min(R.height * f * .15, P.height * .12) : R.height * f * .3))
  const strideX = Math.max(2, Math.round(rangeX / 22))
  const strideY = isText ? Math.max(1, Math.min(Math.max(2, Math.round(rangeY / 22)), Math.floor(R.height * f * .35))) : Math.max(2, Math.round(rangeY / 22))
  const scales = boxTight ? [0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15] : [0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.3, 1.4]
  for (const s of scales) {
    // 以中心为基准缩放后再平移搜索
    const cl = baseL + Math.round(R.width * f * (1 - s) / 2), ct = baseT + Math.round(R.height * f * (1 - s) / 2)
    for (let dy = -rangeY; dy <= rangeY; dy += strideY) for (let dx = -rangeX; dx <= rangeX; dx += strideX) {
      const e = score(s, cl + dx, ct + dy); if (e < best.e) best = { s, l: cl + dx, t: ct + dy, e }
    }
  }
  // 细调：最佳点附近逐像素、细缩放
  const coarse = best
  for (const s of [coarse.s - .05, coarse.s - .025, coarse.s, coarse.s + .025, coarse.s + .05]) for (let dy = -strideY; dy <= strideY; dy++) for (let dx = -strideX; dx <= strideX; dx++) {
    const e = score(s, coarse.l + dx, coarse.t + dy); if (e < best.e) best = { s, l: coarse.l + dx, t: coarse.t + dy, e }
  }
  if (!force && best.e > before * .93) return null
  const s = best.s
  let L = best.l / f, T = best.t / f
  // 贴边元素对齐后补齐到画布边，不留缝
  const right = L + R.width * s, bottom = T + R.height * s
  if (touch.r && right < W) L += W - right; else if (touch.l && L > 0) L = 0
  if (touch.b && bottom < H) T += H - bottom; else if (touch.t && T > 0) T = 0
  const r1 = (v: number) => Math.round(v)
  const next: AssemblyLayer = layer.kind === 'text'
    ? { ...layer, x: r1(L + (layer.x - R.left) * s), y: r1(T + (layer.y - R.top) * s), width: Math.max(1, r1(layer.width * s)), height: Math.max(1, r1(layer.height * s)), size: Math.max(4, Math.round((layer.size ?? 48) * s * 10) / 10), ...(layer.leading ? { leading: Math.round(layer.leading * s * 10) / 10 } : {}) }
    : { ...layer, x: r1(L + (layer.x - R.left) * s), y: r1(T + (layer.y - R.top) * s), width: Math.max(1, r1(layer.width * s)), height: Math.max(1, r1(layer.height * s)) }
  return { layer: next, before, after: best.e, scale: s, dx: r1(L - R.left), dy: r1(T - R.top) }
}

/** 方向稿中目标框的整数裁切范围（夹在画布内）。 */
export function proofCropBox(doc: AssemblyDocument, layer: AssemblyLayer) {
  const x = Math.max(0, Math.round(layer.x)), y = Math.max(0, Math.round(layer.y))
  return { x, y, w: Math.max(1, Math.min(doc.width - x, Math.round(layer.width))), h: Math.max(1, Math.min(doc.height - y, Math.round(layer.height))) }
}
/**
 * 从已确认方向稿“提取”这一层：附图只给这一层所在区域，要求原样取出，而不是参考着重画。
 * 这样形状、大小、位置和遮挡关系天然与方向稿一致，合成后再由 alignToProof 微调。
 */
export function assetExtractionPrompt(doc: AssemblyDocument, target: AssemblyLayer, brief: string): string {
  const box = proofCropBox(doc, target)
  const others = doc.layers.filter(l => l.visible && l.id !== target.id).map(l => l.kind === 'text' ? `文字「${(l.text ?? '').slice(0, 20)}」` : `「${l.name}」`).slice(0, 12).join('、')
  const edges = [box.x <= 0 && '左', box.y <= 0 && '上', box.x + box.w >= doc.width && '右', box.y + box.h >= doc.height && '下'].filter(Boolean).join('、')
  const isBg = target.role === 'background'
  return [
    `附图是客户已经确认的包装方向稿中「${target.name}」所在的区域（${box.w}×${box.h}，与目标框同比例）。`,
    `任务：把附图里的「${target.name}」原样提取成一张独立素材。造型、姿态、颜色、笔触、光影、大小，以及它在画面里的位置，都必须与附图一致；不要重新设计，不要换角度，不要移动或缩放。`,
    `输出画布与附图同比例（${box.w}:${box.h}），内容与附图逐处对应，像是把附图这一层单独拿出来。`,
    isBg
      ? `这是整张底图：去掉画面里的所有前景物体、文字和品牌字标（${others || '无'}），把它们遮住的地方按周围的颜色、纹理和光线自然补全，输出完整不透明的图。`
      : `只保留「${target.name}」本身，其余一律是真透明背景。不要包含其他元素（${others || '无'}），也不要带背景色块。被文字或前景物体遮住的部分，按同样风格补全；${edges ? `在附图${edges}边被画面截断的部分保持截断，贴齐边缘。` : '轮廓保持完整。'}`,
    '本层内容：' + (target.prompt || target.name),
    '与其他层的关系：' + (target.relation || '与附图一致'),
    '需求背景：' + brief.slice(0, 600),
  ].join('\n')
}
