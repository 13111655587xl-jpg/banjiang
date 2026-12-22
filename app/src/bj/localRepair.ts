import type { Analysis, Box, Img, Raster } from './imaging'

export type LocalRepair = {
	background?: Img
	foreground?: Img
	backgroundName?: string
	foregroundName?: string
	useBackground: boolean
	useForeground: boolean
	/** Explicit replacement, including at the original position. Importing never enables it. */
	replaceForeground?: boolean
	paddingPx: number
	featherPx: number
}

export const defaultRepair: LocalRepair = { useBackground: true, useForeground: false, replaceForeground: false, paddingPx: 0, featherPx: 24 }

export type RepairIntent = {
	enabled?: boolean
	kind?: string
	offsetX?: number
	offsetY?: number
	showEditable?: boolean
	text?: { editable: boolean; content: string }
	regen?: { use: boolean; img?: Img }
	repair?: LocalRepair
}

/** Prepared assets are not edits. A fallback follows movement; replacement is explicit. */
export function repairActivity(layer: RepairIntent) {
	const moved = Boolean(layer.offsetX || layer.offsetY)
	const text = Boolean(layer.kind === 'text' && layer.showEditable && layer.text?.editable && layer.text.content.trim())
	const foreground = Boolean(!text && layer.repair?.foreground && (layer.repair.replaceForeground || (moved && layer.repair.useForeground)))
	const regenerated = Boolean(!text && !foreground && layer.regen?.use && layer.regen.img)
	const active = layer.enabled !== false
	return {
		moved, text: active && text, foreground: active && foreground, regenerated: active && regenerated,
		background: Boolean(active && layer.repair?.background && layer.repair.useBackground && (moved || text || foreground || regenerated)),
	}
}

/** Inward feathering keeps original RGB. This softens a region, not an object segmentation. */
export function featherSource(raster: Raster, radius: number): Raster {
	const size = Math.max(0, Math.min(32, Number.isFinite(radius) ? radius : 0))
	if (!size) return raster
	const { width: w, height: h, rgba } = raster
	const distance = new Float32Array(w * h)
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const i = y * w + x
		distance[i] = rgba[i * 4 + 3] ? Math.min(x + 1, y + 1, w - x, h - y, size + 1) : 0
	}
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const i = y * w + x
		if (x) distance[i] = Math.min(distance[i], distance[i - 1] + 1)
		if (y) distance[i] = Math.min(distance[i], distance[i - w] + 1)
	}
	for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
		const i = y * w + x
		if (x + 1 < w) distance[i] = Math.min(distance[i], distance[i + 1] + 1)
		if (y + 1 < h) distance[i] = Math.min(distance[i], distance[i + w] + 1)
	}
	const out = new Uint8ClampedArray(rgba)
	for (let i = 0; i < distance.length; i++) {
		const t = Math.min(1, distance[i] / (size + 1))
		out[i * 4 + 3] = rgba[i * 4 + 3] * t * t * (3 - 2 * t)
	}
	return { ...raster, rgba: out }
}

/** Hue adjustment preserves per-pixel lightness, saturation, and alpha. */
export function shiftHue(raster: Raster, degrees: number): Raster {
	if (!Number.isFinite(degrees) || degrees % 360 === 0) return raster
	const rgba = new Uint8ClampedArray(raster.rgba)
	for (let i = 0; i < rgba.length; i += 4) {
		const r = rgba[i] / 255, g = rgba[i + 1] / 255, b = rgba[i + 2] / 255
		const max = Math.max(r, g, b), min = Math.min(r, g, b), c = max - min
		if (!c || !rgba[i + 3]) continue
		const h = (((max === r ? (g - b) / c : max === g ? (b - r) / c + 2 : (r - g) / c + 4) + degrees / 60) % 6 + 6) % 6
		const x = c * (1 - Math.abs(h % 2 - 1))
		const rgb = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x]
		for (let k = 0; k < 3; k++) rgba[i + k] = (rgb[k] + min) * 255
	}
	return { ...raster, rgba }
}

/** Local assets share the source coordinate system. Never silently fit or stretch them. */
export function validateRepairImage(full: Img, image: Img, kind: 'background' | 'foreground') {
	if (image.width !== full.width || image.height !== full.height || image.data.length !== full.width * full.height * 4) {
		throw new Error(`请使用与原图相同画布的图片（${full.width} × ${full.height}），并保持元素原位置`)
	}
	if (kind === 'foreground') {
		let transparent = 0, visible = 0
		for (let i = 3; i < image.data.length; i += 4) {
			if (image.data[i] <= 8) transparent++
			if (image.data[i] >= 32) visible++
		}
		if (!visible) throw new Error('透明前景没有可见内容')
		if (transparent < full.width * full.height * .02) throw new Error('前景需要真实透明通道；纯色底和棋盘格图片不能直接当作透明前景')
	} else {
		for (let i = 3; i < image.data.length; i += 4) if (image.data[i] !== 255) throw new Error('背景补图须为不透明图片')
	}
}

