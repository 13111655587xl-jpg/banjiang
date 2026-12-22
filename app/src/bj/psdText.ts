// 生成 Photoshop 可编辑文字图层（TySh 块）。
// 结构与写法参照开源项目 PhotoCraft（MIT/Apache-2.0）的 photocraft-text / photocraft-psd：
// crates/text/src/psd.rs（build_tysh / build_engine_data）、crates/text/src/engine_data.rs、
// crates/psd/src/descriptor.rs。这里只保留“新建一个点文字图层”需要的部分。

// ---------------- EngineData（类 PostScript 文本格式） ----------------

export type EValue =
	| { t: 'dict'; v: Array<[string, EValue]> }
	| { t: 'array'; v: EValue[] }
	| { t: 'string'; v: string }
	| { t: 'int'; v: number }
	| { t: 'real'; v: number }
	| { t: 'bool'; v: boolean }

const dict = (entries: Array<[string, EValue]>): EValue => ({ t: 'dict', v: entries })
const arr = (items: EValue[]): EValue => ({ t: 'array', v: items })
const str = (v: string): EValue => ({ t: 'string', v })
const int = (v: number): EValue => ({ t: 'int', v: Math.round(v) })
const real = (v: number): EValue => ({ t: 'real', v })
const bool = (v: boolean): EValue => ({ t: 'bool', v })

/** Photoshop 的小数写法：1.0、.5、-.25 */
export function formatReal(r: number): string {
	if (!Number.isFinite(r)) return '0.0'
	if (Number.isInteger(r) && Math.abs(r) < 1e15) return r.toFixed(1)
	let s = r.toFixed(5)
	while (s.endsWith('0')) s = s.slice(0, -1)
	if (s === '0.' || s === '-0.') return '0.0'
	if (s.startsWith('0.')) s = s.slice(1)
	else if (s.startsWith('-0.')) s = '-' + s.slice(2)
	return s
}

function isContainer(v: EValue) {
	return v.t === 'dict' || (v.t === 'array' && v.v.some((x) => x.t === 'dict' || x.t === 'array'))
}

class Bytes {
	parts: number[] = []
	ascii(s: string) { for (let i = 0; i < s.length; i += 1) this.parts.push(s.charCodeAt(i) & 0xff) }
	byte(b: number) { this.parts.push(b & 0xff) }
	tabs(n: number) { for (let i = 0; i < n; i += 1) this.parts.push(9) }
}

function writeValue(v: EValue, depth: number, out: Bytes) {
	switch (v.t) {
		case 'dict':
			out.ascii('<<\n')
			for (const [k, x] of v.v) {
				out.tabs(depth + 1)
				out.ascii('/' + k)
				if (isContainer(x)) { out.ascii('\n'); out.tabs(depth + 1) } else out.ascii(' ')
				writeValue(x, depth + 1, out)
				out.ascii('\n')
			}
			out.tabs(depth)
			out.ascii('>>')
			return
		case 'array':
			if (isContainer(v)) {
				out.ascii('[\n')
				for (const x of v.v) { out.tabs(depth); writeValue(x, depth, out); out.ascii('\n') }
				out.tabs(depth)
				out.ascii(']')
			} else {
				out.ascii('[')
				for (const x of v.v) { out.ascii(' '); writeValue(x, depth, out) }
				out.ascii(' ]')
			}
			return
		case 'string': {
			out.ascii('(')
			const raw = [0xfe, 0xff]
			for (let i = 0; i < v.v.length; i += 1) { const c = v.v.charCodeAt(i); raw.push(c >> 8, c & 0xff) }
			for (const c of raw) {
				if (c === 0x28 || c === 0x29 || c === 0x5c) out.byte(0x5c)
				out.byte(c)
			}
			out.ascii(')')
			return
		}
		case 'int': out.ascii(String(v.v)); return
		case 'real': out.ascii(formatReal(v.v)); return
		case 'bool': out.ascii(v.v ? 'true' : 'false'); return
	}
}

export function writeEngineData(v: EValue): Uint8Array {
	const out = new Bytes()
	out.ascii('\n\n')
	writeValue(v, 0, out)
	out.ascii('\n')
	return Uint8Array.from(out.parts)
}

// ---------------- 动作描述符（Descriptor） ----------------

