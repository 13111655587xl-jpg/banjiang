import {blankAssembly, makeAssemblyAsset, renderAssembly} from '../src/bj/assembly'
import {composite, createImg, imgToBlob, type Img, type Raster} from '../src/bj/imaging'
import type {Scene} from './compose'

export type View = 'original' | 'hidden' | 'right'
export type Inspection = ReturnType<typeof prepareInspection>

export function prepareInspection(scene:Scene, id:string) {
  const d=scene.document
  if(d.layers.some(l=>l.visible&&l.kind==='image'&&(!l.assetId||!scene.assets[l.assetId])))
    throw Error('有可见图层缺少素材，请补齐后再检查')
  const {preview,layers}=renderAssembly(d,scene.assets)
  const index=layers.findIndex(r=>r.layer.id===id&&r.layer.visible)
  if(index<1)throw Error('请选择本稿与对照稿中均显示的同一前景层')
  const target=layers[index]
  const upper=layers.slice(index+1).filter(r=>r.layer.visible)
  const below=layers.slice(0,index).filter(r=>r.layer.visible)
  return {preview,target,upper,below}
}

function sameRaster(a:Raster,b:Raster) {
  return a.left===b.left&&a.top===b.top&&a.width===b.width&&a.height===b.height&&
    a.rgba.length===b.rgba.length&&a.rgba.every((n,i)=>n===b.rgba[i])
}

export function verifyReference(current:Inspection, reference:Inspection) {
  if(current.preview.width!==reference.preview.width||current.preview.height!==reference.preview.height)
    throw Error('两版画布尺寸不同，无法逐像素比较')
  const a=[current.target,...current.upper], b=[reference.target,...reference.upper]
  if(a.length!==b.length||a.some(({layer,raster},i)=>layer.id!==b[i].layer.id||
      layer.kind!==b[i].layer.kind||!sameRaster(raster,b[i].raster)))
    throw Error('所选前景或上方图层不同，无法把差异归到后景。请用同版同位置的分层工程')
}

function shifted(r:Raster):Raster {return {...r,left:r.left+20}}

function view(s:Inspection,mode:View) {
  if(mode==='original')return s.preview
  const layers=s.below.map(a=>a.raster)
  if(mode==='right')layers.push(shifted(s.target.raster))
  for(const a of s.upper)layers.push(a.raster)
  return composite(createImg(s.preview.width,s.preview.height),layers)
}

function alphaAt(r:Raster,x:number,y:number){
  x-=r.left
  y-=r.top
  return x<0||x>=r.width||y<0||y>=r.height?0:r.rgba[(y*r.width+x)*4+3]
}

// Count only initially opaque pixels now completely uncovered. A soft edge
// or a translucent layer in front is not evidence about the hidden backdrop.
function exposure(s:Inspection,mode:View) {
  const {width:w,height:h}=s.preview
  const mask=new Uint8Array(w*h)
  if(mode==='original')return mask
  const r=s.target.raster, after=shifted(r)
  const left=Math.max(r.left,0),right=Math.min(w,r.left+r.width)
  const top=Math.max(r.top,0),bottom=Math.min(h,r.top+r.height)
  for(let y=top;y<bottom;y++)for(let x=left;x<right;x++){
    const a=alphaAt(r,x,y)
    if(a===0)continue
    const b=mode==='right'?alphaAt(after,x,y):0
    if(b<a)mask[y*w+x]=a===255&&b===0?1:2
  }
  for(const {raster:u} of s.upper){
    const x0=Math.max(left,u.left),x1=Math.min(right,u.left+u.width)
    const y0=Math.max(top,u.top),y1=Math.min(bottom,u.top+u.height)
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
      const i=y*w+x
      if(!mask[i])continue
      const alpha=alphaAt(u,x,y)
      if(alpha)mask[i]=alpha===255?0:2
    }
  }
  return mask
}

export function inspectReveal(s:Inspection,mode:View,reference?:Inspection) {
  if(reference)verifyReference(s,reference)
  const current=view(s,mode), other=reference?view(reference,mode):undefined
  const {width,height}=current, mask=exposure(s,mode)
  const marked:Img|undefined=other?{width,height,data:current.data.slice()}:undefined
  let area=0, partial=0, total=0, count=0, x0=width,x1=0,y0=height,y1=0
  for(let i=0;i<mask.length;i++){
    if(mask[i]===1)area++
    if(mask[i]===2)partial++
    if(!other||!marked)continue
    const j=i*4,a=current.data,b=other.data
    if(a[j]===b[j]&&a[j+1]===b[j+1]&&a[j+2]===b[j+2]&&a[j+3]===b[j+3])continue
    total++
    if(mask[i]!==1)continue
    count++
    const x=i%width,y=Math.floor(i/width)
    x0=Math.min(x,x0);x1=Math.max(x+1,x1)
    y0=Math.min(y,y0);y1=Math.max(y+1,y1)
    marked.data[j]=223;marked.data[j+1]=0;marked.data[j+2]=136;marked.data[j+3]=255
  }
  return {current,other,marked,area,partial,total:other?total:null,
    changed:other&&area?count:null,box:count?[x0,y0,x1,y1]:null}
}

// Two inputs with identical original composites but different rear layers.
// Both are built entirely in memory. Neither requires a model or image file.
export async function demoScene(missing:boolean):Promise<Scene>{
  const band=createImg(100,100), square=createImg(100,100)
  for(let y=0;y<100;y++)for(let x=0;x<100;x++){
    const front=x>=30&&x<70&&y>=30&&y<70, i=(y*100+x)*4
    if(front)square.data.set([218,80,56,255],i)
    if(x>=10&&x<90&&y>=40&&y<60&&!(missing&&front))band.data.set([218,80,56,255],i)
  }
  const scene:Scene={document:{...blankAssembly(),name:'后景检查示例',width:100,height:100,
    widthMm:25,heightMm:25,background:'#ffffff',layers:[]},assets:{}}
  for(const [id,name,pixels] of [['band','后景横带',band],['square','前景方块',square]] as const){
    scene.assets[id]=await makeAssemblyAsset(await imgToBlob(pixels),id+'.png','本地合成示例',id)
    scene.document.layers.push({id,name,assetId:id,visible:true,role:'artwork',kind:'image',
      fit:'box',x:0,y:0,width:100,height:100})
  }
  return scene
}
