// 本地图像处理：自动找背景与元素、抠图（颜色去背景 + 边缘去污染）、背景补洞、合成。
// 全部为确定性算法，不调用任何模型，结果可重复。

export type Img = { width: number; height: number; data: Uint8ClampedArray }
export type Box = { x: number; y: number; w: number; h: number }
export type LayerKind = 'subject' | 'text' | 'graphic' | 'shape'
export type Matte = 'solid' | 'color' | 'block'

export type Analysis = {
	/** 分析分辨率 */
	aw: number
	ah: number
	/** 原图像素 / 分析像素 */
	scale: number
	/** 分析图 RGB */
	small: Uint8ClampedArray
	/** 1 = 前景 */
	fg: Uint8Array
	/** 背景推算颜色（RGB，分析分辨率，前景处由周围背景推算） */
	bgFill: Float32Array
	/** 背景是否复杂（插画/照片），自动分层不可靠 */
	complexBackground: boolean
	bgShare: number
	/** 强对比边缘 */
	edge: Uint8Array
	stepTolerance: number
}

export type Candidate = { mask: Uint8Array; box: Box; kind: LayerKind; area: number }

export type AnalyzeOptions = {
	/** 相邻像素颜色差多少以内算同一片背景（4-30） */
	stepTolerance: number
	/** 合并距离（占长边比例，0.002-0.05） */
	mergeGap: number
	/** 最小元素面积（占画面比例） */
	minArea: number
	/** 是否把接触边缘的其他大色块也当作背景 */
	multiRegion?: boolean
}

export const defaultAnalyzeOptions: AnalyzeOptions = { stepTolerance: 12, mergeGap: 0.012, minArea: 0.0004 }

// ---------- 基础 ----------

export function createImg(width: number, height: number): Img {
	return { width, height, data: new Uint8ClampedArray(width * height * 4) }
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
	const canvas = document.createElement('canvas')
	canvas.width = width
	canvas.height = height
	return canvas
}

export function imgToCanvas(img: Img): HTMLCanvasElement {
	const canvas = makeCanvas(img.width, img.height)
	const context = canvas.getContext('2d')!
	context.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0)
	return canvas
}

export async function imgToBlob(img: Img, type = 'image/png'): Promise<Blob> {
	const canvas = imgToCanvas(img)
	return await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('无法导出图片')), type))
}

export function imgToDataUrl(img: Img): string {
	return imgToCanvas(img).toDataURL('image/png')
}

export async function loadImg(source: Blob, maxSide = 2400): Promise<Img> {
	const bitmap = await createImageBitmap(source)
	const ratio = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
	const width = Math.max(1, Math.round(bitmap.width * ratio))
	const height = Math.max(1, Math.round(bitmap.height * ratio))
	const canvas = makeCanvas(width, height)
	const context = canvas.getContext('2d', { willReadFrequently: true })!
	context.imageSmoothingQuality = 'high'
	context.drawImage(bitmap, 0, 0, width, height)
	bitmap.close?.()
	const data = context.getImageData(0, 0, width, height).data
	return { width, height, data: new Uint8ClampedArray(data.buffer) }
}

export function resizeImg(img: Img, width: number, height: number): Img {
	if (img.width === width && img.height === height) return img
	const source = imgToCanvas(img)
	const canvas = makeCanvas(width, height)
	const context = canvas.getContext('2d', { willReadFrequently: true })!
	context.imageSmoothingQuality = 'high'
	context.drawImage(source, 0, 0, width, height)
	return { width, height, data: new Uint8ClampedArray(context.getImageData(0, 0, width, height).data.buffer) }
}

export function cropImg(img: Img, box: Box): Img {
	const x0 = Math.max(0, Math.floor(box.x)); const y0 = Math.max(0, Math.floor(box.y))
	const x1 = Math.min(img.width, Math.ceil(box.x + box.w)); const y1 = Math.min(img.height, Math.ceil(box.y + box.h))
	const out = createImg(Math.max(1, x1 - x0), Math.max(1, y1 - y0))
	for (let y = y0; y < y1; y += 1) out.data.set(img.data.subarray((y * img.width + x0) * 4, (y * img.width + x1) * 4), (y - y0) * out.width * 4)
	return out
}

function colorDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number) {
	const dr = r1 - r2; const dg = g1 - g2; const db = b1 - b2
	return Math.sqrt((dr * dr * 2 + dg * dg * 4 + db * db * 3) / 9)
}

// ---------- 掩码工具 ----------

/** 方形膨胀（可分离的最大值滤波） */
export function dilate(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
	if (radius <= 0) return mask.slice()
	const temp = new Uint8Array(mask.length)
	const out = new Uint8Array(mask.length)
	for (let y = 0; y < height; y += 1) {
		const row = y * width
		let count = 0
		for (let x = -radius; x < width + radius; x += 1) {
			const add = x + radius
			if (add < width && mask[row + add]) count += 1
			const remove = x - radius - 1
			if (remove >= 0 && mask[row + remove]) count -= 1
			if (x >= 0 && x < width) temp[row + x] = count > 0 ? 1 : 0
		}
	}
	for (let x = 0; x < width; x += 1) {
		let count = 0
		for (let y = -radius; y < height + radius; y += 1) {
			const add = y + radius
			if (add < height && temp[add * width + x]) count += 1
			const remove = y - radius - 1
			if (remove >= 0 && temp[remove * width + x]) count -= 1
			if (y >= 0 && y < height) out[y * width + x] = count > 0 ? 1 : 0
		}
	}
	return out
}