type DValue =
	| { t: 'TEXT'; v: string }
	| { t: 'enum'; type: string; v: string }
	| { t: 'doub'; v: number }
	| { t: 'UntF'; unit: string; v: number }
	| { t: 'long'; v: number }
	| { t: 'tdta'; v: Uint8Array }
	| { t: 'Objc'; v: Descriptor }

type Descriptor = { cls: string; items: Array<[string, DValue]> }

class BinWriter {
	parts: Uint8Array[] = []
	length = 0
	push(b: Uint8Array) { this.parts.push(b); this.length += b.length }
	u8(v: number) { this.push(Uint8Array.of(v & 0xff)) }
	u16(v: number) { this.push(Uint8Array.of((v >> 8) & 0xff, v & 0xff)) }
	u32(v: number) { this.push(Uint8Array.of((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff)) }
	i32(v: number) { this.u32(v >>> 0) }
	f64(v: number) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, false); this.push(b) }
	ascii(s: string) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i += 1) b[i] = s.charCodeAt(i); this.push(b) }
	toBytes() { const out = new Uint8Array(this.length); let p = 0; for (const b of this.parts) { out.set(b, p); p += b.length } return out }
}

// Photoshop 只对真正的四字符代码（OSType）写“长度 0 + 4 字节”，其余字符串 ID 即使正好 4 个字符也写明长度
const stringIds = new Set(['warp'])
function writeId(w: BinWriter, id: string) {
	if (id.length === 4 && !stringIds.has(id)) { w.u32(0); w.ascii(id) } else { w.u32(id.length); w.ascii(id) }
}

function writeUnicode(w: BinWriter, s: string, nul: boolean) {
	const n = s.length + (nul ? 1 : 0)
	w.u32(n)
	for (let i = 0; i < s.length; i += 1) w.u16(s.charCodeAt(i))
	if (nul) w.u16(0)
}

function writeDescriptor(w: BinWriter, d: Descriptor) {
	// 描述符名称：Photoshop 写的是带结尾 NUL 的空串（长度 1），长度 0 会导致打开失败
	writeUnicode(w, '', true)
	writeId(w, d.cls)
	w.u32(d.items.length)
	for (const [key, value] of d.items) {
		writeId(w, key)
		w.ascii(value.t)
		switch (value.t) {
			case 'TEXT': writeUnicode(w, value.v, true); break
			case 'enum': writeId(w, value.type); writeId(w, value.v); break
			case 'doub': w.f64(value.v); break
			case 'UntF': w.ascii(value.unit); w.f64(value.v); break
			case 'long': w.i32(value.v); break
			case 'tdta': w.u32(value.v.length); w.push(value.v); break
			case 'Objc': writeDescriptor(w, value.v); break
		}
	}
}

// ---------------- 文字图层 ----------------

export type TextLayerSpec = {
	/** 文字内容，换行用 \n */
	text: string
	/** 字体 PostScript 名，例如 PingFangSC-Semibold */
	font: string
	/** 字号（文档像素） */
	sizePx: number
	/** 行距（像素），省略为自动 */
	leadingPx?: number
	/** 0-255 */
	color: [number, number, number]
	/** 第一行基线左端的位置（文档像素） */
	x: number
	y: number
	align?: 'left' | 'center' | 'right'
	/** 文字字距，1/1000 em */
	tracking?: number
	/** 写入 TySh 的 TextIndex（每个文字图层不同） */
	index: number
	/** 竖排 */
	vertical?: boolean
}

function styleSheetData(spec: TextLayerSpec): EValue {
	const [r, g, b] = spec.color.map((c) => Math.min(1, Math.max(0, c / 255)))
	return dict([
		['Font', int(0)],
		['FontSize', real(spec.sizePx)],
		['FauxBold', bool(false)],
		['FauxItalic', bool(false)],
		['AutoLeading', bool(spec.leadingPx === undefined)],
		['Leading', real(spec.leadingPx ?? 0)],
		['HorizontalScale', real(1)],
		['VerticalScale', real(1)],
		['Tracking', int(spec.tracking ?? 0)],
		['AutoKerning', bool(true)],
		['Kerning', int(0)],
		['BaselineShift', real(0)],
		['FontCaps', int(0)],
		['Underline', bool(false)],
		['Strikethrough', bool(false)],
		['Ligatures', bool(true)],
		['DLigatures', bool(false)],
		['FillFlag', bool(true)],
		['FillColor', dict([['Type', int(1)], ['Values', arr([real(1), real(r), real(g), real(b)])]])],
	])
}

