// 与桌面后端通信。浏览器仅供本地操作。
import { invoke } from '@tauri-apps/api/core'

export function isDesktop() {
	return Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
}

const browserFiles = new Map<string, Blob>()

/** 保存一张图到版匠数据目录（参考图、元素裁切），返回路径 */
export async function saveTempImage(blob: Blob, name: string): Promise<string> {
	if (!isDesktop()) {
		const key = `browser://${Date.now()}-${Math.random().toString(36).slice(2)}/${name}`
		browserFiles.set(key, blob)
		return key
	}
	const bytes = new Uint8Array(await blob.arrayBuffer())
	return await invoke<string>('studio_save_temp_image', bytes, { headers: { 'x-name': encodeURIComponent(name) } })
}

export async function readImage(path: string): Promise<Blob> {
	if (!isDesktop() || path.startsWith('browser://')) {
		const blob = browserFiles.get(path)
		if (!blob) throw new Error('图片已失效，请重新生成或上传')
		return blob
	}
	const buffer = await invoke<ArrayBuffer>('studio_read_image', { path })
	return new Blob([buffer])
}

/** 导出文件到 文稿/版匠开源版导出/<folder>/<filename>，返回最终路径 */
export async function exportFile(folder: string, filename: string, bytes: Uint8Array): Promise<string> {
	if (!isDesktop()) {
		const url = URL.createObjectURL(new Blob([bytes as BlobPart]))
		const anchor = document.createElement('a')
		anchor.href = url; anchor.download = filename
		document.body.appendChild(anchor); anchor.click(); anchor.remove()
		window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
		if (import.meta.env.DEV) {
			const w = window as unknown as { __exports?: Array<{ filename: string; bytes: Uint8Array }> }
			w.__exports?.push({ filename, bytes })
		}
		return `下载/${filename}`
	}
	return await invoke<string>('studio_export_file', bytes, { headers: { 'x-folder': encodeURIComponent(folder), 'x-filename': encodeURIComponent(filename) } })
}

export async function revealExport(path: string, open: boolean) {
	if (!isDesktop()) return
	await invoke('studio_reveal', { path, open })
}

export type PsdVerification = {
	structureVerified: boolean; status: string; message?: string; error?: string;
	previewPath?: string; reportPath?: string; sourceSha256?: string;
	visualComparisonRequired?: boolean;
}

export type PsdExpected = { sha256: string; width: number; height: number; artLayerCount: number; groupCount: number; editableTextLayerCount: number; hiddenTextLayerCount: number }

export async function verifyPsd(path: string, expected: PsdExpected): Promise<PsdVerification> {
	if (!isDesktop()) throw new Error('Photoshop 回读需要桌面版')
	return invoke<PsdVerification>('studio_verify_psd', { path, expected })
}
