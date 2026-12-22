import {makeAssemblyAsset} from '../src/bj/assembly'
import type {AssemblyLayer} from '../src/bj/assemblyTypes'

// Only these local paths can become SVG. Never insert project-provided markup.
export const motifs = {
  frame:'矩形金线', seal:'圆印边框', left:'祥云 · 左', right:'祥云 · 右',
}
export type Motif=keyof typeof motifs
const cloud='M0 39 Q11 30 28 36 C14 25 25 11 36 13 Q39 6 48 10 C54 -4 74 1 80 14 C97 10 107 38 80 37 Q78 48 66 46 C61 57 45 62 24 52 C34 63 57 73 69 60 Q77 67 85 60 Q92 65 97 59 C110 72 140 53 127 39 Q123 32 115 33 Q112 26 103 26 M0 44 C24 31 28 57 47 47 M0 51 C16 42 25 58 39 58 M28 36 C49 48 56 20 42 22 Q36 22 38 29 M75 23 C66 11 51 23 58 32 Q64 39 71 30 M97 59 C88 50 101 35 110 42 Q118 50 105 53'
const paths:Record<Motif,string>={
  frame:'M1 1 H131 V67 H1 Z',
  seal:'M1 34 A65 33 0 1 1 131 34 A65 33 0 1 1 1 34 Z M7 34 A59 30 0 1 1 125 34 A59 30 0 1 1 7 34 Z',
  left:cloud,right:cloud,
}
export function ornament(l:AssemblyLayer){
  if(l.kind!=='image'||l.sourceRule==='original'||l.role!=='artwork'||!l.assetId)return
  const m=/^本地矢量 v1 (frame|seal|left|right) (#[0-9a-fA-F]{6})$/.exec(l.source||'')
  if(m)return {style:m[1] as Motif,color:m[2]}
}
export function vectorPath(l:AssemblyLayer){
  const item=ornament(l)
  if(!item)return ''
  const mirror=item.style==='right'?'translate(132 0) scale(-1 1)':''
  return `<svg x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}" viewBox="0 0 132 68" preserveAspectRatio="none"><path transform="${mirror}" d="${paths[item.style]}" fill="none" stroke="${item.color}" stroke-width="1.1" stroke-linejoin="round"/></svg>`
}
export async function drawOrnament(l:AssemblyLayer,style:Motif,color:string){
  if(l.kind!=='image'||l.role!=='artwork'||l.sourceRule==='original'||!Object.hasOwn(paths,style)||!/^#[0-9a-f]{6}$/i.test(color))
    throw Error('仅可在普通装饰层绘制本地路径')
  const c=document.createElement('canvas')
  const scale=Math.min(4,4096/Math.max(l.width,l.height),Math.sqrt(8000000/l.width/l.height))
  c.width=Math.max(1,Math.round(scale*l.width));c.height=Math.max(1,Math.round(scale*l.height))
  const ctx=c.getContext('2d')!
  ctx.scale(c.width/132,c.height/68)
  if(style==='right'){ctx.translate(132,0);ctx.scale(-1,1)}
  ctx.strokeStyle=color;ctx.lineWidth=1.1;ctx.lineJoin='round'
  ctx.stroke(new Path2D(paths[style]))
  const blob=await new Promise<Blob>((ok,no)=>c.toBlob(b=>b?ok(b):no(Error('生成装饰失败')),'image/png'))
  return makeAssemblyAsset(blob,motifs[style]+'.png','本地矢量 v1 '+style+' '+color)
}