export function fullResolutionBox(box: Box, analysis: Pick<Analysis, 'aw' | 'ah'>, full: Img): Box {
	if (analysis.aw <= 0 || analysis.ah <= 0) throw new Error('分析画布无效')
	const x = Math.floor(box.x * full.width / analysis.aw), y = Math.floor(box.y * full.height / analysis.ah)
	return { x, y, w: Math.ceil((box.x + box.w) * full.width / analysis.aw) - x, h: Math.ceil((box.y + box.h) * full.height / analysis.ah) - y }
}

/** Copy the local footprint while protecting other supplied masks in analysis coordinates. */
export function applyLocalBackgrounds(base: Img, full: Img, analysis: Pick<Analysis, 'aw' | 'ah'>, regions: Array<{ box: Box; mask?: Uint8Array; repair?: LocalRepair }>): Img {
	if (base.width !== full.width || base.height !== full.height || base.data.length !== full.data.length) throw new Error('背景与原图尺寸不一致')
	if (!regions.some(region => region.repair?.useBackground && region.repair.background)) return base
	const { aw, ah } = analysis
	if (!Number.isInteger(aw) || !Number.isInteger(ah) || aw <= 0 || ah <= 0) throw new Error('分析画布无效')
	const owners = regions.some(region => region.mask) ? new Uint32Array(aw * ah) : undefined
	for (const { mask } of regions) {
		if (!mask) continue
		if (mask.length !== aw * ah) throw new Error('图层范围与画布不匹配')
		for (let i = 0; i < mask.length; i++) if (mask[i]) owners![i]++
	}
	let output: Uint8ClampedArray | undefined
	for (const { box, mask, repair } of regions) {
		if (!repair?.useBackground || !repair.background) continue
		validateRepairImage(full, repair.background, 'background')
		if (!Number.isFinite(repair.paddingPx) || !Number.isFinite(repair.featherPx)) throw new Error('补图边界参数无效')
		const pad = Math.max(0, Math.min(256, repair.paddingPx)), feather = Math.max(0, Math.min(128, repair.featherPx))
		const area = fullResolutionBox(box, analysis, full)
		const x0 = area.x - pad, y0 = area.y - pad, x1 = area.x + area.w + pad, y1 = area.y + area.h + pad
		const left = Math.max(0, Math.floor(x0 - feather)), right = Math.min(full.width, Math.ceil(x1 + feather))
		const top = Math.max(0, Math.floor(y0 - feather)), bottom = Math.min(full.height, Math.ceil(y1 + feather))
		output ??= new Uint8ClampedArray(base.data)
		for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
			// With an owned region, generated pixels must never leak into unrelated source pixels.
			const m = Math.min(ah - 1, Math.floor(y * ah / full.height)) * aw + Math.min(aw - 1, Math.floor(x * aw / full.width))
			if (mask && !mask[m]) continue
			if (owners) {
				// Match fidelity.ts sourceMaskIndex exactly, including unequal axis scales.
				if (owners[m] > (mask?.[m] ? 1 : 0)) continue
			}
			const distance = Math.max(x0 - (x + .5), (x + .5) - x1, y0 - (y + .5), (y + .5) - y1, 0)
			const t = feather ? Math.max(0, 1 - distance / feather) : 1
			const weight = t * t * (3 - 2 * t)
			if (weight <= 0) continue
			const i = (y * full.width + x) * 4
			const baseWeight = output[i + 3] * (1 - weight), patchWeight = repair.background.data[i + 3] * weight
			const alpha = baseWeight + patchWeight
			for (let c = 0; c < 3; c++) output[i + c] = alpha ? (output[i + c] * baseWeight + repair.background.data[i + c] * patchWeight) / alpha : 0
			output[i + 3] = alpha
		}
	}
	return output ? { ...base, data: output } : base
}

/** Trim empty canvas padding only; preserve source coordinates and soft alpha. */
export function alignedForeground(full: Img, image: Img): Raster {
	validateRepairImage(full, image, 'foreground')
	let left = image.width, top = image.height, right = 0, bottom = 0
	for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
		if (!image.data[(y * image.width + x) * 4 + 3]) continue
		left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1)
	}
	const width = right - left, height = bottom - top
	const rgba = new Uint8ClampedArray(width * height * 4)
	for (let y = top; y < bottom; y++) {
		const from = (y * image.width + left) * 4
		rgba.set(image.data.subarray(from, from + width * 4), (y - top) * width * 4)
	}
	return { left, top, width, height, rgba }
}