export function erode(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
	const inverted = new Uint8Array(mask.length)
	for (let i = 0; i < mask.length; i += 1) inverted[i] = mask[i] ? 0 : 1
	const grown = dilate(inverted, width, height, radius)
	const out = new Uint8Array(mask.length)
	for (let i = 0; i < mask.length; i += 1) out[i] = grown[i] ? 0 : 1
	return out
}

/** 填补被掩码完全包围的洞 */
export function fillHoles(mask: Uint8Array, width: number, height: number, box?: Box): Uint8Array {
	const x0 = box ? Math.max(0, box.x - 1) : 0
	const y0 = box ? Math.max(0, box.y - 1) : 0
	const x1 = box ? Math.min(width, box.x + box.w + 1) : width
	const y1 = box ? Math.min(height, box.y + box.h + 1) : height
	const out = mask.slice()
	const seen = new Uint8Array(mask.length)
	const queue = new Int32Array((x1 - x0) * (y1 - y0) + 4)
	let head = 0; let tail = 0
	const push = (x: number, y: number) => {
		const index = y * width + x
		if (mask[index] || seen[index]) return
		seen[index] = 1
		queue[tail++] = index
	}
	for (let x = x0; x < x1; x += 1) { push(x, y0); push(x, y1 - 1) }
	for (let y = y0; y < y1; y += 1) { push(x0, y); push(x1 - 1, y) }
	while (head < tail) {
		const index = queue[head++]
		const x = index % width; const y = (index - x) / width
		if (x > x0) push(x - 1, y)
		if (x < x1 - 1) push(x + 1, y)
		if (y > y0) push(x, y - 1)
		if (y < y1 - 1) push(x, y + 1)
	}
	for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
		const index = y * width + x
		if (!mask[index] && !seen[index]) out[index] = 1
	}
	return out
}

export function maskBox(mask: Uint8Array, width: number, height: number): Box | null {
	let minX = width, minY = height, maxX = -1, maxY = -1
	for (let y = 0; y < height; y += 1) {
		const row = y * width
		for (let x = 0; x < width; x += 1) if (mask[row + x]) {
			if (x < minX) minX = x
			if (x > maxX) maxX = x
			if (y < minY) minY = y
			if (y > maxY) maxY = y
		}
	}
	return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
}

export function maskArea(mask: Uint8Array) {
	let count = 0
	for (let i = 0; i < mask.length; i += 1) count += mask[i]
	return count
}

type Components = { labels: Int32Array; count: number; areas: number[]; boxes: Box[] }

function label(mask: Uint8Array, width: number, height: number): Components {
	const labels = new Int32Array(mask.length).fill(-1)
	const queue = new Int32Array(mask.length)
	const areas: number[] = []
	const boxes: Box[] = []
	let count = 0
	for (let start = 0; start < mask.length; start += 1) {
		if (!mask[start] || labels[start] >= 0) continue
		let head = 0; let tail = 0
		queue[tail++] = start
		labels[start] = count
		let area = 0, minX = width, minY = height, maxX = 0, maxY = 0
		while (head < tail) {
			const index = queue[head++]
			area += 1
			const x = index % width; const y = (index - x) / width
			if (x < minX) minX = x
			if (x > maxX) maxX = x
			if (y < minY) minY = y
			if (y > maxY) maxY = y
			for (let dy = -1; dy <= 1; dy += 1) {
				const ny = y + dy
				if (ny < 0 || ny >= height) continue
				for (let dx = -1; dx <= 1; dx += 1) {
					const nx = x + dx
					if (nx < 0 || nx >= width) continue
					const next = ny * width + nx
					if (mask[next] && labels[next] < 0) { labels[next] = count; queue[tail++] = next }
				}
			}
		}
		areas.push(area)
		boxes.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 })
		count += 1
	}
	return { labels, count, areas, boxes }
}

// ---------- 背景推算（push-pull 补洞） ----------

