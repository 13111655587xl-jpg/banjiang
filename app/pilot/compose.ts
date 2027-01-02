import {checkAssetSize, GENERATED_SOURCE_PREFIX, makeAssemblyAsset, renderAssembly, splitRaster, validateAssembly, validateAssemblyAsset} from '../src/bj/assembly'
import {resizeImg, type Img} from '../src/bj/imaging'
import {splitSizes, type SplitSize, type AssemblyAssets, type AssemblyDocument as Doc, type AssemblyLayer as Layer} from '../src/bj/assemblyTypes'
import {drawOrnament,ornament,type Motif} from './ornament'

export type Scene = {document:Doc, assets:AssemblyAssets}
export type SplitRow = {id:string,role:'background'|'foreground',imagePath:string,width:number,height:number}
export type Split = {layers:SplitRow[],width:number,height:number,aspectDiffPct:number,elapsedSeconds:number,requestedImageSize?:SplitSize}
export type Candidate = Scene & {ids:string[], note:string, hiddenCopies?:string[]}
export const uid = () => crypto.randomUUID()
export const eligible = (l:Layer) => l.kind==='image' && l.visible && l.sourceRule!=='original' && !ornament(l)
export async function decorate(scene:Scene,l:Layer,style:Motif,color:string):Promise<Scene>{
  const next=attach(scene,l.id,await drawOrnament(l,style,color))
  next.document.layers=next.document.layers.map(r=>r.id===l.id?{...r,fit:'box' as const,hue:undefined}:r)
  return next
}
const splitPixelBudget=55_000_000
// Earlier projects stored the original artwork region only in the source
// receipt. A moved transparent sheet is not the region to request next time.
function originalRegion(l:Layer){
  if(l.assetId&&l.fit==='box'){
    const match=l.source?.match(/^独立生成 · Nano Banana 3 · native=\d+x\d+ · 原框=([-\d.,]+)$/)
    if(match){
      const parts=match[1].split(',').map(Number)
      if(parts.length===4&&parts.every(Number.isFinite)&&parts[2]>0&&parts[3]>0)return parts
    }
  }
}
const region=(l:Layer)=>originalRegion(l)??[l.x,l.y,l.width,l.height]
const wasSplit=(l:Layer)=>!!l.splitSize||!!originalRegion(l)

export function group(doc:Doc, size:SplitSize='1K') {
  const rows=doc.layers.filter(eligible)
  if(!splitSizes.includes(size))throw Error('拆层尺寸无效')
  if (rows.length<2||rows.length>8||rows[0].role!=='background'||rows.slice(1).some(l=>l.role==='background'))
    throw Error('请按从底到顶准备 1 张不透明背景、1–7 个可见前景。其余层可单独生成。')
  if (doc.width*doc.height*rows.length>splitPixelBudget)
    throw Error('候选超过内存安全范围，请缩小工作画布或分批处理')
  const edge={'1K':1024,'2K':2048,'4K':4096}[size]
  const estimate=edge*edge*Math.min(doc.width,doc.height)/Math.max(doc.width,doc.height)
  if (estimate*rows.length>splitPixelBudget)
    throw Error('预计拆层原图超过内存安全范围，请降低档位或减少可见前景')
  return rows.map((l,i)=>({
    id:'part-'+i,role:i===0?'background' as const:'foreground' as const,
    description:[l.name, '原画布 '+doc.width+'×'+doc.height+'，区域 '+region(l).join(','),
      (l.relation||'').slice(0,155), (l.prompt||'').slice(0,190),
      '保持原位和遮挡，禁止重复绘制前后层。'].join(' ').slice(0,390)
  }))
}

export function attach(scene:Scene,id:string,asset:AssemblyAssets[string],splitSize?:SplitSize):Scene {
  const d=scene.document, old=d.layers.find(l=>l.id===id)
  if(!old||old.kind!=='image') throw Error('目标图层已失效')
  const reason=validateAssemblyAsset(old,asset)
  if(reason) throw Error(reason)
  if(asset.source.startsWith(GENERATED_SOURCE_PREFIX)){
    if(old.sourceRule==='original') throw Error('品牌和认证层仅可导入原件')
    if(old.role!=='background'){
      let clear=0
      for(let k=3;k<asset.image.data.length;k+=4) if(asset.image.data[k]<=8) clear++
      if(clear < asset.image.width*asset.image.height*.02) throw Error('候选前景没有足够的透明区域')
    }
  }
  // Replacing an adopted split keeps its approved transform. An ordinary
  // replacement leaves split mode and uses the normal imported-image fit.
  const placement=splitSize ? {fit:'box' as const,...(wasSplit(old)?{}:{x:0,y:0,width:d.width,height:d.height})} : {fit:undefined}
  // A newly supplied original should start in its own colours, even in an older project.
  const layers=d.layers.map(l=>l.id===id?{...l,...placement,splitSize,source:asset.source,assetId:asset.id,
    hue:l.sourceRule==='original'?undefined:l.hue}:l)
  const assets={...scene.assets,[asset.id]:asset}
  if(old.assetId&&!layers.some(l=>l.assetId===old.assetId)) delete assets[old.assetId]
  return {document:validateAssembly({...d,layers}),assets}
}

