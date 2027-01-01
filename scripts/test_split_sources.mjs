// Synthetic PNGs, including detail that cannot survive a 256px preview.
// The output files stay in the ignored replay folder for independent PSD checks.
import {join} from 'node:path'
import assert from 'node:assert/strict'

export async function checkSplitSources(page,modules,out){
  const checks=await page.evaluate(async({assembly,imaging})=>{
    const A=await import(assembly),I=await import(imaging)
    const C=await import('/compose.ts'),O=await import('/output.ts')
    const width=256,height=128
    const layers=['background','artwork'].map((role,i)=>({
      id:'l'+i,kind:'image',role,name:role,visible:true,x:0,y:0,width,height
    }))
    const doc={...A.blankAssembly(),width,height,widthMm:173.4,heightMm:86.7,layers}
    const scene={document:doc,assets:{}}
    const direction={phase:'approved',brief:'',layoutReady:true,image:null}
    const sha=async blob=>A.sha256(new Uint8Array(await blob.arrayBuffer()))
    const png=async(w,h,fg)=>{
      const c=document.createElement('canvas')
      c.width=w;c.height=h
      const ctx=c.getContext('2d')
      if(fg){
        ctx.fillStyle='#009976';ctx.fillRect(w/2,h/4,w/4,h/2)
      }else{
        ctx.fillStyle='white';ctx.fillRect(0,0,w,h)
        ctx.fillStyle='black'
        for(let x=0;x<w;x+=8)ctx.fillRect(x,0,4,h)
      }
      return new Promise(resolve=>c.toBlob(resolve))
    }
    const run=async(input,size,w)=>{
      const h=w/2
      const parts=C.group(input.document,size).map(l=>({...l,imagePath:l.id,width:w,height:h}))
      const result={requestedImageSize:size,width:w,height:h,aspectDiffPct:0,elapsedSeconds:1,layers:parts}
      const blobs=[await png(w,h,false),await png(w,h,true)]
      const candidate=await C.assemble(input,result,key=>blobs[Number(key.at(-1))])
      const packed=await O.pack({...candidate,direction})
      const reopened=await A.unpackAssemblyProject(packed)
      const doc=reopened.document
      for(const [i,l] of doc.layers.entries()){
        const a=reopened.assets[l.assetId]
        if(l.splitSize!==size||a.image.width!==w||a.image.height!==h||await sha(a.blob)!==await sha(blobs[i]))
          throw Error('split source changed: '+size)
      }
      return {...reopened,direction}
    }
    const low=await run(scene,'1K',1024)
    low.document.layers[1].x=8
    // Old projects lack splitSize, but the original region and adopted
    // placement still have distinct meanings when upgrading a trial split.
    const legacy={...low,document:{...low.document,layers:low.document.layers.map(l=>({...l,splitSize:undefined}))}}
    if(!C.group(legacy.document,'2K')[1].description.includes('区域 0,0,256,128'))throw Error('lost original region')
    const mid=await run(legacy,'2K',2048)
    const high=await run(mid,'4K',4096)
    if(low.document.layers[0].splitSize!=='1K'||mid.document.layers[1].x!==8||high.document.layers[1].x!==8||
       !C.group(high.document,'4K')[1].description.includes('区域 0,0,256,128'))
      throw Error('lost accepted transform or mutated previous project')
    const ppi=[low,mid,high].map(p=>O.audit(p,O.blankPrint).assets[0].minPpi)
    const preview=O.render(high).preview
    const print=O.layout300(high)
    const result=await O.makeOutput(print,O.blankPrint)
    const {bundle}=result
    const check=JSON.parse(new TextDecoder().decode(bundle['preflight.json']))
    const saved=await A.unpackAssemblyProject(new TextDecoder().decode(bundle['project.banjiang.json']))
    for(const source of check.export.sources){
      if(source.width!==4096||source.height!==2048||await sha(saved.assets[source.id].blob)!==source.sha256||
         await sha(high.assets[source.id].blob)!==source.sha256)throw Error('export changed original')
    }
    const final=await I.loadImg(new Blob([bundle['input.png']]),4096)
    const fromPreview=I.resizeImg(preview,final.width,final.height)
    const contrast=img=>{
      const line=Array.from({length:64},(_,i)=>img.data[4*(32*img.width+i+48)])
      return Math.max(...line)-Math.min(...line)
    }
    // A claim of 4K with a small response must still trigger the density warning.
    const fallback=await run(scene,'4K',1024)
    const lowReport=O.audit(O.layout300(fallback),O.blankPrint)
    if(lowReport.assets[0].sourcePx[0]!==1024||!lowReport.warnings.some(s=>s.includes('有效分辨率')))
      throw Error('reported requested size as native pixels')
    // Preview duplicates may differ by one original pixel, and downsampling
    // a binary edge can create translucent pixels that must never be deduped.
    const front=high.document.layers[1],a=high.assets[front.assetId]
    const copy=(img,back=img)=>{
      const row={...front,x:0}
      const d={...doc,layers:[{...row,id:'back',assetId:'back',hue:0},row]}
      return C.dedupe({document:d,ids:['back',row.id],assets:{back:{...a,image:back},[row.assetId]:{...a,image:img}}}).count
    }
    const edge=I.createImg(512,256)
    // Start at odd x so the 2:1 sampling grid straddles the edge.
    for(let x=127;x<512;x++)for(let y=0;y<256;y++)edge.data[(y*512+x)*4+3]=255
    const resized=I.resizeImg(edge,width,height)
    if(!resized.data.some((v,i)=>i%4===3&&v>0&&v<255))throw Error('fixture lacks a resampled edge')
    const changed=structuredClone(edge);changed.data[(5*512+200)*4]=1
    if(copy(edge,changed))throw Error('deduped distinct originals')
    if(copy(edge))throw Error('deduped resampled alpha')
    const solid=I.createImg(512,256)
    for(let i=3;i<solid.data.length;i+=4)solid.data[i]=255
    if(!copy(solid))throw Error('missed opaque duplicate')
    const different=structuredClone(solid);different.data[100]=1
    if(copy(solid,different))throw Error('deduped by preview alone')
    const imported=C.attach(high,front.id,{...a,id:'replacement',source:'local'})
    if(imported.document.layers[1].splitSize)throw Error('stale split size on replacement')
    A.checkAssetSize({width:4096,height:4096})
    let rejected=0
    for(const bad of [{width:4097,height:4096},{width:NaN,height:128},{width:8193,height:128}]){
      try{A.checkAssetSize(bad)}catch{rejected++}
    }
    if(rejected!==3)throw Error('invalid native size')
    window.__splitProof=bundle
    return {ppi:ppi.map(Math.round),grid:[final.width,final.height],native:check.assets[0].sourcePx,
      contrast:contrast(final),fromPreview:contrast(fromPreview),approved:check.productionApproved}
  },modules)
  assert.deepEqual(checks.ppi,[150,300,600])
  assert.deepEqual(checks.grid,[2048,1024])
  assert.deepEqual(checks.native,[4096,2048])
  assert.ok(checks.contrast>160&&checks.fromPreview<20)
  assert.equal(checks.approved,false)
  for(const name of ['design.psd','input.png','project.banjiang.json','preflight.json']){
    const download=page.waitForEvent('download')
    await page.evaluate(name=>{
      const link=document.createElement('a')
      link.href=URL.createObjectURL(new Blob([window.__splitProof[name]]))
      link.download=name;link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),5000)
    },name)
    await (await download).saveAs(join(out,'hd-'+name))
  }
  await page.evaluate(()=>delete window.__splitProof)
  console.log('PASS 试拆升级、原始 PNG 重开、重排导出和实际像素预检',checks)
}
