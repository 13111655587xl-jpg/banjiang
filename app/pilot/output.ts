import {invoke} from '@tauri-apps/api/core'
import {fillsLayerBox,fitToReference,buildAssemblyExport,packAssemblyProject,renderAssembly,sha256,PROOF_SOURCE_PREFIX,validateAssembly} from '../src/bj/assembly'
import {assemblyFonts, type AssemblyDirection, type AssemblyDocument as Doc, type AssemblyLayer} from '../src/bj/assemblyTypes'
import {exportFile,isDesktop} from '../src/bj/backend'
import type {TextPreview} from '../src/bj/textPreview'
import {fitRectStrips} from '../src/bj/rectStrips'
import {quantityWarnings,readQuantities,type SpecText} from '../src/bj/quantities'
import {inspectOriginals,type OriginalVisibility} from '../src/bj/originalVisibility'
import {contentBox,fitSize,imgToBlob} from '../src/bj/imaging'
import type {Scene} from './compose'
import {ornament,vectorPath} from './ornament'

export type Print = {bleed:number,profile?:File,white?:File,spot?:File,die?:File,ink:string,method:string,material:string}
export const blankPrint:Print={bleed:0,ink:'',method:'',material:''}
export type Project=Scene & {direction:AssemblyDirection}
function measure(l:AssemblyLayer,size:number){
  const f=assemblyFonts.find(f=>f.ps===l.font)!
  const fallback=f.family.includes('Serif')||f.family.includes('Song')?'"Songti SC", serif':'"PingFang SC", sans-serif'
  const ctx=document.createElement('canvas').getContext('2d')!
  ctx.font=f.weight+' '+size+'px "'+f.family+'", '+fallback
  ctx.textBaseline='alphabetic'
  const extra=(l.tracking||0)*size/1000
  let width=0,left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity
  // Match textRaster: shape full lines unless tracking requires per-character placement.
  for(const [i,line] of (l.text||'').split('\n').entries()){
    const y=l.y+i*(l.leading??size*1.2)
    let x=l.x
    for(const run of extra?[...line]:[line]){
      const m=ctx.measureText(run)
      left=Math.min(left,x-m.actualBoundingBoxLeft)
      right=Math.max(right,x+m.actualBoundingBoxRight)
      top=Math.min(top,y-m.actualBoundingBoxAscent)
      bottom=Math.max(bottom,y+m.actualBoundingBoxDescent)
      width=Math.max(width,x-l.x+m.width)
      x+=m.width+extra
    }
  }
  return {width,left,right,top,bottom}
}
export function fitType(d:Doc){
  const changed:string[]=[]
  const layers=d.layers.map(l=>{
    if(l.kind!=='text'||!l.visible||!l.text?.trim())return l
    const limit=Math.min(d.width-l.x,l.width)
    if(limit<=0||measure(l,l.size!).width<=limit)return l
    let lo=40,hi=Math.floor(l.size!*10)
    while(lo<hi){
      const mid=Math.ceil((lo+hi)/2)
      if(measure(l,mid/10).width<=limit)lo=mid
      else hi=mid-1
    }
    if(lo/10>=l.size!||measure(l,lo/10).width>limit)return l
    changed.push(l.name)
    return {...l,size:lo/10}
  })
  return {document:validateAssembly({...d,layers}),changed}
}
// Match print_pilot.py's integer trim grid while reporting the actual PPI.
const trimPx=(mm:number)=>Math.round(mm*300/25.4)

// Re-layout native text and simple paths at target size. Never claim to recover lost raster detail.
export function layout300(scene:Project):Project{
  const d=scene.document
  if(!d.widthMm||!d.heightMm||Math.abs(d.width*d.heightMm/(d.height*d.widthMm)-1)>.01)throw Error('先填写与画布比例一致的净尺寸')
  const width=trimPx(d.widthMm),height=trimPx(d.heightMm)
  const document={...fitToReference(d,{width,height}),ppi:300}
  // Restrict strip constraints to explicit print reflow. Model layout import
  // must still accept a plan that contains overlapping or off-page artwork.
  fitRectStrips(d,document.layers,'x',width/d.width)
  fitRectStrips(d,document.layers,'y',height/d.height)
  if(document.layers.filter(l=>l.kind==='image').reduce((n,l)=>n+l.width*l.height,0)>65000000)throw Error('重排超出单次内存预算，请缩小版面或减少满幅图层')
  return {...scene,document}
}
function withVisibility(check:ReturnType<typeof basicAudit>,originals:OriginalVisibility[]){
  const warnings=[...check.warnings]
  for(const item of originals){
    if(item.status==='empty-in-trim')warnings.push(item.name+' · 正式原件在净画布内没有可见像素')
    if(item.status==='fully-covered')warnings.push(item.name+' · 正式原件被上层完全遮挡，请检查图层顺序和显隐')
  }
  return {...check,originals,warnings}
}

