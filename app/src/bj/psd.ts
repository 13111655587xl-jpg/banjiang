// 极简 PSD 写入器：RGB 8 位，支持透明像素图层、图层组、中文图层名、隐藏图层和分辨率。
// 不依赖 Photoshop，也不依赖第三方库。图层数据使用 PackBits(RLE) 压缩。

export type PsdPixelLayer = {
	name: string
	left: number
	top: number
	width: number
	height: number
	/** RGBA，长度 = width * height * 4；省略表示空图层 */
	rgba?: Uint8ClampedArray
	hidden?: boolean
	/** 0-255 */
	opacity?: number
	/** 可编辑文字图层的 TySh 数据（见 psdText.ts）；像素作为显示缓存 */
	tySh?: Uint8Array
	/** 其他附加图层信息块（原样写入） */
	extraBlocks?: Array<{ key: string; data: Uint8Array }>
	/** 图层 ID（lyid） */
	layerId?: number
}

export type PsdGroup = {
	name: string
	children: PsdNode[]
	hidden?: boolean
	opened?: boolean
}

export type PsdNode = PsdPixelLayer | PsdGroup

export type PsdDocument = {
	width: number
	height: number
	ppi: number
	/** 从下到上 */
	children: PsdNode[]
	/** 合成预览（RGBA，width*height*4） */
	composite: Uint8ClampedArray
	/** 文档级附加信息块（如文字图层需要的 Txt2） */
	globalBlocks?: Array<{ key: string; data: Uint8Array }>
	/** 替换默认图像资源段（测试用，原样写入） */
	rawResources?: Uint8Array
}

function isGroup(node: PsdNode): node is PsdGroup {
	return Array.isArray((node as PsdGroup).children)
}

class ByteWriter {
	private chunks: Uint8Array[] = []
	private current = new Uint8Array(1 << 16)
	private offset = 0
	length = 0

	private ensure(size: number) {
		if (this.offset + size <= this.current.length) return
		this.chunks.push(this.current.subarray(0, this.offset))
		this.current = new Uint8Array(Math.max(1 << 16, size))
		this.offset = 0
	}
	u8(value: number) { this.ensure(1); this.current[this.offset++] = value & 0xff; this.length += 1 }
	u16(value: number) { this.ensure(2); this.current[this.offset++] = (value >>> 8) & 0xff; this.current[this.offset++] = value & 0xff; this.length += 2 }
	i16(value: number) { this.u16(value < 0 ? value + 0x10000 : value) }
	u32(value: number) {
		this.ensure(4)
		this.current[this.offset++] = (value >>> 24) & 0xff
		this.current[this.offset++] = (value >>> 16) & 0xff
		this.current[this.offset++] = (value >>> 8) & 0xff
		this.current[this.offset++] = value & 0xff
		this.length += 4
	}
	i32(value: number) { this.u32(value >>> 0) }
	ascii(text: string) { for (let i = 0; i < text.length; i += 1) this.u8(text.charCodeAt(i)) }
	bytes(data: Uint8Array) {
		if (data.length > 1 << 15) {
			this.chunks.push(this.current.subarray(0, this.offset))
			this.chunks.push(data)
			this.current = new Uint8Array(1 << 16)
			this.offset = 0
			this.length += data.length
			return
		}
		this.ensure(data.length)
		this.current.set(data, this.offset)
		this.offset += data.length
		this.length += data.length
	}
	zeros(count: number) { for (let i = 0; i < count; i += 1) this.u8(0) }
	toBytes() {
		const out = new Uint8Array(this.length)
		let position = 0
		for (const chunk of [...this.chunks, this.current.subarray(0, this.offset)]) { out.set(chunk, position); position += chunk.length }
		return out
	}
}

/** PackBits 压缩一行，写入 out[offset...]，返回新的 offset */
export function packBits(row: Uint8Array, out: Uint8Array, offset: number) {
	const n = row.length
	let i = 0
	let o = offset
	while (i < n) {
		let run = 1
		while (i + run < n && run < 128 && row[i + run] === row[i]) run += 1
		if (run >= 3) {
			out[o++] = (257 - run) & 0xff
			out[o++] = row[i]
			i += run
			continue
		}
		const start = i
		while (i < n && i - start < 128) {
			if (i + 2 < n && row[i] === row[i + 1] && row[i] === row[i + 2]) break
			i += 1
		}
		out[o++] = i - start - 1
		for (let k = start; k < i; k += 1) out[o++] = row[k]
	}
	return o
}