/** known=1 的像素保留原色，其余由周围已知像素多尺度平滑推算 */
export function pushPull(rgb: Float32Array | Uint8ClampedArray, stride: number, known: Uint8Array, width: number, height: number): Float32Array {
	type Level = { w: number; h: number; c: Float32Array; wt: Float32Array }
	const base: Level = { w: width, h: height, c: new Float32Array(width * height * 3), wt: new Float32Array(width * height) }
	for (let i = 0; i < width * height; i += 1) {
		if (!known[i]) continue
		base.wt[i] = 1
		base.c[i * 3] = rgb[i * stride]; base.c[i * 3 + 1] = rgb[i * stride + 1]; base.c[i * 3 + 2] = rgb[i * stride + 2]
	}
	const levels: Level[] = [base]
	while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
		const prev = levels[levels.length - 1]
		const w = Math.max(1, Math.ceil(prev.w / 2)); const h = Math.max(1, Math.ceil(prev.h / 2))
		const next: Level = { w, h, c: new Float32Array(w * h * 3), wt: new Float32Array(w * h) }
		for (let y = 0; y < prev.h; y += 1) for (let x = 0; x < prev.w; x += 1) {
			const from = y * prev.w + x
			const weight = prev.wt[from]
			if (!weight) continue
			const to = (y >> 1) * w + (x >> 1)
			next.wt[to] += weight
			next.c[to * 3] += prev.c[from * 3]; next.c[to * 3 + 1] += prev.c[from * 3 + 1]; next.c[to * 3 + 2] += prev.c[from * 3 + 2]
		}
		levels.push(next)
	}
	// 归一化为颜色
	const colors = levels.map((level) => {
		const out = new Float32Array(level.w * level.h * 3)
		for (let i = 0; i < level.w * level.h; i += 1) {
			const weight = level.wt[i]
			if (weight > 0) { out[i * 3] = level.c[i * 3] / weight; out[i * 3 + 1] = level.c[i * 3 + 1] / weight; out[i * 3 + 2] = level.c[i * 3 + 2] / weight }
		}
		return out
	})
	const filled: Float32Array[] = new Array(levels.length)
	const top = levels.length - 1
	filled[top] = colors[top]
	for (let l = top - 1; l >= 0; l -= 1) {
		const level = levels[l]; const coarse = levels[l + 1]; const coarseColor = filled[l + 1]
		const out = new Float32Array(level.w * level.h * 3)
		for (let y = 0; y < level.h; y += 1) for (let x = 0; x < level.w; x += 1) {
			const i = y * level.w + x
			const weight = Math.min(1, level.wt[i])
			// 双线性采样上一层
			const fx = Math.min(coarse.w - 1, Math.max(0, (x + .5) / 2 - .5)); const fy = Math.min(coarse.h - 1, Math.max(0, (y + .5) / 2 - .5))
			const x0 = Math.floor(fx); const y0 = Math.floor(fy); const x1 = Math.min(coarse.w - 1, x0 + 1); const y1 = Math.min(coarse.h - 1, y0 + 1)
			const ax = fx - x0; const ay = fy - y0
			for (let c = 0; c < 3; c += 1) {
				const v = (coarseColor[(y0 * coarse.w + x0) * 3 + c] * (1 - ax) + coarseColor[(y0 * coarse.w + x1) * 3 + c] * ax) * (1 - ay)
					+ (coarseColor[(y1 * coarse.w + x0) * 3 + c] * (1 - ax) + coarseColor[(y1 * coarse.w + x1) * 3 + c] * ax) * ay
				out[i * 3 + c] = weight > 0 ? colors[l][i * 3 + c] * weight + v * (1 - weight) : v
			}
		}
		filled[l] = out
	}
	return filled[0]
}

// ---------- 自动分析 ----------

function kmeansBorder(small: Uint8ClampedArray, width: number, height: number) {
	const samples: number[][] = []
	const band = Math.max(1, Math.round(Math.min(width, height) * .01))
	for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
		if (x >= band && x < width - band && y >= band && y < height - band) continue
		const i = (y * width + x) * 4
		samples.push([small[i], small[i + 1], small[i + 2]])
	}
	const k = 4
	const centers: number[][] = [samples[0]]
	while (centers.length < k) {
		let best = samples[0]; let bestDistance = -1
		for (let s = 0; s < samples.length; s += 7) {
			const sample = samples[s]
			const nearest = Math.min(...centers.map((center) => colorDistance(sample[0], sample[1], sample[2], center[0], center[1], center[2])))
			if (nearest > bestDistance) { bestDistance = nearest; best = sample }
		}
		centers.push(best.slice())
	}
	const counts = new Array(k).fill(0)
	for (let iteration = 0; iteration < 8; iteration += 1) {
		const sums = centers.map(() => [0, 0, 0]); counts.fill(0)
		for (const sample of samples) {
			let bestIndex = 0; let bestDistance = Infinity
			centers.forEach((center, index) => { const d = colorDistance(sample[0], sample[1], sample[2], center[0], center[1], center[2]); if (d < bestDistance) { bestDistance = d; bestIndex = index } })
			counts[bestIndex] += 1
			sums[bestIndex][0] += sample[0]; sums[bestIndex][1] += sample[1]; sums[bestIndex][2] += sample[2]
		}
		centers.forEach((center, index) => { if (counts[index]) { center[0] = sums[index][0] / counts[index]; center[1] = sums[index][1] / counts[index]; center[2] = sums[index][2] / counts[index] } })
	}
	return centers.map((center, index) => ({ color: center, share: counts[index] / samples.length })).filter((seed) => seed.share >= .08)
}