// Store the returned PNG bytes. Only the renderer maps them to the working grid.
export async function assemble(scene:Scene,result:Split,read:(path:string)=>Promise<Blob>):Promise<Candidate>{
  const size=result.requestedImageSize??'1K'
  const d=scene.document, specs=group(d,size), targets=d.layers.filter(eligible)
  checkAssetSize(result)
  if(result.width<64||result.height<64||result.width*result.height*specs.length>splitPixelBudget)
    throw Error('实际拆层尺寸过小或整组超过内存安全范围，已保留原稿')
  const ratio=100*Math.abs(result.width*d.height-result.height*d.width)/(result.height*d.width)
  if(!Number.isFinite(result.aspectDiffPct)||Math.abs(result.aspectDiffPct-ratio)>0.00001||ratio>3||
     (result.width-result.height)*(d.width-d.height)<0||specs.length!==result.layers.length)
    throw Error('整组画幅或数量异常，已保留原稿')
  let next=scene
  for(const [i,row] of result.layers.entries()){
    if(row.id!==specs[i].id||row.role!==specs[i].role||row.width!==result.width||row.height!==result.height)
      throw Error('拆层顺序、用途或尺寸不一致')
    const source='独立生成 · Nano Banana 3 · native='+row.width+'x'+row.height+' · 原框='+region(targets[i]).join(',')
    const asset=await makeAssemblyAsset(await read(row.imagePath),row.id+'.png',source)
    if(asset.image.width!==row.width||asset.image.height!==row.height) throw Error('像素尺寸与回执不一致')
    next=attach(next,targets[i].id,asset,size)
  }
  const note='请求 '+size+' · 实际每层 '+result.width+' × '+result.height+' px · 画幅差 '+ratio.toFixed(3)+'% · '+result.elapsedSeconds+' 秒'
    +(ratio>=1?' · 已整组统一缩放，请检查边缘':'')+(targets.some(wasSplit)?' · 已沿用上次位置，请重新核对':'')
  return {...next,ids:targets.map(l=>l.id),note}
}

export function difference(scene:Scene,proof:Img,rendered?:Img){
  const {document:d,assets}=scene
  const out=rendered??renderAssembly(d,assets).preview
  const ref=resizeImg(proof,out.width,out.height)
  let sum=0, n=0
  const mask=new Uint8Array(d.width*d.height)
  for(const l of d.layers.filter(l=>l.visible&&(l.kind==='text'||l.sourceRule==='original'))){
    const y0=Math.floor(l.y-(l.size||0))
    for(let y=Math.max(0,y0);y<Math.min(d.height,l.y+l.height);y++){
      const a=Math.max(0,Math.floor(l.x)),b=Math.min(d.width,Math.ceil(l.x+l.width))
      if(b>a) mask.fill(1,y*d.width+a,y*d.width+b)
    }
  }
  for(let i=0;i<mask.length;i++){
    if(mask[i]) continue
    for(let k=4*i;k<4*i+3;k++) sum+=Math.abs(out.data[k]-ref.data[k])
    n+=3
  }
  return n ? sum/n : null
}

// Two identical translucent edges still blend twice. Only a complete copy with
// binary alpha can be hidden without changing the composite.
function opaqueCopyPixels(a:Img,b:Img){
  if(a.width!==b.width||a.height!==b.height)return 0
  let count=0
  for(let i=0;i<a.data.length;i+=4){
    const alpha=a.data[i+3]
    if(alpha!==b.data[i+3])return 0
    if(!alpha)continue
    if(alpha!==255||a.data[i]!==b.data[i]||a.data[i+1]!==b.data[i+1]||a.data[i+2]!==b.data[i+2])return 0
    count++
  }
  return count
}

