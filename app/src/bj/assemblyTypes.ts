export const splitSizes = ['1K', '2K', '4K'] as const
export type SplitSize = typeof splitSizes[number]
export type AssemblyLayer = {
  id: string; name: string; kind: 'image' | 'text' | 'shape'; visible: boolean;
  x: number; y: number; width: number; height: number;
  role: 'background' | 'product' | 'artwork' | 'text' | 'shape';
  relation?: string; assetId?: string; prompt?: string; source?: string; hue?: number;
  /** 图片层的来源要求：original = 必须导入客户原素材（logo、认证标志、条码等），不可生成替代；generate = 可以生成。 */
  sourceRule?: AssemblySourceRule;
  /** box = 素材按这个目标框生成或截取，原样铺满目标框以保留位置关系；缺省 = 裁掉透明边后等比居中（旧工程与导入素材）。 */
  fit?: 'box';
  /** 整幅拆层的请求档位。原始 PNG 自带透明留白，画质由实际像素判断。 */
  splitSize?: SplitSize;
  text?: string; font?: string; size?: number; color?: string; leading?: number;
  /** 字距，Photoshop 单位 1/1000 em（100 = 每个字之后多空 0.1 个字宽）。 */
  tracking?: number;
  fill?: string; fill2?: string; shape?: 'rect' | 'ellipse' | 'rounded'; radius?: number;
}
export type AssemblySourceRule = 'original' | 'generate'
export type ReferenceSize = { width: number; height: number }
export type AssemblyDocument = {
  schema: 'banjiang-assembly.v1'; name: string; width: number; height: number; ppi: number; background: string;
  /** 可选：包装成品物理尺寸（毫米），用于第 1 步设定版面比例与导出前 300 DPI 核对。 */
  widthMm?: number;
  heightMm?: number;
  artDirection?: string;
  /** Bottom to top. Reference is never a layer. */
  layers: AssemblyLayer[];
}
export type AssemblyAsset = { id: string; blob: Blob; name: string; source: string; image: import('./imaging').Img }
export type AssemblyAssets = Record<string, AssemblyAsset>

export type PackagingPreset = {
  id: string;
  label: string;
  short: string;
  widthMm: number;
  heightMm: number;
}

/** 制版公司高频包装成品尺寸预设（正面净尺寸，单位毫米）。 */
export const packagingPresets: PackagingPreset[] = [
  { id: 'tissue-landscape', label: '抽纸袋 / 横版软包', short: '抽纸横版 200×100', widthMm: 200, heightMm: 100 },
  { id: 'pouch-portrait', label: '立袋 / 食品竖版', short: '立袋竖版 130×200', widthMm: 130, heightMm: 200 },
  { id: 'label-portrait', label: '瓶贴 / 袋装竖版', short: '瓶贴竖版 150×210', widthMm: 150, heightMm: 210 },
  { id: 'box-square', label: '方盒 / 礼盒罐贴', short: '方盒 150×150', widthMm: 150, heightMm: 150 },
  { id: 'roll-wide', label: '卷纸提袋 / 宽横版', short: '提袋 240×150', widthMm: 240, heightMm: 150 },
]

/** 根据物理毫米尺寸换算工作画布像素（长边锁定约 1800 px）及 300 DPI 印前目标像素。 */
export function canvasForMm(widthMm: number, heightMm: number) {
  const wMm = Math.min(2000, Math.max(10, Math.round(widthMm)))
  const hMm = Math.min(2000, Math.max(10, Math.round(heightMm)))
  const target300W = Math.round(wMm / 25.4 * 300)
  const target300H = Math.round(hMm / 25.4 * 300)
  const maxEdge = wMm === hMm ? 1400 : 1800
  const scale = maxEdge / Math.max(wMm, hMm)
  let width = Math.max(64, Math.min(6000, Math.round(wMm * scale)))
  let height = Math.max(64, Math.min(6000, Math.round(hMm * scale)))
  if (width * height > 12_000_000) {
    const shrink = Math.sqrt(12_000_000 / (width * height))
    width = Math.max(64, Math.floor(width * shrink))
    height = Math.max(64, Math.floor(height * shrink))
  }
  return { widthMm: wMm, heightMm: hMm, width, height, target300W, target300H }
}

export type AssemblyFont = {
  ps: string;
  label: string;
  family: string;
  weight: number;
  /** true = 开源免费可商用且 Mac/Windows 通用；false = 旧版 macOS 系统字体（向下兼容旧工程） */
  commercial: boolean;
}

export const assemblyFonts: AssemblyFont[] = [
  // 商用免费字体（OFL / 开源，Mac 与 Windows 制版机位通用）
  { ps: 'SourceHanSansSC-Regular', label: '思源黑体 常规', family: 'Source Han Sans SC', weight: 400, commercial: true },
  { ps: 'SourceHanSansSC-Medium', label: '思源黑体 中等', family: 'Source Han Sans SC', weight: 500, commercial: true },
  { ps: 'SourceHanSansSC-Bold', label: '思源黑体 粗体', family: 'Source Han Sans SC', weight: 700, commercial: true },
  { ps: 'SourceHanSansSC-Heavy', label: '思源黑体 特粗', family: 'Source Han Sans SC', weight: 900, commercial: true },
  { ps: 'SourceHanSerifSC-Regular', label: '思源宋体 常规', family: 'Source Han Serif SC', weight: 400, commercial: true },
  { ps: 'SourceHanSerifSC-SemiBold', label: '思源宋体 半粗', family: 'Source Han Serif SC', weight: 600, commercial: true },
  { ps: 'SourceHanSerifSC-Bold', label: '思源宋体 粗体', family: 'Source Han Serif SC', weight: 700, commercial: true },
  { ps: 'SourceHanSerifSC-Heavy', label: '思源宋体 特粗', family: 'Source Han Serif SC', weight: 900, commercial: true },
  { ps: 'SmileySans-Oblique', label: '得意黑（艺术标题）', family: 'Smiley Sans', weight: 400, commercial: true },
  // 旧版兼容字体（仅 macOS 自带，商用印刷及 Windows 交付需替换）
  { ps: 'PingFangSC-Regular', label: '苹方 常规（仅macOS）', family: 'PingFang SC', weight: 400, commercial: false },
  { ps: 'PingFangSC-Light', label: '苹方 细体（仅macOS）', family: 'PingFang SC', weight: 300, commercial: false },
  { ps: 'PingFangSC-Medium', label: '苹方 中等（仅macOS）', family: 'PingFang SC', weight: 500, commercial: false },
  { ps: 'PingFangSC-Semibold', label: '苹方 半粗（仅macOS）', family: 'PingFang SC', weight: 600, commercial: false },
  { ps: 'Didot', label: 'Didot（英文衬线）', family: 'Didot', weight: 400, commercial: false },
  { ps: 'STSongti-SC-Regular', label: '华文宋体 常规（仅macOS）', family: 'Songti SC', weight: 400, commercial: false },
  { ps: 'STSongti-SC-Bold', label: '华文宋体 粗体（仅macOS）', family: 'Songti SC', weight: 700, commercial: false },
  { ps: 'STSongti-SC-Black', label: '华文宋体 特粗（仅macOS）', family: 'Songti SC', weight: 900, commercial: false },
]

/** The direction remains a separate proof. Only the approved layout's layers enter PSD output. */
export type AssemblyDirection = {
  phase: 'brief' | 'draft' | 'approved'
  brief: string
  image: Blob | null
  layoutReady: boolean
}