export function audit(scene:Scene,p:Print,originals?:OriginalVisibility[]){
  const check=basicAudit(scene,p)
  if(!originals&&scene.document.layers.some(l=>l.visible&&l.sourceRule==='original'&&l.assetId)){
    originals=inspectOriginals(scene.document,render(scene).layers)
  }
  return withVisibility(check,originals??[])
}

function basicAudit(scene:Scene,p:Print) {
  const d=scene.document
  const warnings:string[]=[],blocks:string[]=[]
  const x=d.widthMm,y=d.heightMm
  const ppi=x&&y?Math.min(d.width/x,d.height/y)*25.4:null
  if(!x||!y) warnings.push('未指定成品净尺寸')
  else if(d.width<trimPx(x)||d.height<trimPx(y)) warnings.push('工作画布低于 300 PPI，补像素不能增加原稿细节')
  if(x&&y&&Math.abs(d.width*y/(d.height*x)-1)>.01)warnings.push('成品与画布比例偏差超过 1%，请调整尺寸')
  const assets=[]
  const labels:SpecText[]=[]
  for(const l of d.layers){
    if(l.sourceRule==='original'&&(!l.visible||!l.assetId||scene.assets[l.assetId]?.source.startsWith(PROOF_SOURCE_PREFIX))) warnings.push(l.name+' · 尚未核准正式原件')
    if(!l.visible) continue
    if(l.kind==='text'){
      const f=assemblyFonts.find(f=>f.ps===l.font)!
      if(!f.commercial) warnings.push(l.name+' · 检查字体授权和跨机替代')
      const ink=measure(l,l.size!)
      if(ink.right>0&&ink.left<d.width&&ink.bottom>0&&ink.top<d.height)
        labels.push({id:l.id,text:l.text||'',bounds:[ink.left,ink.top,ink.right,ink.bottom]})
      if(!l.text?.trim()||l.x<0||l.x+ink.width>d.width||ink.width>l.width||
         ink.left<0||ink.right>d.width||ink.top<0||ink.bottom>d.height) warnings.push(l.name+' · 检查空字、文字溢出或裁切')
    }
    if(l.kind!=='image')continue
    const a=l.assetId&&scene.assets[l.assetId]
    if(!a){blocks.push(l.name+' · 素材未就绪');continue}
    if(l.sourceRule==='original'){
      if(l.hue)warnings.push(l.name+' · 正式原件已调整色相，请核对品牌色')
    }
    const m=a.source.match(/native=(\d+)x(\d+)/)
    const w=Math.min(a.image.width,m?Number(m[1]):Infinity),h=Math.min(a.image.height,m?Number(m[2]):Infinity)
    // Use the same crop and integer placement as the renderer. Transparent
    // margins on an adopted split sheet belong to its coordinate system.
    const full=fillsLayerBox(l,a.image)
    const crop=full||l.role==='background'?{w:a.image.width,h:a.image.height}:contentBox(a.image)
    const placed=full?{width:Math.round(l.width),height:Math.round(l.height)}:
      fitSize({width:crop.w,height:crop.h},{w:l.width,h:l.height})
    const nativeW=w*crop.w/a.image.width,nativeH=h*crop.h/a.image.height
    const effective=x&&y&&!ornament(l)?Math.min(nativeW/(placed.width*x/d.width),nativeH/(placed.height*y/d.height))*25.4:null
    assets.push({id:l.id,sourcePx:[w,h],minPpi:effective})
    if(effective!==null&&effective<299.9)warnings.push(l.name+' · 有效分辨率约 '+Math.round(effective)+' PPI')
  }
  const quantities=readQuantities(labels)
  warnings.push(...quantityWarnings(quantities))
  if(ppi&&Math.abs(ppi-d.ppi)>1) warnings.push('PSD 标注值与成品比例不一致，建议按净尺寸重排')
  if(!p.die) warnings.push('未提供刀线叠图，结构未验')
  if(!p.profile)warnings.push('仅导出 RGB，未选印厂 CMYK ICC')
  if(!p.bleed)warnings.push('未设置出血')
  else warnings.push('出血采用边缘延展模拟，需印前复核')
  if((p.spot||p.white)&&!p.profile)blocks.push('分版校样需同时提供印厂 ICC')
  if(p.spot&&!p.ink.trim())blocks.push('请填写专色油墨编号')
  if(p.profile&&(!x||!y||Math.abs(d.width*y/(d.height*x)-1)>.01))blocks.push('打样需尺寸明确且比例误差不超过 1%')
  if(!Number.isFinite(p.bleed)||p.bleed<0||p.bleed>20)blocks.push('出血范围 0–20 mm')
  if(!d.layers.some(l=>l.visible))blocks.push('至少需要一个可见图层')
  return {status:'NOT_PRODUCTION_APPROVED',productionApproved:false,ppi,assets,quantities,blocks,warnings,
    print:{method:p.method,material:p.material,spotInk:p.ink,bleedMm:p.bleed},
    manualChecks:['商标与条码原件','文字校对、字体与字距','实际刀模、封口、出血','专色与白墨套印、陷印','实物校色与签样']}
}

