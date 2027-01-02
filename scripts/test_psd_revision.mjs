// Optional readback tests. Only creates synthetic fixtures in a fresh work directory.
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'

const root=fileURLToPath(new URL('../',import.meta.url))
const app=join(root,'app')
const require=createRequire(new URL('../app/package.json',import.meta.url))
const {createServer}=await import(require.resolve('vite'))
const {chromium}=require('playwright-core')
mkdirSync(join(root,'work'),{recursive:true})
const out=mkdtempSync(join(root,'work','revision-'))
const server=await createServer({root:app,configFile:false,publicDir:false,logLevel:'error',
  server:{host:'127.0.0.1',port:0,fs:{allow:[app]}}})
let browser
try{
  await server.listen()
  const origin='http://127.0.0.1:'+server.httpServer.address().port
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage()
  await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
  await page.route(origin+'/',r=>r.fulfill({contentType:'text/html',body:'<!doctype html>'}))
  await page.goto(origin)
  const files=await page.evaluate(async()=>{
    const A=await import('/src/bj/assembly.ts')
    const {buildTySh}=await import('/src/bj/psdText.ts')
    const {writePsd}=await import('/src/bj/psd.ts')
    const {demoScene}=await import('/pilot/reveal.ts')
    const patch={id:'block',name:'独立图案',kind:'shape',role:'shape',shape:'rect',
      visible:true,x:16,y:18,width:84,height:24,fill:'#116652'}
    const layer={id:'pack',name:'包装数量',kind:'text',role:'text',visible:true,
      x:16,y:100,width:220,height:40,size:34,color:'#000000',font:'SourceHanSansSC-Bold',text:'10 卷装'}
    const doc=(target={},other={})=>({...A.blankAssembly(),width:256,height:128,ppi:300,
      background:'#ffffff',layers:[{...patch,...other},{...layer,...target}]})
    const old=doc({text:'12 卷装'})
    const cases={before:old,after:doc(),wrong:doc({text:'16 卷装'}),moved:doc({},{x:26}),
      hidden:doc({},{visible:false}),shift:doc({x:17}),tracking:doc({tracking:55}),
      duplicate:doc({},{name:'包装数量'}),color:doc({},{fill:'#116653'}),
      font:doc({font:'SourceHanSansSC-Regular'}),missing:doc({name:'另一个图层'}),
      hiddenTarget:doc({visible:false}),longer:doc({text:'100 卷装'}),
      both:doc({text:'6 包，每包 90 抽，合计 540 抽',size:13}),
      wrongTotal:doc({text:'6 包，每包 90 抽，合计 450 抽',size:13}),
      ambiguous:doc({text:'6 包，90 抽，合计 540 抽',size:13}),
      otherSku:doc({text:'8 PACKS / 90 PULLS PER PACK',size:13}),
      mixed:doc({text:'10 卷装 12 ROLLS',size:18})}
    const encode=bytes=>{
      let s=''
      for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.slice(i,i+16384))
      return btoa(s)
    }
    const result={}
    for(const [id,d] of Object.entries(cases)){
      const data=await A.buildAssemblyExport(d,{})
      result[id+'.psd']=encode(data.bytes)
    }
    // These two negative controls deliberately decouple the text layer's cached
    // pixels or the document's merged preview from the new live type record.
    const from=A.renderAssembly(old,{}), to=A.renderAssembly(doc(),{})
    const type=buildTySh({text:layer.text,font:layer.font,sizePx:layer.size,
      x:layer.x,y:layer.y,color:[0,0,0],index:0},to.layers[2].raster.width)
    for(const [id,rendered] of [['old-preview',to],['old-type-cache',from]]){
      const children=rendered.layers.map(({layer:l,raster})=>({...raster,name:l.name,tySh:l.kind==='text'?type:undefined}))
      result[id+'.psd']=encode(writePsd({width:256,height:128,ppi:300,children,composite:from.preview.data}))
    }
    // Synthetic type edge probes. An alpha jump or one changed opaque pixel
    // is a mismatch. A faint change is still review, never matched.
    const {composite,createImg}=await import('/src/bj/imaging.ts')
    const caption={...layer,id:'title',name:'独立标题',text:'Title',size:20,x:130,y:45}
    const draw=(copy,mode)=>{
      const input=doc({text:copy})
      input.layers.splice(1,0,caption)
      const rendered=A.renderAssembly(input,{})
      const rgba=rendered.layers.find(item=>item.layer.id==='title').raster.rgba
      // Fix the two test pixels so the probe also runs with a fallback font.
      rgba.set([0,0,0,29, 0,0,0,255])
      if(mode==='faint')rgba[0]=8
      if(mode==='solid')rgba[4]=1
      if(mode==='strong')rgba[3]+=8
      const combined=composite(createImg(256,128),rendered.layers.map(i=>i.raster))
      let counter=0
      const children=rendered.layers.map(({layer:l,raster:r})=>({
        ...r,name:l.name,tySh:l.kind==='text'?buildTySh({text:l.text,font:l.font,sizePx:l.size,
          x:l.x,y:l.y,color:[0,0,0],index:counter++},r.width):undefined
      }))
      return encode(writePsd({width:256,height:128,ppi:300,children,composite:combined.data}))
    }
    result['edge-base.psd']=draw('12 卷装')
    for(const mode of ['faint','solid','strong'])result['edge-'+mode+'.psd']=draw('10 卷装',mode)
    for(const name of ['complete','missing']){
      const sample=await demoScene(name==='missing')
      result[name+'.banjiang.json']=encode(new TextEncoder().encode(await A.packAssemblyProject(sample.document,sample.assets,null)))
    }
    return result
  })
  for(const [name,b64] of Object.entries(files))writeFileSync(join(out,name),Buffer.from(b64,'base64'))
}finally{await browser?.close();await server.close()}