function paragraphProperties(spec: TextLayerSpec): EValue {
	const justification = spec.align === 'right' ? 1 : spec.align === 'center' ? 2 : 0
	return dict([
		['Justification', int(justification)],
		['FirstLineIndent', real(0)],
		['StartIndent', real(0)],
		['EndIndent', real(0)],
		['SpaceBefore', real(0)],
		['SpaceAfter', real(0)],
		['AutoHyphenate', bool(false)],
		['AutoLeading', real(1.2)],
		['LeadingType', int(0)],
	])
}

function fontEntry(name: string): EValue {
	return dict([['Name', str(name)], ['Script', int(0)], ['FontType', int(1)], ['Synthetic', int(0)]])
}

export function buildEngineData(spec: TextLayerSpec): EValue {
	const text = spec.text.replace(/\r?\n/g, '\r')
	const edText = text + '\r'
	const total = edText.length // UTF-16 码元数
	const paragraphs = text.split('\r')
	const writing = spec.vertical ? 2 : 0
	const photoshop = dict([
		['ShapeType', int(0)],
		['PointBase', arr([real(0), real(0)])],
		['Base', dict([
			['ShapeType', int(0)],
			['TransformPoint0', arr([real(1), real(0)])],
			['TransformPoint1', arr([real(0), real(1)])],
			['TransformPoint2', arr([real(0), real(0)])],
		])],
	])
	const resources = () => dict([
		['FontSet', arr([fontEntry(spec.font)])],
		['StyleSheetSet', arr([dict([['Name', str('Normal RGB')], ['StyleSheetData', styleSheetData(spec)]])])],
		['ParagraphSheetSet', arr([dict([['Name', str('Normal RGB')], ['DefaultStyleSheet', int(0)], ['Properties', paragraphProperties(spec)]])])],
		['TheNormalStyleSheet', int(0)],
		['TheNormalParagraphSheet', int(0)],
	])
	return dict([
		['EngineDict', dict([
			['Editor', dict([['Text', str(edText)]])],
			['ParagraphRun', dict([
				// 每个段落（以 \r 结束）一个 run，否则 Photoshop 会把多行并成一行
				['RunArray', arr(paragraphs.map(() => dict([['ParagraphSheet', dict([['DefaultStyleSheet', int(0)], ['Properties', paragraphProperties(spec)]])]])))],
				['RunLengthArray', arr(paragraphs.map((line) => int(line.length + 1)))],
				['IsJoinable', int(1)],
			])],
			['StyleRun', dict([
				['RunArray', arr([dict([['StyleSheet', dict([['StyleSheetData', styleSheetData(spec)]])]])])],
				['RunLengthArray', arr([int(total)])],
				['IsJoinable', int(2)],
			])],
			['AntiAlias', int(4)],
			['UseFractionalGlyphWidths', bool(true)],
			['Rendered', dict([
				['Version', int(1)],
				['Shapes', dict([
					['WritingDirection', int(writing)],
					['Children', arr([dict([
						['ShapeType', int(0)],
						['Procession', int(writing === 2 ? 1 : 0)],
						['Lines', dict([['WritingDirection', int(writing)], ['Children', arr([])]])],
						['Cookie', dict([['Photoshop', photoshop]])],
					])])],
				])],
			])],
		])],
		['ResourceDict', resources()],
		['DocumentResources', resources()],
	])
}