export function dedupe(scene:Candidate):{scene:Candidate,count:number}{
  const d=scene.document
  // Never infer equality from a thumbnail. Even identical binary originals
  // can acquire translucent edges on the working grid, so compare both grids.
  const rows=d.layers.filter(l=>{
    const img=scene.assets[l.assetId!]?.image
    return scene.ids.includes(l.id)&&eligible(l)&&l.role!=='background'&&l.fit==='box'&&
      !l.x&&!l.y&&l.width===d.width&&l.height===d.height&&img&&
      (l.splitSize||img.width===d.width&&img.height===d.height)
  })
  const hiddenCopies=[...scene.hiddenCopies??[]]
  let count=0
  for(const [i,back] of rows.entries()){
    for(const front of rows.slice(i+1)){
      if((back.hue??0)!==(front.hue??0))continue
      const a=scene.assets[back.assetId!].image,b=scene.assets[front.assetId!].image
      const pixels=opaqueCopyPixels(a,b)
      if(!pixels)continue
      if((a.width!==d.width||a.height!==d.height)&&!opaqueCopyPixels(splitRaster(a,d.width,d.height),splitRaster(b,d.width,d.height)))continue
      hiddenCopies.push(back.id)
      count+=pixels
      break
    }
  }
  if(!count)return {scene,count}
  const layers=d.layers.map(l=>hiddenCopies.includes(l.id)?{...l,visible:false}:l)
  return {scene:{...scene,hiddenCopies,document:{...d,layers}},count}
}

// Search translations and uniform scale on a bounded grid of samples. Score a
// foreground against the approved proof, then require improvement in the full stack.
export function registerLayer(scene:Candidate,id:string,proof:Img):Candidate{
  const d=scene.document,l=d.layers.find(l=>l.id===id)
  if(!l||!l.assetId||l.role==='background'||!scene.ids.includes(id)||!l.visible)throw Error('请选中候选前景')
  const src=scene.assets[l.assetId].image
  const scale=Math.min(1,300/Math.max(d.width,d.height))
  const w=Math.round(d.width*scale),h=Math.round(d.height*scale)
  const ref=resizeImg(proof,w,h), img=resizeImg(src,w,h)
  const pts:number[]=[]
  for(let i=0;i<w*h;i++)if(img.data[4*i+3]>180)pts.push(i)
  if(pts.length<20)throw Error('可见像素太少，无法定位')
  const step=Math.max(1,Math.ceil(pts.length/900))
  function score(s:number,x:number,y:number){
    let total=0
    for(let j=0;j<pts.length;j+=step){
      const p=pts[j],xx=Math.round(x+s*(p%w)),yy=Math.round(y+s*Math.floor(p/w))
      if(xx<0||yy<0||xx>=w||yy>=h){total+=350;continue}
      const a=p*4,b=(yy*w+xx)*4
      total+=Math.min(330,Math.abs(img.data[a]-ref.data[b])+Math.abs(img.data[a+1]-ref.data[b+1])+Math.abs(img.data[a+2]-ref.data[b+2]))
    }
    return total
  }
  const base=score(1,0,0)
  let best={s:1,x:0,y:0,e:base}
  function test(s:number,x:number,y:number){
    const e=score(s,x,y)
    if(e<best.e)best={s,x,y,e}
  }
  for(let ss=6;ss<=13;ss++)for(let dx=-25;dx<=25;dx+=2)for(let dy=-18;dy<=18;dy+=2)
    test(ss/10,(1-ss/10)*w/2+dx*w/100,(1-ss/10)*h/2+dy*h/100)
  const coarse=best
  for(let k=-6;k<=6;k++)for(let dx=-6;dx<=6;dx++)for(let dy=-5;dy<=5;dy++)
    test(coarse.s+k/100,coarse.x+dx-k*w/200,coarse.y+dy-k*h/200)
  const patch={x:Math.round(best.x*d.width/w),y:Math.round(best.y*d.height/h),width:Math.round(best.s*d.width),height:Math.round(best.s*d.height)}
  const document=validateAssembly({...d,layers:d.layers.map(r=>r.id===id?{...r,...patch}:r)})
  const a=difference(scene,proof),b=difference({...scene,document},proof)
  if(a===null||b===null||best.e>=base*.95||b>=a)throw Error('没有找到整稿误差更小的位置，已保留原位置')
  return {...scene,document,note:scene.note+' · 对齐前后 '+a.toFixed(2)+' → '+b.toFixed(2)}
}