const python=process.env.PYTHON||'python3'
const entry=join(root,'scripts','check_psd_revision.py')
const order=join(root,'specs','revision-order.json')
const longer=join(out,'longer.json')
writeFileSync(longer,JSON.stringify({layer:'包装数量',before:'12 卷装',after:'100 卷装'}))
for(const [name,code,issue] of [
  ['after',0],['longer',0],['wrong',1,'order-text'],['moved',1,'bounds'],
  ['hidden',1,'visibility'],['shift',1,'anchor-or-transform'],['tracking',1,'font-or-style'],
  ['font',1,'font-or-style'],['color',1,'other-raster'],['duplicate',2,'duplicate-layer-name'],
  ['missing',2,'layer-list-or-order-changed'],['hiddenTarget',1,'target-hidden'],
  ['old-preview',1,'stale-or-different-composite'],['old-type-cache',1,'unchanged-type-raster'],
  ['edge-faint',1,'small-type-raster-delta'],['edge-solid',1,'other-raster'],
  ['edge-strong',1,'other-raster'],['unreadable',2,'read-or-format-error']
]){
  const target=join(out,name+'.psd')
  const initial=name==='unreadable'?null:readFileSync(target)
  const r=spawnSync(python,['-B',entry,join(out,name.startsWith('edge-')?'edge-base.psd':'before.psd'),target,'--order',name==='longer'?longer:order],
    {encoding:'utf8',timeout:30000})
  assert.equal(r.status,code,name+' '+r.stdout+' '+r.stderr)
  const result=JSON.parse(r.stdout)
  assert.equal(result.productionApproved,false)
  assert.equal(result.glyphsRerendered,false)
  if(name.startsWith('edge-')){
    assert.deepEqual(result.issues,[issue])
    assert.equal(result.status,name==='edge-faint'?'review':'mismatch')
    assert.equal(result.changes[0].raster.pixels,1)
  }
  if(issue)assert(result.issues.includes(issue),name+' '+r.stdout)
  else assert.equal(result.status,'matched')
  for(const secret of [out,'包装数量','卷装','独立图案'])assert(!r.stdout.includes(secret))
  if(initial)assert(initial.equals(readFileSync(target)))
  console.log('PASS',name,result.status,result.issues.join(','))
}
const checkSpecs=(args,files,expected)=>{
  const run=spawnSync(process.execPath,['--experimental-strip-types',join(root,'scripts','check_psd_specs.mjs'),
    ...args,...files.map(f=>join(out,f+'.psd'))],{encoding:'utf8',timeout:60000,env:{...process.env,PYTHON:python}})
  assert.equal(run.status,expected.some(row=>row.length)?1:0,run.stdout+run.stderr)
  const data=JSON.parse(run.stdout)
  assert.deepEqual(data.checks.map(c=>c.issues),expected)
  assert.equal(data.productionApproved,false)
  assert(!run.stdout.includes(out))
}
checkSpecs(['--rolls','10'],['after','before','after'],[[],['rolls:unexpected'],[]])
checkSpecs(['--rolls','10'],['mixed'],[['rolls:conflict','rolls:unexpected']])
checkSpecs(['--packs','6','--pulls','90','--total-pulls','540'],['both'],[[]])
checkSpecs(['--packs','6','--pulls','90'],['wrongTotal'],[['totalPulls:inconsistent','totalPulls:order-product']])
checkSpecs(['--packs','6','--pulls','90'],['ambiguous'],[['totalPulls:scope-unknown']])
checkSpecs(['--packs','6','--pulls','90'],['both','both','otherSku'],[[],[],['packs:unexpected']])
console.log('PASS 中英文冲突、混入另一面、每包与总抽数、缺少范围共六组规格检查')
const verify=spawnSync(python,['-B',join(root,'scripts','test_reveal_pixels.py'),out],{encoding:'utf8',timeout:60000})
assert.equal(verify.status,0,verify.stderr)
console.log(verify.stdout.trim())
console.log('合成文件位于 work/'+out.split(/[/\\]/).at(-1))
