// Offline browser tests with synthetic examples and mock desktop IPC.
import {createRequire} from 'node:module'
import {resolve,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mkdirSync} from 'node:fs'
import assert from 'node:assert/strict'
import {checkReveal} from './test_reveal.mjs'
import {checkPreflight} from './test_preflight.mjs'
import {checkSplitSources} from './test_split_sources.mjs'

const require=createRequire(new URL('../app/package.json', import.meta.url))
const {createServer}=await import(require.resolve('vite'))
const {chromium}=require('playwright-core')
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const out=join(root,'work/pilot/replay')
mkdirSync(out,{recursive:true})
const source=join(root,'app/pilot')
const server=await createServer({root:source,configFile:join(source,'vite.config.ts'),logLevel:'error',server:{port:0,host:'127.0.0.1',fs:{allow:[resolve(root,'app')]}}})
await server.listen()
let browser
try {
 browser=await chromium.launch({channel:'chrome',headless:true})
 const page=await browser.newPage({viewport:{width:1480,height:940}})
 page.setDefaultTimeout(45000)
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('console',msg=>{if(msg.type()==='error')console.error(msg.text().slice(0,300))})
 await page.addInitScript(()=>{window.__exports=[]})
 const url='http://127.0.0.1:'+server.httpServer.address().port
 await page.route('**/*',route=>{
   const u=new URL(route.request().url())
   if(u.origin!==url)return route.abort()
   return route.continue()
 })
 await page.goto(url)
 const click=name=>page.getByRole('button',{name,exact:true}).click()
 await checkReveal(page,out)
 await click('卷纸改稿示例')
 await page.locator('.layers>div').first().waitFor()
 await page.getByText('方向稿',{exact:true}).waitFor()
 await page.screenshot({path:join(out,'工作台.png')})
 await click('下一步 · 印前与导出')
 await click('导出分层 PSD')
 await page.waitForFunction(()=>window.__exports?.length>=5)
 assert.deepEqual(await page.evaluate(()=>window.__exports.map(x=>x.filename)),['design.psd','input.png','project.banjiang.json','preflight.json','geometry.svg'])
 const stats=()=>page.evaluate(()=>{
   const psd=window.__exports[0].bytes
   const audit=JSON.parse(new TextDecoder().decode(window.__exports[3].bytes))
   return [String.fromCharCode(...psd.slice(0,4)),audit.productionApproved,audit.export.expected.editableTextLayerCount]
 })
 assert.deepEqual(await stats(),['8BPS',false,4])
 const matchPreview=async()=>{
   const changed=await page.locator('main .stage canvas').last().evaluate(async el=>{
     const src=window.__exports.find(f=>f.filename==='input.png')
     const png=await createImageBitmap(new Blob([src.bytes],{type:'image/png'}))
     if(png.width!==el.width||png.height!==el.height)throw Error('PNG 和当前合成尺寸不一致')
     const copy=document.createElement('canvas')
     copy.width=png.width;copy.height=png.height
     const ctx=copy.getContext('2d')
     ctx.drawImage(png,0,0)
     png.close()
     const rgb=ctx.getImageData(0,0,copy.width,copy.height).data
     const shown=el.getContext('2d').getImageData(0,0,el.width,el.height).data
     let count=0
     for(let i=0;i<rgb.length;i+=4){
       if(rgb[i]!==shown[i]||rgb[i+1]!==shown[i+1]||rgb[i+2]!==shown[i+2]||rgb[i+3]!==shown[i+3])count++
     }
     return count
   })
   assert.equal(changed,0,'导出 PNG 和当前合成有不同像素')
 }
 await matchPreview()
 const prior={name:'preflight.json',mimeType:'application/json',buffer:Buffer.from(await page.evaluate(()=>Array.from(window.__exports[3].bytes)))}
 const comparePrevious=async()=>{
   const box=page.locator('details.revision')
   if(!await box.evaluate(el=>el.open))await box.locator('summary').click()
   await page.getByLabel('选取上版预检单').setInputFiles(prior)
   await box.locator('b').waitFor()
   return box.locator('p').allTextContents()
 }
 await comparePrevious()
 assert.equal(await page.locator('details.revision b').innerText(),'所查字段未发现变化')
 await page.getByRole('button',{name:/做细节/}).click()
 await click('包装数量')
 await page.locator('aside.details textarea').fill('10 卷装')
 await page.getByLabel('橘色小鸟 显隐').uncheck()
 await click('下一步 · 印前与导出')
 assert.equal(await page.locator('details.revision b').count(),0)
 const changes=await comparePrevious()
 assert.ok(changes.some(x=>x.includes('12 卷装')&&x.includes('10 卷装')))
 assert.ok(changes.some(x=>x.includes('橘色小鸟 · 已隐藏')))
 await page.getByLabel('本次只改哪一层文字').selectOption('pack')
 const expected=page.getByLabel('订单要求的完整新文字',{exact:true})
 await expected.fill('16 卷装')
 await page.getByText(/当前文字与订单不符/).waitFor()
 await expected.fill('10 卷装')
 await page.getByText('文字相符，另有 1 条记录待核对').waitFor()
 assert.match(await page.locator('details.revision .check-line').innerText(),/橘色小鸟.*已隐藏/)
 await page.getByLabel('本次只改哪一层文字').selectOption('spec')
 assert.equal(await expected.inputValue(),'')
 await click('清除对照')
 assert.equal(await page.locator('details.revision b').count(),0)
 console.log('PASS 上版预检单对照，修改工程后旧结果失效')
 await click('新建')
 await page.evaluate(()=>{window.__exports=[]})
 await click('花卉礼盒示例')
 await page.getByText('方向稿',{exact:true}).waitFor()
 await page.locator('.layers>div').first().waitFor()
 await page.screenshot({path:join(out,'花卉礼盒.png')})
 await click('下一步 · 印前与导出')
 await click('导出分层 PSD')
 await page.waitForFunction(()=>window.__exports?.length>=5)
 assert.deepEqual(await stats(),['8BPS',false,2])
 await matchPreview()
 console.log('PASS 卷纸与礼盒的当前合成逐像素匹配导出 PNG')
 await click('新建')
 const input=page.getByLabel('导入已有方向稿')
 await input.setInputFiles(join(root,'app/public/assembly-demo/reference.png'))
 await page.getByText('框选遮挡敏感信息').waitFor()
 await page.getByRole('checkbox',{name:/脱敏/}).check()
 await page.getByLabel('图像引擎').selectOption('gemini')
 assert.equal(await page.getByRole('checkbox',{name:/脱敏/}).isChecked(),false)
 await click('框选遮挡敏感信息')
 const c=await page.locator('canvas').boundingBox()
 await page.mouse.move(c.x+c.width*.22,c.y+c.height*.22)
 await page.mouse.down();await page.mouse.move(c.x+c.width*.86,c.y+c.height*.82);await page.mouse.up()
 await page.getByText(/已覆盖选区/).waitFor()
 assert.equal(await page.locator('canvas').evaluate(e=>[...e.getContext('2d').getImageData(e.width/2,e.height/2,1,1).data].join()),'255,255,255,255')
 console.log('PASS 真实页面示例、五文件导出、换引擎清确认、框选遮挡')
 await page.locator('summary').click()
 await click('开稿')
 await page.getByPlaceholder('BJ-12位小写哈希').fill('BJ-0123456789ab')
 await page.getByPlaceholder('订单 O-001').fill('O-001')
 await page.getByPlaceholder('回执 R-001').fill('R-001')
 await page.locator('.timer select').selectOption('rework')
 await page.waitForFunction(()=>parseFloat(document.querySelector('summary').textContent.split('·')[1])>=.02)
 await click('暂停');await click('导出工时')
 const timer=await page.evaluate(()=>new TextDecoder().decode(window.__exports.at(-1).bytes).split('\n')[1].split(','))
 assert.ok(timer.length===11&&timer[4]===''&&+timer[5]>0&&timer[9]==='rework')
 console.log('PASS 匿名计时，缺原工时保留空值')
 const modules={}
 // Import the same transformed sources that Vite serves to the running UI.
 modules.assembly='/@fs'+encodeURI(join(root,'app/src/bj/assembly.ts'))
 modules.imaging='/@fs'+encodeURI(join(root,'app/src/bj/imaging.ts'))
 const scores=await page.evaluate(async({assembly,imaging})=>{
   const A=await import(assembly),I=await import(imaging),C=await import('/compose.ts')
   const proof=I.createImg(100,100)
   proof.data.fill(255)
   const patch={id:'patch',name:'patch',visible:true,kind:'shape',role:'shape',shape:'rect',
     x:20,y:20,width:20,height:20,fill:'#ff0000'}
   const text={id:'text',name:'text',visible:true,kind:'text',role:'text',text:'A',
     font:'SourceHanSansSC-Regular',size:10,color:'#111111',x:20,y:30,width:20,height:10}
   const original={id:'logo',name:'logo',visible:true,kind:'image',role:'artwork',
     sourceRule:'original',x:20,y:20,width:20,height:20}
   const doc={...A.blankAssembly(),width:100,height:100,background:'#ffffff',layers:[patch]}
   // Keep the red patch fixed so only the score mask changes.
   const preview=A.renderAssembly(doc,{}).preview
   const score=(...layers)=>C.difference({document:{...doc,layers:[patch,...layers]},assets:{}},proof,preview)
   return {
     base:score(),hiddenText:score({...text,visible:false}),hiddenOriginal:score({...original,visible:false}),
     text:score(text),original:score(original),moved:score({...original,x:90,y:90}),
     covered:score({...original,x:0,y:0,width:100,height:100})
   }
 },modules)
 // The moved box clips to 10x10 and no longer covers the 20x20 red patch.
 assert.deepEqual(scores,{base:6.8,hiddenText:6.8,hiddenOriginal:6.8,text:0,original:0,
   moved:400*510/((10000-100)*3),covered:null})
 console.log('PASS 对齐评分只排除可见文字和原件，越界裁剪与全遮罩',scores)
 const tests=await page.evaluate(async({assembly,imaging})=>{
   const A=await import(assembly),I=await import(imaging)
   const C=await import('/compose.ts'),E=await import('/engine.ts'),O=await import('/output.ts')
   const demo=await A.loadAssemblyDemo()
   const legacy=await A.unpackAssemblyProject(await O.pack({...demo,direction:{phase:'brief',image:null,layoutReady:true,brief:''}}))
   if(!legacy.document.layers.length||legacy.direction)throw Error('legacy save')
   // A rounded trim can be below 299.9 PPI, while a large canvas one pixel short can exceed it.
   for(const [widthMm,heightMm,w,h] of [[25,25,295,295],[50,25,591,295],[25,50,295,591],[400,200,4724,2362]]){
     const document={...A.blankAssembly(),width:widthMm*4,height:heightMm*4,widthMm,heightMm,layers:[]}
     const target=O.layout300({document,assets:{}})
     if(target.document.width!==w||target.document.height!==h)throw Error('trim grid')
     for(const [width,height] of [[w,h],[w-1,h],[w,h-1]]){
       const report=O.audit({...target,document:{...target.document,width,height}},O.blankPrint)
       const low=report.warnings.some(w=>w.includes('工作画布低于'))
       if(low!==(width<w||height<h))throw Error(`canvas warning ${width}×${height} for ${widthMm}×${heightMm} mm`)
       if(width===295&&height===295&&report.ppi.toFixed(3)!=='299.720')throw Error('actual canvas PPI')
     }
   }
   const aspect=[]
   for(const [widthMm,heightMm] of [[200,100],[150,210]]){
     const base=await E.proofScene({...demo,document:{...demo.document,widthMm,heightMm},direction:{brief:''}},demo.reference)
     const padded=await E.padProof(base)
     const d=padded.document
     if(Math.abs(d.width*heightMm/d.height/widthMm-1)>.01)throw Error('pad')
     const ready=O.layout300({...padded,document:{...d,layers:[{...A.blankAssembly().layers[1],x:100,y:100}]},direction:{...padded.direction,layoutReady:true,phase:'approved'}})
     if(ready.document.ppi!==300||ready.document.width!==Math.round(widthMm*300/25.4))throw Error('density')
     if(widthMm===200){
       const result=await O.makeOutput(ready,O.blankPrint)
       const reloaded=await A.unpackAssemblyProject(new TextDecoder().decode(result.bundle['project.banjiang.json']))
       if(reloaded.document.ppi!==300||result.expected.editableTextLayerCount!==1)throw Error('300 PPI project')
     }
     aspect.push([ready.document.width,ready.document.height])
   }
   const D={...A.blankAssembly(),width:100,height:100}
   D.layers=['background','artwork'].map((role,i)=>({id:'f'+i,name:'n',visible:true,kind:'image',role,x:0,y:0,width:100,height:100}))
   const scene={document:D,assets:{}}
   const parts=C.group(D).map(x=>({...x,width:103,height:100,imagePath:x.id}))
   const result={width:103,height:100,aspectDiffPct:3,elapsedSeconds:1,layers:parts}
   const read=async id=>{
     const img=I.createImg(103,100)
     for(let i=0;i<10300;i++)img.data[4*i+3]=id==='part-0'||i%103>54?255:0
     return I.imgToBlob(img)
   }
   const cand=await C.assemble(scene,result,read)
   if(scene.document.layers[0].assetId||Object.values(cand.assets).some(x=>x.image.width!==103))throw Error('native dimensions')
   const [,base,front]=A.renderAssembly(cand.document,cand.assets).layers.map(x=>x.raster)
   if(base.width!==100||base.height!==100||base.left||base.top||front.left<50||front.left>55)throw Error('shared coordinates')
   let rejected=0
   for(const x of [{...result,aspectDiffPct:300},{...result,layers:parts.slice(1)},{...result,width:104,aspectDiffPct:4},{...result,layers:[...parts].reverse()}]){
     try{await C.assemble(scene,x,read)}catch{rejected++}
   }
   try{await C.assemble(scene,result,()=>read('part-0'))}catch{rejected++}
   if(rejected!==5)throw Error('failed negative fixtures')
   return {aspect,rejected}
 },modules)
 console.log('PASS 旧工程重开、抽纸与瓶贴净尺寸、边界与异常',tests)
 await checkPreflight(page,modules)
 await checkSplitSources(page,modules,out)
 const overlap=await page.evaluate(async({assembly,imaging})=>{
   const A=await import(assembly),I=await import(imaging),C=await import('/compose.ts')
   const asset=async(id,x,y,w,h,edge=false)=>{
     const img=I.createImg(100,100)
     for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++)
       img.data.set([218,80,56,edge&&i===x?128:255],4*(j*100+i))
     return A.makeAssemblyAsset(await I.imgToBlob(img),id,'fixture',id)
   }
   const layers=['band','square'].map(id=>({kind:'image',role:'artwork',id,name:id,assetId:id,
     x:0,y:0,width:100,height:100,visible:true,fit:'box'}))
   const document={...A.blankAssembly(),width:100,height:100,background:'#ffffff',layers}
   const square=await asset('square',30,30,40,40)
   const candidate=(band,front=square)=>({document,assets:{band,square:front},ids:['band','square'],note:''})
   const checks=[]
   for(const input of [
     candidate(await asset('band',10,40,80,20)),
     candidate(await asset('band',30,30,40,40)),
     candidate(await asset('band',30,30,40,40,true),await asset('square',30,30,40,40,true))
   ]){
     const {scene,count}=await C.dedupe(input)
     const saved=await A.unpackAssemblyProject(await A.packAssemblyProject(scene.document,scene.assets,null))
     const matches=patch=>{
       const pixels=src=>A.renderAssembly({...src.document,layers:src.document.layers.map(l=>
         l.id==='square'?{...l,...patch}:l)},src.assets).preview.data
       const before=pixels(input)
       return pixels(saved).every((v,i)=>v===before[i])
     }
     if(!input.document.layers[0].visible||!saved.assets.band?.image.data.every((v,i)=>v===input.assets.band.image.data[i]))
       throw Error('original layer changed')
     checks.push({count,backVisible:saved.document.layers[0].visible,composite:matches({}),
       hidden:matches({visible:false}),moved:matches({x:34})})
   }
   return checks
 },modules)
 const intact={count:0,backVisible:true,composite:true,hidden:true,moved:true}
 // Only the complete opaque copy disappears when its front layer moves.
 assert.deepEqual(overlap,[intact,{count:1600,backVisible:false,composite:true,hidden:false,moved:false},intact])
 console.log('PASS 同色遮挡、完整副本、半透明边缘，重开后核对合成、隐藏和移动')
 // Inject IPC replies in this separate test page only. Exercise late results,
 // candidate acceptance, rejection and re-save without any live cloud traffic.
 const ui=await browser.newPage({viewport:{width:1440,height:900}})
 ui.setDefaultTimeout(45000)
 await ui.route('**/*',route=>new URL(route.request().url()).origin===url?route.continue():route.abort())
 await ui.addInitScript(()=>{
   const img=(fg)=>{
     const c=document.createElement('canvas');c.width=320;c.height=160
     const g=c.getContext('2d');g.fillStyle=fg?'#df5533':'#eeeeee';g.fillRect(0,0,fg?130:320,160)
     return new Promise(resolve=>c.toBlob(async b=>resolve(await b.arrayBuffer())))
   }
   window.__calls=[];window.__splits=[]
   window.__TAURI_INTERNALS__={invoke:async(cmd,payload)=>{
     window.__calls.push(cmd)
     if(cmd==='plugin:app|identifier')return 'org.banjiang.studio'
     if(cmd==='studio_engine_status')return {engine:payload.engine,configured:true,detail:'可用'}
     if(cmd==='studio_save_temp_image')return 'ref.png'
     if(cmd==='studio_read_image')return img(payload.path!=='part-0')
     if(cmd==='studio_cancel_image')return null
     if(cmd==='studio_split_layers'){
       if(payload.request.engine!=='gemini')throw Error('wrong provider')
       window.__splits.push([payload.request.mode,payload.request.imageSize])
       if(window.__hold)await new Promise(res=>window.__release=res)
       return {requestedImageSize:payload.request.imageSize,width:320,height:160,aspectDiffPct:0,elapsedSeconds:6,layers:payload.request.layers.map(l=>({...l,width:320,height:160,imagePath:l.id}))}
     }
     throw Error(cmd)
   }}
 })
 await ui.goto(url)
 await ui.evaluate(async()=>{
   const E=await import('/engine.ts')
   const document={width:4000,height:2500,layers:Array.from({length:6},(_,i)=>({kind:'image',visible:true,role:i?'artwork':'background'}))}
   for(const mode of ['joint','parallel']){
     try{await E.split({document},{},mode);throw Error('allowed large canvas')}
     catch(e){if(!String(e).includes('内存安全'))throw e}
     try{await E.split({document:{...document,width:900,height:900}},{},mode,'4K');throw Error('allowed large originals')}
     catch(e){if(!String(e).includes('内存安全'))throw e}
   }
   if(window.__calls.some(cmd=>cmd==='studio_split_layers'||cmd==='studio_save_temp_image'))throw Error('unexpected billable request')
 })
 const btn=name=>ui.getByRole('button',{name,exact:true})
 await ui.getByLabel('图像引擎').selectOption('gemini')
 const generate=btn('生成 2K 方向稿')
 await ui.getByPlaceholder('品类、品牌、文案、风格与留白要求').fill('示例包装')
 assert.equal(await generate.isDisabled(),true)
 await ui.getByRole('checkbox',{name:/脱敏/}).check()
 await ui.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='生成 2K 方向稿'&&!b.disabled))
 await ui.getByPlaceholder('品类、品牌、文案、风格与留白要求').fill('修改设计要求')
 assert.equal(await generate.isDisabled(),true)
 assert.equal(await ui.evaluate(()=>window.__calls.includes('studio_generate_image')),false)
 console.log('PASS 修改需求后撤销上传确认，未请求生成')
 const tiny=await ui.evaluate(()=>{const c=document.createElement('canvas');c.width=320;c.height=160;c.getContext('2d').fillRect(0,0,320,160);return c.toDataURL().split(',')[1]})
 await ui.getByLabel('导入已有方向稿').setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:Buffer.from(tiny,'base64')})
 const layout=roles=>ui.getByLabel('导入图层规划 JSON').setInputFiles({name:'layout.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({
  schema:'banjiang-assembly.v1',width:320,height:160,ppi:72,name:'mock',background:'#ffffff',layers:roles.map((role,i)=>({id:'test-'+i,name:'asset-'+i,role,kind:'image',x:0,y:0,width:320,height:160,visible:true,sourceRule:'generate'}))
 }))})
 await layout(['background','artwork'])
 const confirm=()=>ui.getByRole('checkbox',{name:/脱敏/}).check()
 const size=ui.getByLabel('拆层尺寸')
 assert.equal(await size.inputValue(),'1K')
 await confirm()
 await btn('联合拆层 · 2 层').click()
 await btn('放弃候选').click()
 assert.equal(await ui.getByText('待做',{exact:true}).count(),2)
 await confirm();await size.selectOption('2K')
 assert.equal(await ui.getByRole('checkbox',{name:/脱敏/}).isChecked(),false)
 assert.equal(await btn('并行拆层 · 2 次请求').isDisabled(),true)
 await ui.evaluate(()=>window.__hold=true)
 await confirm();await btn('并行拆层 · 2 次请求').click()
 await ui.waitForFunction(()=>!!window.__release)
 await btn('取消任务').click()
 await ui.evaluate(()=>{window.__release();window.__hold=false})
 await ui.getByText(/已停止等待/).waitFor()
 assert.equal(await btn('确认采用').count(),0)
 await size.selectOption('4K')
 await ui.screenshot({path:join(out,'拆层档位.png')})
 await confirm();await btn('联合拆层 · 2 层').click()
 await btn('确认采用').waitFor()
 assert.deepEqual(await ui.evaluate(()=>window.__splits),[['joint','1K'],['parallel','2K'],['joint','4K']])
 await ui.getByText(/请求 4K · 实际每层 320 × 160 px/).waitFor()
 await ui.getByText(/素材约 41 PPI · 画布约 41 PPI/).waitFor()
 await ui.screenshot({path:join(out,'拆层实际像素.png')})
 await ui.getByLabel('asset-1 显隐').uncheck()
 await btn('确认采用').click()
 assert.equal(await ui.getByText('已载',{exact:true}).count(),2)
 assert.equal(await ui.getByLabel('asset-1 显隐').isChecked(),true)
 await btn('撤销').click()
 assert.equal(await ui.getByText('待做',{exact:true}).count(),2)
 await ui.getByRole('button',{name:/定方向/}).click()
 await layout(['background','artwork','artwork'])
 assert.equal(await size.inputValue(),'1K')
 await confirm();await btn('联合拆层 · 3 层').click()
 const back=ui.getByLabel('asset-1 显隐')
 await btn('后景去重').click()
 assert.equal(await back.isChecked(),false)
 await back.check()
 assert.equal(await ui.getByText(/采用时将隐藏重复层/).count(),0)
 await btn('后景去重').click()
 await btn('还原候选').click()
 assert.equal(await back.isChecked(),true)
 await btn('后景去重').click()
 await btn('确认采用').click()
 assert.equal(await back.isChecked(),false)
 await back.check()
 assert.equal(await ui.getByText('已载',{exact:true}).count(),3)
 await btn('撤销').click()
 assert.equal(await back.isChecked(),false)
 await btn('下一步 · 印前与导出').click()
 await ui.getByLabel('印厂 ICC').setInputFiles({name:'dummy.icc',mimeType:'application/octet-stream',buffer:Buffer.from('fixture')})
 await ui.getByTitle('dummy.icc').waitFor()
 await ui.getByLabel('净宽 mm').fill('100')
 await ui.getByLabel('净宽 mm').press('Enter')
 await ui.getByTitle('dummy.icc').waitFor({state:'detached'})
 await ui.close()
 console.log('PASS 超预算时 0 拆层请求，修改净尺寸清空印前附件')
 console.log('PASS 离线 IPC 替身复核候选、拒收、并发取消、迟到结果、显隐、采用与撤销')
 assert.deepEqual(errors,[])
}finally{await browser?.close();await server.close()}
