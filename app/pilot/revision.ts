import {sha256, validateAssembly} from '../src/bj/assembly'
import type {AssemblyLayer as Layer} from '../src/bj/assemblyTypes'
import type {Scene} from './compose'

type TextChoice = {id:string; name:string; current:string; line:number}
export type Revision = {changes:string[]; choices:TextChoice[]}

// A request covers one exact copy change. Matching the new text never grants
// permission to move the same layer, change its style or replace a source.
export function checkRequest(result:Revision,id:string,expected:string) {
  const choice=result.choices.find(t=>t.id===id)
  const warning=(message:string)=>({message,allowed:-1,ok:false})
  if(!choice) return warning('请选择两版均已显示的文字层')
  if(!expected.trim()) return warning('请输入订单要求的完整新文字')
  if(choice.current!==expected) return warning('当前文字与订单不符，请核对数字、空格与换行')
  if(choice.line<0) return warning('与上版文字相同，请确认是否需要改字')
  const extra=result.changes.length-1
  return {message:extra?'文字相符，另有 '+extra+' 条记录待核对':'所查字段中只改了指定文字',allowed:choice.line,ok:extra===0}
}

function textChange(before='',after='') {
  const a=[...before], b=[...after]
  let i=0
  while(i<a.length && i<b.length && a[i]===b[i]) ++i
  // A long shared prefix must not hide the actual change at the end.
  const start=Math.max(0,i-12)
  const excerpt=(s:string[]) => (start?'…':'')+s.slice(start,start+28).join('')+(s.length>start+28?'…':'')
  return '文字「'+excerpt(a)+'」→「'+excerpt(b)+'」'
}

// Compare an earlier local export receipt with the open scene. Never load
// external files named by the receipt or attach its data to the new project.
export async function compareReceipt(file: File, scene: Scene): Promise<Revision> {
  if (file.size > 32 * 1024 * 1024) throw Error('预检单超过 32 MB，请检查文件')
  const receipt = JSON.parse(await file.text())?.export
  if (receipt?.schema !== 'banjiang-assembly-export.v1' || !Array.isArray(receipt.sources))
    throw Error('请选择上次由版匠导出的 preflight.json')
  const previous = validateAssembly(receipt.document)
  const current = scene.document
  const oldSources = new Map<string,string>()
  for (const entry of receipt.sources) {
    if (typeof entry?.id !== 'string' || typeof entry.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(entry.sha256) || oldSources.has(entry.id))
      throw Error('上版预检单素材摘要不完整或重复')
    oldSources.set(entry.id, entry.sha256.toLowerCase())
  }
  const hashes = new Map<string,string>()
  const old = new Map(previous.layers.map(l => [l.id, l]))
  const ids = new Set(current.layers.map(l => l.id))
  const changes: string[] = []
  const choices: TextChoice[] = []
  const canvas = ['width','height','widthMm','heightMm','ppi','background'] as const
  if (canvas.some(k => previous[k] !== current[k])) changes.push('画布 · 尺寸、分辨率或底色改变')
  const common = previous.layers.filter(l => ids.has(l.id)).map(l => l.id)
  if (current.layers.filter(l => old.has(l.id)).some((l,i) => l.id !== common[i]))
    changes.push('图层 · 原有图层的相对顺序改变')
  for (const l of previous.layers) if (!ids.has(l.id)) changes.push(l.name + ' · 已删除')
  for (const l of current.layers) {
    const a = old.get(l.id)
    if (!a) { changes.push(l.name + ' · 新增'); continue }
    const notes: string[] = []
    const changed = (...keys: (keyof Layer)[]) => keys.some(k => a[k] !== l[k])
    if (changed('name')) notes.push('原名「' + a.name + '」')
    if (changed('kind','role','sourceRule')) notes.push('类型或用途')
    if (changed('visible')) notes.push(l.visible ? '恢复显示' : '已隐藏')
    if (changed('x','y')) notes.push(`位置 (${a.x}, ${a.y}) → (${l.x}, ${l.y})`)
    if (changed('width','height')) notes.push('图层尺寸')
    if (l.kind === 'text' && a.kind === 'text' && l.visible && a.visible) {
      choices.push({id:l.id, name:l.name, current:l.text??'', line:changed('text')?changes.length:-1})
    }
    if (changed('text')) changes.push(l.name + ' · ' + textChange(a.text, l.text))
    if (changed('font','size','leading','tracking')) notes.push('字体或排版')
    if (changed('shape','radius','fill','fill2','color') || (l.hue ?? 0) !== (a.hue ?? 0))
      notes.push('形状或颜色')
    if (changed('fit','splitSize','source')) notes.push('素材放置或来源')
    if (a.assetId !== l.assetId) notes.push('素材引用')
    if (l.kind === 'image' && l.assetId && a.assetId) {
      const prior = oldSources.get(a.assetId)
      const asset = scene.assets[l.assetId]
      if (!prior || !asset) notes.push('素材内容未能核对')
      else {
        if (!hashes.has(l.assetId))
          hashes.set(l.assetId, await sha256(new Uint8Array(await asset.blob.arrayBuffer())))
        if (hashes.get(l.assetId) !== prior) notes.push('素材文件内容改变')
      }
    }
    if (notes.length) changes.push(l.name + ' · ' + notes.join('、'))
  }
  return {changes,choices}
}
