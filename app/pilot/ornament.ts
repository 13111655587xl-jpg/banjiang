import {makeAssemblyAsset} from '../src/bj/assembly'
import type {AssemblyLayer} from '../src/bj/assemblyTypes'

import {motifs,paintOrnament,type Motif} from '../src/bj/ornament'
export {motifs,ornament,vectorPath,type Motif} from '../src/bj/ornament'

export async function drawOrnament(l:AssemblyLayer,style:Motif,color:string){
  if(l.kind!=='image'||l.role!=='artwork'||l.sourceRule==='original'||!Object.hasOwn(motifs,style)||!/^#[0-9a-f]{6}$/i.test(color))
    throw Error('仅可在普通装饰层绘制本地路径')
  const c=document.createElement('canvas')
  const scale=Math.min(4,4096/Math.max(l.width,l.height),Math.sqrt(8000000/l.width/l.height))
  c.width=Math.max(1,Math.round(scale*l.width));c.height=Math.max(1,Math.round(scale*l.height))
  const ctx=c.getContext('2d')!
  paintOrnament(ctx,style,color)
  const blob=await new Promise<Blob>((ok,no)=>c.toBlob(b=>b?ok(b):no(Error('生成装饰失败')),'image/png'))
  return makeAssemblyAsset(blob,motifs[style]+'.png','本地矢量 v1 '+style+' '+color)
}
