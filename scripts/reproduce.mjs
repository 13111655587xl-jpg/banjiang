// Diagnostic, not a test for the old bugs. Fixes should change these numbers.
// Only 100x100 synthetic rasters, no account, saved project or model needed.
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
const root = fileURLToPath(new URL('../app/',import.meta.url))
const require = createRequire(new URL('../app/package.json',import.meta.url))
const {createServer} = await import(require.resolve('vite'))
const {chromium} = require('playwright-core')
const server = await createServer({
  root, configFile:false, publicDir:false, logLevel:'error',
  optimizeDeps:{include:['@tauri-apps/api/core','@tauri-apps/api/app']},
  server:{host:'127.0.0.1',port:0,fs:{allow:[root]}}
})
let browser
try {
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({channel:'chrome'})
  const page = await browser.newPage()
  await page.route('**/*',route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort())
  await page.route(origin+'/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html>'}))
  await page.goto(origin)
  console.log(JSON.stringify(await page.evaluate(probe),null,2))
} finally {
  await browser?.close()
  await server.close()
}

async function probe() {
  const A = await import('/src/bj/assembly.ts')
  const C = await import('/pilot/compose.ts')
  const O = await import('/pilot/output.ts')
  const I = await import('/src/bj/imaging.ts')
  const base = {...A.blankAssembly(),width:100,height:100,background:'#ffffff',layers:[]}
  const square = (id, x, y, size, color) => ({
    id,name:id,kind:'shape',role:'shape',shape:'rect',visible:true,
    x,y,width:size,height:size,fill:color
  })

  // Two distinct same-colour shapes. The back band should remain intact
  // when a designer hides or moves the foreground square.
  const assets = {}, layers = []
  for (const [id,x,y,w,h,color] of [
    ['base',0,0,100,100,'#ffffff'], ['band',10,40,80,20,'#da5038'], ['square',30,30,40,40,'#da5038']
  ]) {
    const canvas = document.createElement('canvas')
    canvas.width=canvas.height=100
    const ctx=canvas.getContext('2d')
    ctx.fillStyle=color
    ctx.fillRect(x,y,w,h)
    assets[id]=await A.makeAssemblyAsset(await new Promise(r=>canvas.toBlob(r)),id,'fixture',id)
    layers.push({kind:'image',id,name:id,assetId:id,fit:'box',role:id==='base'?'background':'artwork',
                 x:0,y:0,width:100,height:100,visible:true})
  }
  const input = {document:{...base,layers},assets,ids:Object.keys(assets),note:''}
  const clean = await C.dedupe(input)
  function sample(scene,hideFront) {
    const d = {...scene.document,layers:scene.document.layers.map(l=>
      l.id==='square' && hideFront ? {...l,visible:false} : l)}
    const i=(50*100+50)*4
    return [...A.renderAssembly(d,scene.assets).preview.data.slice(i,i+3)]
  }

  // Both the target and short control are measured against the same trim.
  const scene={document:{...base,widthMm:25,heightMm:25,layers:[square('dot',5,5,10,'#111111')]},assets:{}}
  const target=O.layout300(scene)
  const grid=n=>{
    const info=O.audit({...target,document:{...target.document,width:n,height:n}},O.blankPrint)
    return {px:n,ppi:Number(info.ppi.toFixed(3)),lowCanvasWarning:info.warnings.some(w=>w.includes('工作画布低于'))}
  }

  // A 20x20 red patch on white. A hidden label should not change the pixels.
  const proof=I.createImg(100,100)
  proof.data.fill(255)
  const patch=square('patch',20,20,20,'#ff0000')
  const hidden={id:'hidden',name:'hidden',visible:false,kind:'text',role:'text',text:'A',
    font:'SourceHanSansSC-Regular',size:10,color:'#111111',x:20,y:30,width:20,height:10}
  const compare=layers=>C.difference({document:{...base,layers},assets:{}},proof)
  return {
    overlap:{removed:clean.count,frontVisible:sample(clean.scene,false),
             frontHiddenBefore:sample(input,true),frontHiddenAfter:sample(clean.scene,true)},
    density:{target:grid(target.document.width),onePixelShort:grid(target.document.width-1)},
    hiddenText:{withoutLabel:compare([patch]),withHiddenLabel:compare([patch,hidden])}
  }
}