export function analyze(full: Img, options: AnalyzeOptions = defaultAnalyzeOptions): { analysis: Analysis; candidates: Candidate[] } {
	const longSide = Math.max(full.width, full.height)
	const ratio = Math.min(1, 1024 / longSide)
	const aw = Math.max(1, Math.round(full.width * ratio)); const ah = Math.max(1, Math.round(full.height * ratio))
	const small = ratio < 1 ? resizeImg(full, aw, ah).data : full.data
	const scale = full.width / aw
	const n = aw * ah
	const seeds = kmeansBorder(small, aw, ah)
	const nearestSeed = (i: number) => {
		let best = Infinity
		for (const seed of seeds) { const d = colorDistance(small[i * 4], small[i * 4 + 1], small[i * 4 + 2], seed.color[0], seed.color[1], seed.color[2]); if (d < best) best = d }
		return best
	}
	// 边缘图：与邻近像素对比强烈的位置。泛洪不能穿过边缘，避免沿抗锯齿边缘“渗”进元素内部
	const edge = new Uint8Array(n)
	const edgeTolerance = Math.max(22, options.stepTolerance * 2)
	const markEdge = (i: number, j: number, limit: number) => {
		if (colorDistance(small[i * 4], small[i * 4 + 1], small[i * 4 + 2], small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > limit) { edge[i] = 1; edge[j] = 1 }
	}
	for (let y = 0; y < ah; y += 1) for (let x = 0; x < aw; x += 1) {
		const i = y * aw + x
		if (x + 1 < aw) markEdge(i, i + 1, edgeTolerance)
		if (y + 1 < ah) markEdge(i, i + aw, edgeTolerance)
		if (x + 1 < aw && y + 1 < ah) markEdge(i, i + aw + 1, edgeTolerance)
		if (x > 0 && y + 1 < ah) markEdge(i, i + aw - 1, edgeTolerance)
		if (x + 2 < aw) markEdge(i, i + 2, edgeTolerance * 1.3)
		if (y + 2 < ah) markEdge(i, i + aw * 2, edgeTolerance * 1.3)
	}
	// 渐变容忍的泛洪：从边缘开始，相邻像素颜色差小于 stepTolerance 即为背景
	const bg = new Uint8Array(n)
	const queue = new Int32Array(n)
	let head = 0; let tail = 0
	const globalTolerance = 70 + options.stepTolerance * 2
	const seedTolerance = 18 + options.stepTolerance
	const tryStart = (x: number, y: number) => {
		const i = y * aw + x
		if (bg[i] || edge[i]) return
		if (nearestSeed(i) <= seedTolerance) { bg[i] = 1; queue[tail++] = i }
	}
	for (let x = 0; x < aw; x += 1) { tryStart(x, 0); tryStart(x, ah - 1) }
	for (let y = 0; y < ah; y += 1) { tryStart(0, y); tryStart(aw - 1, y) }
	while (head < tail) {
		const i = queue[head++]
		const x = i % aw; const y = (i - x) / aw
		const r = small[i * 4]; const g = small[i * 4 + 1]; const b = small[i * 4 + 2]
		const visit = (j: number) => {
			if (bg[j] || edge[j]) return
			if (colorDistance(r, g, b, small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > options.stepTolerance) return
			if (nearestSeed(j) > globalTolerance) return
			bg[j] = 1; queue[tail++] = j
		}
		if (x > 0) visit(i - 1)
		if (x < aw - 1) visit(i + 1)
		if (y > 0) visit(i - aw)
		if (y < ah - 1) visit(i + aw)
	}
	// 第二轮：其他接触画面边缘的大片平滑色块（多色块拼接的背景，如波浪色带）也算背景
	if (options.multiRegion !== false) {
		const region = new Int32Array(n).fill(-1)
		const perimeter = 2 * (aw + ah)
		let regionId = 0
		const borderPixels: number[] = []
		for (let x = 0; x < aw; x += 1) { borderPixels.push(x, (ah - 1) * aw + x) }
		for (let y = 0; y < ah; y += 1) { borderPixels.push(y * aw, y * aw + aw - 1) }
		const isBorder = (i: number) => { const x = i % aw; const y = (i - x) / aw; return x === 0 || y === 0 || x === aw - 1 || y === ah - 1 }
		for (const start of borderPixels) {
			if (bg[start] || edge[start] || region[start] >= 0) continue
			const sr = small[start * 4]; const sg = small[start * 4 + 1]; const sb = small[start * 4 + 2]
			head = 0; tail = 0
			queue[tail++] = start; region[start] = regionId
			let contact = 0
			while (head < tail) {
				const i = queue[head++]
				if (isBorder(i)) contact += 1
				const x = i % aw; const y = (i - x) / aw
				const r = small[i * 4]; const g = small[i * 4 + 1]; const b = small[i * 4 + 2]
				const visit = (j: number) => {
					if (bg[j] || edge[j] || region[j] >= 0) return
					if (colorDistance(r, g, b, small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > options.stepTolerance) return
					if (colorDistance(sr, sg, sb, small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > globalTolerance) return
					region[j] = regionId; queue[tail++] = j
				}
				if (x > 0) visit(i - 1)
				if (x < aw - 1) visit(i + 1)
				if (y > 0) visit(i - aw)
				if (y < ah - 1) visit(i + aw)
			}
			if (tail >= n * .012 && contact >= perimeter * .04) for (let k = 0; k < tail; k += 1) bg[queue[k]] = 1
			regionId += 1
		}
	}
	// 背景中被边缘线包住的细缝（例如色块之间的抗锯齿边界）：若周围几乎全是背景，也归入背景
	{
		const closed1 = erode(dilate(bg, aw, ah, 1), aw, ah, 1)
		const closed2 = erode(dilate(bg, aw, ah, 2), aw, ah, 2)
		// 细缝：任意像素被背景闭运算覆盖（1 像素），或是“边缘像素”且两侧都是背景（2 像素以内）
		for (let i = 0; i < n; i += 1) if (!bg[i] && (closed1[i] || (edge[i] && closed2[i]))) bg[i] = 1
	}
	const fg = new Uint8Array(n)
	for (let i = 0; i < n; i += 1) fg[i] = bg[i] ? 0 : 1
	// 去掉噪点
	const specks = label(fg, aw, ah)
	const speckLimit = Math.max(3, Math.round(n * .00002))
	for (let i = 0; i < n; i += 1) if (fg[i] && specks.areas[specks.labels[i]] < speckLimit) fg[i] = 0
	const known = new Uint8Array(n)
	for (let i = 0; i < n; i += 1) known[i] = fg[i] ? 0 : 1
	const bgFill = pushPull(small, 4, known, aw, ah)
	const bgShare = 1 - maskArea(fg) / n
	const complexBackground = seeds.length === 0 || bgShare < .22
	// 分组
	const gap = Math.max(1, Math.round(Math.max(aw, ah) * options.mergeGap))
	const grown = dilate(fg, aw, ah, gap)
	const groups = label(grown, aw, ah)
	const parts = label(fg, aw, ah)
	const minArea = Math.max(8, Math.round(n * options.minArea))
	type GroupInfo = { id: number; area: number; parts: number[] }
	const infos = new Map<number, GroupInfo>()
	for (let p = 0; p < parts.count; p += 1) {
		const box = parts.boxes[p]
		// 找到该部件任意像素所属的组
		let groupId = -1
		for (let y = box.y; y < box.y + box.h && groupId < 0; y += 1) for (let x = box.x; x < box.x + box.w; x += 1) {
			const i = y * aw + x
			if (parts.labels[i] === p) { groupId = groups.labels[i]; break }
		}
		if (groupId < 0) continue
		const info = infos.get(groupId) ?? { id: groupId, area: 0, parts: [] }
		info.area += parts.areas[p]
		info.parts.push(p)
		infos.set(groupId, info)
	}
	const sorted = [...infos.values()].filter((info) => info.area >= minArea).sort((a, b) => b.area - a.area)
	const keep = sorted.slice(0, 40)
	const candidates: Candidate[] = []
	const partToCandidate = new Int32Array(parts.count).fill(-1)
	keep.forEach((info, index) => info.parts.forEach((p) => { partToCandidate[p] = index }))
	const masks = keep.map(() => new Uint8Array(n))
	for (let i = 0; i < n; i += 1) {
		if (!fg[i]) continue
		const target = partToCandidate[parts.labels[i]]
		if (target >= 0) masks[target][i] = 1
	}
	keep.forEach((info, index) => {
		const mask = masks[index]
		const box = maskBox(mask, aw, ah)
		if (!box) return
		const heights = info.parts.map((p) => parts.boxes[p].h).filter((h) => h >= 3).sort((a, b) => a - b)
		const medianHeight = heights.length ? heights[Math.floor(heights.length / 2)] : box.h
		const mean = heights.reduce((sum, h) => sum + h, 0) / Math.max(1, heights.length)
		const deviation = Math.sqrt(heights.reduce((sum, h) => sum + (h - mean) ** 2, 0) / Math.max(1, heights.length)) / Math.max(1, mean)
		const fill = info.area / (box.w * box.h)
		let kind: LayerKind = 'graphic'
		const largestPart = Math.max(...info.parts.map((p) => parts.areas[p]))
		const fragmented = info.parts.length >= 8 && largestPart < info.area * .35 && fill < .5
		const isTextLike = (heights.length >= 3 && medianHeight < ah * .14 && deviation < .75 && (box.w / box.h > 1.6 || heights.length >= 6) && fill < .7) || fragmented
		if (isTextLike) kind = 'text'
		else if (info.area > n * .05) kind = 'subject'
		else if (fill > .85 && heights.length <= 2) kind = 'shape'
		candidates.push({ mask, box, kind, area: info.area })
	})
	return { analysis: { aw, ah, scale, small, fg, bgFill, complexBackground, bgShare, edge, stepTolerance: options.stepTolerance }, candidates }
}

/** 魔棒：从一点出发，取颜色连续、不跨越强边缘的一片区域（分析分辨率掩码） */
export function wandRegion(analysis: Analysis, point: { x: number; y: number }): Uint8Array {
	const { aw, ah, small, edge } = analysis
	const n = aw * ah
	const start = Math.min(n - 1, Math.max(0, Math.floor(point.y * ah) * aw + Math.floor(point.x * aw)))
	const region = new Uint8Array(n)
	const queue = new Int32Array(n)
	let head = 0; let tail = 0
	region[start] = 1; queue[tail++] = start
	const sr = small[start * 4]; const sg = small[start * 4 + 1]; const sb = small[start * 4 + 2]
	const step = Math.max(6, analysis.stepTolerance)
	const drift = 40 + step * 2
	while (head < tail) {
		const i = queue[head++]
		const x = i % aw; const y = (i - x) / aw
		const r = small[i * 4]; const g = small[i * 4 + 1]; const b = small[i * 4 + 2]
		const visit = (j: number) => {
			if (region[j] || edge[j]) return
			if (colorDistance(r, g, b, small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > step) return
			if (colorDistance(sr, sg, sb, small[j * 4], small[j * 4 + 1], small[j * 4 + 2]) > drift) return
			region[j] = 1; queue[tail++] = j
		}
		if (x > 0) visit(i - 1)
		if (x < aw - 1) visit(i + 1)
		if (y > 0) visit(i - aw)
		if (y < ah - 1) visit(i + aw)
	}
	// 把紧贴区域的抗锯齿边缘一起带上
	const grown = dilate(region, aw, ah, 1)
	for (let i = 0; i < n; i += 1) if (grown[i] && !region[i] && edge[i]) region[i] = 1
	return region
}

/** 把一块区域改判为背景，返回新的分析结果（背景色估计随之更新） */
export function markAsBackground(analysis: Analysis, region: Uint8Array): Analysis {
	const fg = analysis.fg.slice()
	for (let i = 0; i < fg.length; i += 1) if (region[i]) fg[i] = 0
	const known = new Uint8Array(fg.length)
	for (let i = 0; i < fg.length; i += 1) known[i] = fg[i] ? 0 : 1
	const bgFill = pushPull(analysis.small, 4, known, analysis.aw, analysis.ah)
	return { ...analysis, fg, bgFill, bgShare: 1 - maskArea(fg) / fg.length }
}

// ---------- 手动区域 ----------

export type Point = { x: number; y: number }

/** 把归一化多边形栅格化为分析分辨率掩码 */
export function rasterizePolygon(points: Point[], width: number, height: number): Uint8Array {
	const canvas = makeCanvas(width, height)
	const context = canvas.getContext('2d', { willReadFrequently: true })!
	context.fillStyle = '#fff'
	context.beginPath()
	points.forEach((point, index) => { const x = point.x * width; const y = point.y * height; if (index) context.lineTo(x, y); else context.moveTo(x, y) })
	context.closePath()
	context.fill()
	const data = context.getImageData(0, 0, width, height).data
	const mask = new Uint8Array(width * height)
	for (let i = 0; i < mask.length; i += 1) mask[i] = data[i * 4 + 3] >= 128 ? 1 : 0
	return mask
}

// ---------- 抠图 ----------

export type Raster = { left: number; top: number; width: number; height: number; rgba: Uint8ClampedArray }

function sampleBg(analysis: Analysis, x: number, y: number, out: number[]) {
	const { aw, ah, scale, bgFill } = analysis
	const fx = Math.min(aw - 1, Math.max(0, (x + .5) / scale - .5)); const fy = Math.min(ah - 1, Math.max(0, (y + .5) / scale - .5))
	const x0 = Math.floor(fx); const y0 = Math.floor(fy); const x1 = Math.min(aw - 1, x0 + 1); const y1 = Math.min(ah - 1, y0 + 1)
	const ax = fx - x0; const ay = fy - y0
	for (let c = 0; c < 3; c += 1) {
		out[c] = (bgFill[(y0 * aw + x0) * 3 + c] * (1 - ax) + bgFill[(y0 * aw + x1) * 3 + c] * ax) * (1 - ay)
			+ (bgFill[(y1 * aw + x0) * 3 + c] * (1 - ax) + bgFill[(y1 * aw + x1) * 3 + c] * ax) * ay
	}
}

/** 掩码（分析分辨率）双线性采样为 0-1 */
function sampleMask(mask: Uint8Array | Float32Array, aw: number, ah: number, scale: number, x: number, y: number) {
	const fx = Math.min(aw - 1, Math.max(0, (x + .5) / scale - .5)); const fy = Math.min(ah - 1, Math.max(0, (y + .5) / scale - .5))
	const x0 = Math.floor(fx); const y0 = Math.floor(fy); const x1 = Math.min(aw - 1, x0 + 1); const y1 = Math.min(ah - 1, y0 + 1)
	const ax = fx - x0; const ay = fy - y0
	return (mask[y0 * aw + x0] * (1 - ax) + mask[y0 * aw + x1] * ax) * (1 - ay) + (mask[y1 * aw + x0] * (1 - ax) + mask[y1 * aw + x1] * ax) * ay
}

/**
 * 从原图提取一个图层。
 * solid：主体内部实心，边缘按与背景色的差异求透明度；
 * color：完全按与背景色的差异求透明度（适合文字，字母中间的洞会透明）；
 * block：选区内全部像素原样保留。
 */
export function extractLayer(full: Img, baseAnalysis: Analysis, mask: Uint8Array, matte: Matte, fill?: Float32Array): Raster | null {
	const analysis: Analysis = fill ? { ...baseAnalysis, bgFill: fill } : baseAnalysis
	const { aw, ah, scale } = analysis
	const box = maskBox(mask, aw, ah)
	if (!box) return null
	const pad = 3
	const region = dilate(mask, aw, ah, 2)
	let core: Uint8Array | null = null
	if (matte === 'solid') {
		// 只填补“看起来不像背景”的洞：例如主体内部的高光；夹在枝叶之间、和背景同色的空隙保持透明
		const filled = fillHoles(mask, aw, ah, box)
		const fill = analysis.bgFill
		for (let y = box.y; y < box.y + box.h; y += 1) for (let x = box.x; x < box.x + box.w; x += 1) {
			const i = y * aw + x
			if (!filled[i] || mask[i]) continue
			const d = colorDistance(analysis.small[i * 4], analysis.small[i * 4 + 1], analysis.small[i * 4 + 2], fill[i * 3], fill[i * 3 + 1], fill[i * 3 + 2])
			if (d < 14) filled[i] = 0
		}
		core = erode(filled, aw, ah, 1)
	}
	const left = Math.max(0, Math.floor((box.x - pad) * scale)); const top = Math.max(0, Math.floor((box.y - pad) * scale))
	const right = Math.min(full.width, Math.ceil((box.x + box.w + pad) * scale)); const bottom = Math.min(full.height, Math.ceil((box.y + box.h + pad) * scale))
	const width = right - left; const height = bottom - top
	const rgba = new Uint8ClampedArray(width * height * 4)
	const background = [0, 0, 0]
	// 颜色差阈值：按该元素自身对比度自适应
	const distances: number[] = []
	for (let y = box.y; y < box.y + box.h; y += 2) for (let x = box.x; x < box.x + box.w; x += 2) {
		const i = y * aw + x
		if (!mask[i]) continue
		const b = analysis.bgFill
		distances.push(colorDistance(analysis.small[i * 4], analysis.small[i * 4 + 1], analysis.small[i * 4 + 2], b[i * 3], b[i * 3 + 1], b[i * 3 + 2]))
	}
	distances.sort((a, b) => a - b)
	const p90 = distances.length ? distances[Math.floor(distances.length * .9)] : 60
	const low = 6
	const high = Math.max(14, Math.min(60, p90 * .55))
	for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
		const gx = x + left; const gy = y + top
		const inRegion = sampleMask(region, aw, ah, scale, gx, gy)
		if (inRegion <= 0) continue
		const source = (gy * full.width + gx) * 4
		const r = full.data[source]; const g = full.data[source + 1]; const b = full.data[source + 2]
		const out = (y * width + x) * 4
		if (matte === 'block') {
			const coverage = sampleMask(mask, aw, ah, scale, gx, gy)
			if (coverage <= 0) continue
			rgba[out] = r; rgba[out + 1] = g; rgba[out + 2] = b; rgba[out + 3] = Math.round(Math.min(1, coverage * 1.6) * 255)
			continue
		}
		sampleBg(analysis, gx, gy, background)
		const d = colorDistance(r, g, b, background[0], background[1], background[2])
		let alpha = Math.min(1, Math.max(0, (d - low) / (high - low)))
		if (core) alpha = Math.max(alpha, Math.min(1, sampleMask(core, aw, ah, scale, gx, gy) * 1.5))
		alpha *= Math.min(1, inRegion * 1.5)
		if (alpha <= .02) continue
		// 去除背景色污染：F = B + (C - B) / a
		rgba[out] = background[0] + (r - background[0]) / alpha
		rgba[out + 1] = background[1] + (g - background[1]) / alpha
		rgba[out + 2] = background[2] + (b - background[2]) / alpha
		rgba[out + 3] = Math.round(alpha * 255)
	}
	return { left, top, width, height, rgba }
}

/** 背景层：把选中元素的位置用推算背景补齐。返回背景图和同一份背景色估计（供抠图去污染，保证合成后与原图一致） */
export function buildBackground(full: Img, analysis: Analysis, holeMasks: Uint8Array[]): { img: Img; fill: Float32Array } {
	const { aw, ah, scale } = analysis
	const out: Img = { width: full.width, height: full.height, data: new Uint8ClampedArray(full.data) }
	if (!holeMasks.length) return { img: out, fill: analysis.bgFill }
	const union = new Uint8Array(aw * ah)
	for (const mask of holeMasks) for (let i = 0; i < union.length; i += 1) if (mask[i]) union[i] = 1
	const hole = dilate(union, aw, ah, 3)
	// 用“背景已知且不在洞里”的像素推算，保证洞内颜色只来自洞外
	const known = new Uint8Array(aw * ah)
	for (let i = 0; i < known.length; i += 1) known[i] = !hole[i] && !analysis.fg[i] ? 1 : 0
	if (maskArea(known) < known.length * .02) for (let i = 0; i < known.length; i += 1) known[i] = hole[i] ? 0 : 1
	const holeFill = pushPull(analysis.small, 4, known, aw, ah)
	const fill = new Float32Array(analysis.bgFill)
	for (let i = 0; i < hole.length; i += 1) if (hole[i]) { fill[i * 3] = holeFill[i * 3]; fill[i * 3 + 1] = holeFill[i * 3 + 1]; fill[i * 3 + 2] = holeFill[i * 3 + 2] }
	const local: Analysis = { ...analysis, bgFill: fill }
	const softHole = new Float32Array(hole.length)
	for (let i = 0; i < hole.length; i += 1) softHole[i] = hole[i]
	const sample = [0, 0, 0]
	for (let y = 0; y < full.height; y += 1) for (let x = 0; x < full.width; x += 1) {
		const weight = sampleMask(softHole, aw, ah, scale, x, y)
		if (weight <= 0) continue
		sampleBg(local, x, y, sample)
		const i = (y * full.width + x) * 4
		const w = Math.min(1, weight * 1.4)
		out.data[i] = sample[0] * w + out.data[i] * (1 - w)
		out.data[i + 1] = sample[1] * w + out.data[i + 1] * (1 - w)
		out.data[i + 2] = sample[2] * w + out.data[i + 2] * (1 - w)
		out.data[i + 3] = 255
	}
	return { img: out, fill }
}

// ---------- 绿幕抠图（AI 重新生成的元素） ----------

export function hasRealAlpha(img: Img) {
	let transparent = 0
	for (let i = 3; i < img.data.length; i += 4) if (img.data[i] < 250) transparent += 1
	return transparent > img.width * img.height * .02
}

/** 去掉纯色背景（按四角颜色估计，通常是 #00FF00 绿幕），并做溢色抑制 */
export function removeFlatBackground(img: Img): Img {
	if (hasRealAlpha(img)) return trimTransparent(img)
	const { width, height, data } = img
	const corners: number[][] = []
	const patch = Math.max(2, Math.round(Math.min(width, height) * .02))
	for (const [cx, cy] of [[0, 0], [width - patch, 0], [0, height - patch], [width - patch, height - patch]]) {
		let r = 0, g = 0, b = 0, count = 0
		for (let y = cy; y < cy + patch; y += 1) for (let x = cx; x < cx + patch; x += 1) { const i = (y * width + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; count += 1 }
		corners.push([r / count, g / count, b / count])
	}
	// 取四角中最常见的颜色（与其他角最接近的那个）
	let key = corners[0]; let bestScore = Infinity
	for (const candidate of corners) {
		const score = corners.reduce((sum, other) => sum + colorDistance(candidate[0], candidate[1], candidate[2], other[0], other[1], other[2]), 0)
		if (score < bestScore) { bestScore = score; key = candidate }
	}
	const isGreen = key[1] > 140 && key[1] > key[0] + 60 && key[1] > key[2] + 60
	const out = createImg(width, height)
	for (let i = 0; i < width * height; i += 1) {
		const r = data[i * 4]; const g = data[i * 4 + 1]; const b = data[i * 4 + 2]
		const d = colorDistance(r, g, b, key[0], key[1], key[2])
		const alpha = Math.min(1, Math.max(0, (d - 20) / 55))
		if (alpha <= 0) continue
		let nr = key[0] + (r - key[0]) / alpha
		let ng = key[1] + (g - key[1]) / alpha
		let nb = key[2] + (b - key[2]) / alpha
		if (isGreen) ng = Math.min(ng, Math.max(nr, nb) + 8)
		nr = Math.min(255, Math.max(0, nr)); ng = Math.min(255, Math.max(0, ng)); nb = Math.min(255, Math.max(0, nb))
		out.data[i * 4] = nr; out.data[i * 4 + 1] = ng; out.data[i * 4 + 2] = nb; out.data[i * 4 + 3] = Math.round(alpha * 255)
	}
	return trimTransparent(out)
}

export function contentBox(img: Img): Box {
	let minX = img.width, minY = img.height, maxX = -1, maxY = -1
	for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width; x += 1) if (img.data[(y * img.width + x) * 4 + 3] > 8) {
		if (x < minX) minX = x
		if (x > maxX) maxX = x
		if (y < minY) minY = y
		if (y > maxY) maxY = y
	}
	if (maxX < 0) return { x: 0, y: 0, w: img.width, h: img.height }
	return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
}

export function trimTransparent(img: Img): Img {
	return cropImg(img, contentBox(img))
}

/** 把一张 RGBA 图按“完整放入”放到目标框中心 */
export function fitSize(img: Pick<Img, 'width' | 'height'>, box: Pick<Box, 'w' | 'h'>) {
	const ratio = Math.min(box.w / img.width, box.h / img.height)
	const width = Math.max(1, Math.round(img.width * ratio)); const height = Math.max(1, Math.round(img.height * ratio))
	return { width, height }
}

export function fitInto(img: Img, box: Box): Raster {
	const { width, height } = fitSize(img, box)
	const resized = resizeImg(img, width, height)
	return { left: Math.round(box.x + (box.w - width) / 2), top: Math.round(box.y + (box.h - height) / 2), width, height, rgba: resized.data }
}

// ---------- 合成 ----------

export function composite(base: Img, rasters: Raster[]): Img {
	const out: Img = { width: base.width, height: base.height, data: new Uint8ClampedArray(base.data) }
	for (const raster of rasters) {
		for (let y = 0; y < raster.height; y += 1) {
			const gy = y + raster.top
			if (gy < 0 || gy >= out.height) continue
			for (let x = 0; x < raster.width; x += 1) {
				const gx = x + raster.left
				if (gx < 0 || gx >= out.width) continue
				const s = (y * raster.width + x) * 4
				const a = raster.rgba[s + 3] / 255
				if (a <= 0) continue
				const d = (gy * out.width + gx) * 4
				const baseAlpha = out.data[d + 3] / 255
				const alpha = a + baseAlpha * (1 - a)
				for (let c = 0; c < 3; c++) out.data[d + c] = (raster.rgba[s + c] * a + out.data[d + c] * baseAlpha * (1 - a)) / alpha
				out.data[d + 3] = Math.round(alpha * 255)
			}
		}
	}
	return out
}

/** 缩放一个图层到导出画布 */
export function scaleRaster(raster: Raster, factor: number): Raster {
	if (Math.abs(factor - 1) < 1e-6) return raster
	const width = Math.max(1, Math.round(raster.width * factor)); const height = Math.max(1, Math.round(raster.height * factor))
	// 预乘后缩放，避免透明边缘发黑
	const premultiplied = new Uint8ClampedArray(raster.rgba.length)
	for (let i = 0; i < raster.rgba.length; i += 4) {
		const a = raster.rgba[i + 3] / 255
		premultiplied[i] = raster.rgba[i] * a; premultiplied[i + 1] = raster.rgba[i + 1] * a; premultiplied[i + 2] = raster.rgba[i + 2] * a; premultiplied[i + 3] = raster.rgba[i + 3]
	}
	const resized = resizeImg({ width: raster.width, height: raster.height, data: premultiplied }, width, height)
	const rgba = resized.data
	for (let i = 0; i < rgba.length; i += 4) {
		const a = rgba[i + 3] / 255
		if (a > 0) { rgba[i] = Math.min(255, rgba[i] / a); rgba[i + 1] = Math.min(255, rgba[i + 1] / a); rgba[i + 2] = Math.min(255, rgba[i + 2] / a) }
	}
	return { left: Math.round(raster.left * factor), top: Math.round(raster.top * factor), width, height, rgba }
}

/** 掩码的边缘描线（用于界面高亮） */
export function maskOutline(mask: Uint8Array, width: number, height: number): Uint8Array {
	const out = new Uint8Array(mask.length)
	for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
		const i = y * width + x
		if (!mask[i]) continue
		if (x === 0 || y === 0 || x === width - 1 || y === height - 1 || !mask[i - 1] || !mask[i + 1] || !mask[i - width] || !mask[i + width]) out[i] = 1
	}
	return out
}