function svg(d:Doc){
  const pieces=d.layers.filter(l=>l.visible&&(l.kind==='shape'||ornament(l))).map((l,i)=>{
    if(l.kind==='image')return vectorPath(l)
    const g='g'+i,defs=l.fill2?`<defs><linearGradient id="${g}" x2="0" y2="1"><stop stop-color="${l.fill}"/><stop offset="1" stop-color="${l.fill2}"/></linearGradient></defs>`:''
    const fill=l.fill2?'url(#'+g+')':l.fill
    return defs+(l.shape==='ellipse'?`<ellipse cx="${l.x+l.width/2}" cy="${l.y+l.height/2}" rx="${l.width/2}" ry="${l.height/2}" fill="${fill}"/>`:
    `<rect x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}" rx="${l.shape==='rounded'?l.radius??16:0}" fill="${fill}"/>`)
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${d.width}" height="${d.height}" viewBox="0 0 ${d.width} ${d.height}"><title>版匠 · 可见几何色块，非刀线</title>${pieces.join('')}</svg>`
}
const txt=(x:string)=>new TextEncoder().encode(x)
const obj=(x:unknown)=>txt(JSON.stringify(x,null,2))
export function pack(scene:Project){
  return packAssemblyProject(scene.document,scene.assets,null,!scene.direction.image&&scene.direction.layoutReady?undefined:scene.direction)
}
export async function makeOutput(scene:Project,p:Print,textPreview?:TextPreview){
  const d=scene.document, check=basicAudit(scene,p)
  if(check.blocks.length)throw Error(check.blocks.join(' / '))
  if(!scene.direction.layoutReady)throw Error('请确认方向并准备图层')
  const bundle:Record<string,Uint8Array>={}
  const sources:Record<string,string>={}
  for(const [file,name] of [[p.die,'dieline.png'],[p.white,'white.png'],[p.spot,'spot.png'],[p.profile,'profile.icc']] as const){
    if(!file)continue
    if(!file.size||file.size>(name==='profile.icc'?8:32)*1024*1024)throw Error('印前附件过大或为空')
    const bytes=new Uint8Array(await file.arrayBuffer())
    if(name!=='profile.icc'){
      if(bytes.slice(0,8).join()!=='137,80,78,71,13,10,26,10')throw Error('刀线与蒙版必须为 PNG')
      const bitmap=await createImageBitmap(file)
      const valid=bitmap.width===d.width&&bitmap.height===d.height
      bitmap.close()
      if(!valid)throw Error('刀线与蒙版须匹配净画布像素尺寸')
    }
    bundle[name]=bytes;sources[name]=await sha256(bytes)
  }
  if(p.profile)bundle['request.json']=obj({widthMm:d.widthMm,heightMm:d.heightMm,ppi:300,bleedMm:p.bleed})
  const result=await buildAssemblyExport(d,scene.assets,{textPreview})
  bundle['design.psd']=result.bytes
  bundle['input.png']=new Uint8Array(await (await imgToBlob(result.preview)).arrayBuffer())
  bundle['project.banjiang.json']=txt(await pack(scene))
  bundle['preflight.json']=obj({...withVisibility(check,result.originals),attachments:sources,export:result.receipt})
  bundle['geometry.svg']=txt(svg(d))
  return {bundle,expected:result.expected}
}
export async function deliver(scene:Project,p:Print,textPreview?:TextPreview){
  if(!isDesktop()&&p.profile)throw Error('CMYK 打样需要独立桌面版')
  const {bundle,expected}=await makeOutput(scene,p,textPreview)
  const entries=Object.entries(bundle)
  const index=obj(entries.map(([k,v])=>[k,v.byteLength]))
  const size=entries.reduce((n,[,v])=>n+v.length,4+index.length)
  if(size>320*1024*1024)throw Error('本次导出超过 320 MB，请减少大图')
  if(!isDesktop()){
    for(const [k,v] of entries)await exportFile('preview',k,v)
    return {path:'下载/design.psd',expected}
  }
  const data=new Uint8Array(size)
  new DataView(data.buffer).setUint32(0,index.length,true)
  data.set(index,4)
  let start=4+index.length
  for(const [,v] of entries){data.set(v,start);start+=v.length}
  const path=await invoke<string>('studio_pilot_output',data)
  return {path,expected}
}
export function render(scene:Scene){return renderAssembly(scene.document,scene.assets)}