/** 生成 TySh 块数据（不含 8BIM/键/长度头） */
export function buildTySh(spec: TextLayerSpec, inkWidth: number): Uint8Array {
	const lines = spec.text.split(/\r?\n/)
	const leading = spec.leadingPx ?? spec.sizePx * 1.2
	// 点文字：坐标相对基线起点
	const left = spec.align === 'center' ? -inkWidth / 2 : spec.align === 'right' ? -inkWidth : 0
	const top = -spec.sizePx * 0.88
	const bottom = spec.sizePx * 0.12 + (lines.length - 1) * leading
	const rect = (cls: string): DValue => ({ t: 'Objc', v: { cls, items: [
		['Left', { t: 'UntF', unit: '#Pnt', v: left }],
		['Top ', { t: 'UntF', unit: '#Pnt', v: top }],
		['Rght', { t: 'UntF', unit: '#Pnt', v: left + inkWidth }],
		['Btom', { t: 'UntF', unit: '#Pnt', v: bottom }],
	] } })
	const text: Descriptor = { cls: 'TxLr', items: [
		['Txt ', { t: 'TEXT', v: spec.text.replace(/\r?\n/g, '\r') }],
		['textGridding', { t: 'enum', type: 'textGridding', v: 'None' }],
		['Ornt', { t: 'enum', type: 'Ornt', v: spec.vertical ? 'Vrtc' : 'Hrzn' }],
		['AntA', { t: 'enum', type: 'Annt', v: 'AnSm' }],
		['bounds', rect('bounds')],
		['boundingBox', rect('boundingBox')],
		['TextIndex', { t: 'long', v: spec.index }],
		['EngineData', { t: 'tdta', v: writeEngineData(buildEngineData(spec)) }],
	] }
	const warp: Descriptor = { cls: 'warp', items: [
		['warpStyle', { t: 'enum', type: 'warpStyle', v: 'warpNone' }],
		['warpValue', { t: 'doub', v: 0 }],
		['warpPerspective', { t: 'doub', v: 0 }],
		['warpPerspectiveOther', { t: 'doub', v: 0 }],
		['warpRotate', { t: 'enum', type: 'Ornt', v: 'Hrzn' }],
	] }
	const w = new BinWriter()
	w.u16(1)
	for (const m of [1, 0, 0, 1, spec.x, spec.y]) w.f64(m)
	w.u16(50)
	w.u32(16)
	writeDescriptor(w, text)
	w.u16(1)
	w.u32(16)
	writeDescriptor(w, warp)
	for (const b of [Math.floor(left), Math.floor(top), Math.ceil(left + inkWidth), Math.ceil(bottom)]) w.i32(b)
	return w.toBytes()
}

/** 常用中文字体（macOS 自带）。PostScript 名 → 显示名 */
export const textFonts: Array<{ ps: string; label: string; family: 'sans' | 'serif' | 'kai' }> = [
	{ ps: 'PingFangSC-Regular', label: '苹方 常规', family: 'sans' },
	{ ps: 'PingFangSC-Medium', label: '苹方 中等', family: 'sans' },
	{ ps: 'PingFangSC-Semibold', label: '苹方 粗体', family: 'sans' },
	{ ps: 'STHeitiSC-Medium', label: '黑体-简 中等', family: 'sans' },
	{ ps: 'STSongti-SC-Regular', label: '宋体-简 常规', family: 'serif' },
	{ ps: 'STSongti-SC-Bold', label: '宋体-简 粗体', family: 'serif' },
	{ ps: 'STSongti-SC-Black', label: '宋体-简 特粗', family: 'serif' },
	{ ps: 'STKaitiSC-Regular', label: '楷体-简 常规', family: 'kai' },
	{ ps: 'STKaitiSC-Bold', label: '楷体-简 粗体', family: 'kai' },
]

/** 写 EngineData 的“裸”键值对（不带外层 << >>），用于文档级 Txt2 块 */
function writeBare(items: Array<[string, EValue]>): Uint8Array {
	const out = new Bytes()
	out.ascii('\n\n')
	for (const [k, v] of items) {
		out.ascii('/' + k)
		if (isContainer(v)) { out.ascii('\n'); out.tabs(1) } else out.ascii(' ')
		writeValue(v, 1, out)
		out.ascii('\n')
	}
	return Uint8Array.from(out.parts)
}

/**
 * 实验性文档级 Txt2 块（默认勿启用）。
 * 2026-11-24 Photoshop 2026 实机 A/B 实测：
 * - 不写 Txt2（仅写每层 TySh）时，Photoshop 2026 可正常打开、编辑中文、改色/换图、保存重开，并自动重建完整 18KB CoolType Txt2 资源表；
 * - 写入此精简版 Txt2（/0 资源字典为空）会导致 Photoshop 2026 报 I/O 错误无法打开。
 * 保留此函数仅用于格式研究与回归对照，生产导出不应传入 globalBlocks.Txt2。
 */
export function buildTxt2(texts: string[]): Uint8Array {
	const objects = texts.map((text) => {
		const full = text.replace(/\r?\n/g, '\r') + '\r'
		const style = dict([['0', int(0)], ['11', int(1)]])
		const data = dict([['0', str('')], ['6', style]])
		const run = dict([['0', dict([['0', data]])], ['1', int(full.length)]])
		return dict([['0', dict([['0', str(full)], ['6', dict([['0', arr([run])]])]])]])
	})
	return writeBare([
		['98', dict([['0', int(14)]])],
		['0', dict([])],
		['1', dict([['1', arr(objects)]])],
	])
}