/** 把一个通道编码为 RLE：返回 [每行长度, 压缩数据] */
function encodeChannel(plane: Uint8Array, width: number, height: number) {
	const counts = new Array<number>(height)
	const buffer = new Uint8Array(height * (width + Math.ceil(width / 128) + 2))
	let offset = 0
	for (let y = 0; y < height; y += 1) {
		const before = offset
		offset = packBits(plane.subarray(y * width, y * width + width), buffer, offset)
		counts[y] = offset - before
	}
	return { counts, data: buffer.slice(0, offset) }
}

function extractPlane(rgba: Uint8ClampedArray, channel: number, pixelCount: number) {
	const plane = new Uint8Array(pixelCount)
	for (let i = 0, j = channel; i < pixelCount; i += 1, j += 4) plane[i] = rgba[j]
	return plane
}

type EncodedChannel = { id: number; payload: Uint8Array }

function encodeLayerChannels(layer: PsdPixelLayer): { rect: [number, number, number, number]; channels: EncodedChannel[] } {
	const ids = [-1, 0, 1, 2]
	const empty = () => ({ rect: [0, 0, 0, 0] as [number, number, number, number], channels: ids.map((id) => ({ id, payload: new Uint8Array([0, 0]) })) })
	if (!layer.rgba || layer.width <= 0 || layer.height <= 0) return empty()
	// 裁到非透明像素的外接矩形
	const { width, height, rgba } = layer
	let minX = width, minY = height, maxX = -1, maxY = -1
	for (let y = 0; y < height; y += 1) {
		const rowStart = y * width * 4
		for (let x = 0; x < width; x += 1) {
			if (rgba[rowStart + x * 4 + 3] !== 0) {
				if (x < minX) minX = x
				if (x > maxX) maxX = x
				if (y < minY) minY = y
				if (y > maxY) maxY = y
			}
		}
	}
	if (maxX < 0) return empty()
	const w = maxX - minX + 1
	const h = maxY - minY + 1
	const cropped = new Uint8ClampedArray(w * h * 4)
	for (let y = 0; y < h; y += 1) {
		const from = ((y + minY) * width + minX) * 4
		cropped.set(rgba.subarray(from, from + w * 4), y * w * 4)
	}
	const channels: EncodedChannel[] = ids.map((id) => {
		const plane = extractPlane(cropped, id === -1 ? 3 : id, w * h)
		const { counts, data } = encodeChannel(plane, w, h)
		const payload = new Uint8Array(2 + counts.length * 2 + data.length)
		payload[0] = 0; payload[1] = 1
		counts.forEach((count, index) => { payload[2 + index * 2] = count >>> 8; payload[3 + index * 2] = count & 0xff })
		payload.set(data, 2 + counts.length * 2)
		return { id, payload }
	})
	const top = layer.top + minY
	const left = layer.left + minX
	return { rect: [top, left, top + h, left + w], channels }
}

function pascalAscii(name: string) {
	const ascii = name.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60) || 'Layer'
	return ascii
}

function writeTaggedBlock(writer: ByteWriter, key: string, body: (inner: ByteWriter) => void) {
	const inner = new ByteWriter()
	body(inner)
	while (inner.length % 4 !== 0) inner.u8(0)
	writer.ascii('8BIM')
	writer.ascii(key)
	writer.u32(inner.length)
	writer.bytes(inner.toBytes())
}

type FlatRecord = {
	name: string
	hidden: boolean
	opacity: number
	rect: [number, number, number, number]
	channels: EncodedChannel[]
	section?: 'open' | 'closed' | 'end'
	tySh?: Uint8Array
	extraBlocks?: Array<{ key: string; data: Uint8Array }>
	layerId?: number
}

function flatten(nodes: PsdNode[], out: FlatRecord[]) {
	for (const node of nodes) {
		if (isGroup(node)) {
			out.push({ name: '</Layer group>', hidden: false, opacity: 255, section: 'end', ...encodeLayerChannels({ name: '', left: 0, top: 0, width: 0, height: 0 }) })
			flatten(node.children, out)
			out.push({ name: node.name, hidden: Boolean(node.hidden), opacity: 255, section: node.opened === false ? 'closed' : 'open', ...encodeLayerChannels({ name: '', left: 0, top: 0, width: 0, height: 0 }) })
		} else {
			out.push({ name: node.name, hidden: Boolean(node.hidden), opacity: node.opacity ?? 255, tySh: node.tySh, extraBlocks: node.extraBlocks, layerId: node.layerId, ...encodeLayerChannels(node) })
		}
	}
}

function writeLayerRecord(writer: ByteWriter, record: FlatRecord) {
	const [top, left, bottom, right] = record.rect
	writer.i32(top); writer.i32(left); writer.i32(bottom); writer.i32(right)
	writer.u16(record.channels.length)
	for (const channel of record.channels) { writer.i16(channel.id); writer.u32(channel.payload.length) }
	writer.ascii('8BIM')
	writer.ascii(record.section && record.section !== 'end' ? 'pass' : 'norm')
	writer.u8(record.opacity)
	writer.u8(0) // clipping
	let flags = 0x08 // bit 3：bit 4 有效
	if (record.hidden) flags |= 0x02
	if (record.section) flags |= 0x10 // 像素数据与外观无关（组/分隔）
	writer.u8(flags)
	writer.u8(0)
	const extra = new ByteWriter()
	extra.u32(0) // 图层蒙版
	extra.u32(40) // 混合范围
	for (let i = 0; i < 10; i += 1) { extra.u8(0); extra.u8(0); extra.u8(0xff); extra.u8(0xff) }
	const ascii = pascalAscii(record.name)
	const nameLength = Math.min(255, ascii.length)
	extra.u8(nameLength)
	extra.ascii(ascii.slice(0, nameLength))
	let padded = 1 + nameLength
	while (padded % 4 !== 0) { extra.u8(0); padded += 1 }
	writeTaggedBlock(extra, 'luni', (inner) => {
		inner.u32(record.name.length)
		for (let i = 0; i < record.name.length; i += 1) inner.u16(record.name.charCodeAt(i))
	})
	if (record.layerId !== undefined) {
		const id = record.layerId
		writeTaggedBlock(extra, 'lyid', (inner) => inner.u32(id))
	}
	for (const block of record.extraBlocks ?? []) writeTaggedBlock(extra, block.key, (inner) => inner.bytes(block.data))
	if (record.tySh) {
		const data = record.tySh
		writeTaggedBlock(extra, 'TySh', (inner) => inner.bytes(data))
	}
	if (record.section) {
		writeTaggedBlock(extra, 'lsct', (inner) => {
			inner.u32(record.section === 'end' ? 3 : record.section === 'closed' ? 2 : 1)
			if (record.section !== 'end') { inner.ascii('8BIM'); inner.ascii('pass') }
		})
	}
	writer.u32(extra.length)
	writer.bytes(extra.toBytes())
}

export function writePsd(doc: PsdDocument): Uint8Array {
	const { width, height } = doc
	if (width < 1 || height < 1 || width > 30000 || height > 30000) throw new Error('PSD 尺寸无效')
	if (doc.composite.length !== width * height * 4) throw new Error('合成图尺寸与画布不一致')
	const writer = new ByteWriter()
	// 文件头
	writer.ascii('8BPS'); writer.u16(1); writer.zeros(6)
	writer.u16(3); writer.u32(height); writer.u32(width); writer.u16(8); writer.u16(3)
	// 颜色模式数据
	writer.u32(0)
	// 图像资源：分辨率
	const resources = new ByteWriter()
	resources.ascii('8BIM'); resources.u16(0x03ed); resources.u16(0) // 空 pascal 名（含填充）
	resources.u32(16)
	const fixed = Math.round(doc.ppi * 65536)
	resources.u32(fixed); resources.u16(1); resources.u16(2)
	resources.u32(fixed); resources.u16(1); resources.u16(2)
	if (doc.rawResources) { writer.u32(doc.rawResources.length); writer.bytes(doc.rawResources) }
	else { writer.u32(resources.length); writer.bytes(resources.toBytes()) }
	// 图层与蒙版
	const records: FlatRecord[] = []
	flatten(doc.children, records)
	const layerInfo = new ByteWriter()
	layerInfo.i16(records.length) // 必须为正：负数会让 Photoshop 读文字图层时报“意外地遇到文件尾”
	for (const record of records) writeLayerRecord(layerInfo, record)
	for (const record of records) for (const channel of record.channels) layerInfo.bytes(channel.payload)
	while (layerInfo.length % 4 !== 0) layerInfo.u8(0)
	const globals = new ByteWriter()
	for (const block of doc.globalBlocks ?? []) writeTaggedBlock(globals, block.key, (inner) => inner.bytes(block.data))
	writer.u32(4 + layerInfo.length + 4 + globals.length)
	writer.u32(layerInfo.length)
	writer.bytes(layerInfo.toBytes())
	writer.u32(0) // 全局蒙版
	if (globals.length) writer.bytes(globals.toBytes())
	// 合成图（RLE）
	const pixelCount = width * height
	const encoded = [0, 1, 2].map((channel) => encodeChannel(extractPlane(doc.composite, channel, pixelCount), width, height))
	writer.u16(1)
	for (const channel of encoded) for (const count of channel.counts) writer.u16(count)
	for (const channel of encoded) writer.bytes(channel.data)
	return writer.toBytes()
}
