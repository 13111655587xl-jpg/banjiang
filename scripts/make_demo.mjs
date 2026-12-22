// Rebuild the two bundled projects with local Chrome after npm ci in app/.
// No input artwork, network service or system font files are copied. Install
// Source Han Sans SC and Source Han Serif SC to match the reference typography.
import {mkdir,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'

const app = fileURLToPath(new URL('../app/', import.meta.url))
const require = createRequire(join(app, 'package.json'))
const {chromium} = require('playwright-core')
const {createServer} = await import(require.resolve('vite'))
const server = await createServer({
  root: app, configFile:false, publicDir:false, logLevel:'error',
  optimizeDeps: {noDiscovery:true},
  server: {host: '127.0.0.1', port: 0, fs: {allow: [app]}},
})
let browser
try {
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({channel: 'chrome'})
  const page = await browser.newPage()
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort())
  await page.route(origin+'/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html>'}))
  await page.goto(origin)
  const assembly = '/src/bj/assembly.ts'
  for (const kind of ['assembly-demo', 'direction-demo']) {
    const {scene, images} = await page.evaluate(draw, {kind, assembly})
    const dir = join(app, 'public', kind)
    await mkdir(dir, {recursive:true})
    for (const [file, png] of Object.entries(images)) {
      await writeFile(join(dir, file), Buffer.from(png, 'base64'))
    }
    await writeFile(join(dir, 'scene.json'), JSON.stringify(scene, null, 2) + '\n')
    console.log(kind, scene.document.layers.length, 'layers')
  }
} finally {
  await browser?.close()
  await server.close()
}

async function draw({kind, assembly}) {
  const A = await import(assembly)
  const paper = kind === 'assembly-demo'
  const scale = paper ? 4 / 3 : 1.5
  const px = v => Math.round(v * scale)
  const layers = [], assets = [], images = {}, bitmaps = {}
  const doc = {
    schema: 'banjiang-assembly.v1',
    name: paper ? '卷纸改稿示例' : '花卉礼盒示例',
    width: paper ? 2400 : 1800, height: paper ? 1200 : 1800,
    widthMm: paper ? 200 : 150, heightMm: paper ? 100 : 150,
    ppi: 304.8, background: paper ? '#fff8e8' : '#123f38', layers
  }
  const layer = (id,name,kind,x,y,w,h,details) => layers.push({
    id,name,kind,role:kind,visible:true,x:px(x),y:px(y),width:px(w),height:px(h),...details
  })
  const text = (id,name,x,y,w,value,size,color,font='SansSC-Bold',tracking=0) =>
    layer(id,name,'text',x,y,w,size*1.2,{text:value,size:px(size),color,font:'SourceHan'+font,tracking})
  const shape = (id,name,x,y,w,h,fill,shape='rect') =>
    layer(id,name,'shape',x,y,w,h,{shape,fill})
  const image = async (id,name,x,y,w,h,paint,role='artwork') => {
    const canvas = document.createElement('canvas')
    canvas.width = px(w)
    canvas.height = px(h)
    const c = canvas.getContext('2d')
    c.scale(canvas.width / w, canvas.height / h)
    c.lineJoin = c.lineCap = 'round'
    paint(c)
    const file = id+'.png', source = '本地绘制 · scripts/make_demo.mjs'
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    images[file] = canvas.toDataURL().split(',')[1]
    bitmaps[id] = await A.makeAssemblyAsset(blob, file, source, id)
    assets.push({id,file,source})
    layer(id,name,'image',x,y,w,h,{role,fit:'box',assetId:id})
  }

  // The coordinates below are in logical points. All linework is made from
  // Bezier curves and circles, so each object can be independently recolored.
  const path = (c,d,fill,stroke,width=1) => {
    const p = new Path2D(d)
    if (fill) {c.fillStyle=fill; c.fill(p)}
    if (stroke) {c.strokeStyle=stroke; c.lineWidth=width; c.stroke(p)}
  }
  const oval = (c,x,y,rx,ry,color,angle=0) => {
    c.beginPath(); c.ellipse(x,y,rx,ry,angle,0,2*Math.PI)
    c.fillStyle=color; c.fill()
  }
  const at = (c,x,y,rotation,fn) => {
    c.save(); c.translate(x,y); c.rotate(rotation); fn(); c.restore()
  }
  const star = (c,x,y,r,color) => at(c,x,y,0,()=>{
    c.scale(r,r)
    path(c,'M0 -1 Q.1 -.1 .8 0 Q.1 .1 0 1 Q-.1 .1 -.8 0 Q-.1 -.1 0 -1',color)
  })

  if (paper) {
    const blue='#164baf', navy='#0b336f', coral='#ed572e', sky='#bce1f7'
    shape('sky','天蓝圆底',919,67,741,741,sky,'ellipse')
    await image('clouds','云与星光',814,82,917,500,c=>{
      for (const [x,y,s] of [[146,193,1],[646,90,0.75]]) at(c,x,y,0,()=>{
        c.scale(s,s)
        path(c,'M-111 29 C-121 5 -99 -24 -66 -23 C-59 -75 18 -95 47 -41 Q65 -46 82 -20 Q125 -21 121 29 Z','#fffdf5')
      })
      for (const [x,y,s] of [[83,360,35],[855,186,29],[204,60,21],[761,250,17]]) star(c,x,y,s,blue)
      for (const [x,y] of [[41,312],[782,197],[878,231],[240,87]]) oval(c,x,y,6,6,coral)
    })
    await image('surf','双层水纹',0,686,1800,214,c=>{
      path(c,'M0 148 Q295 90 569 126 T1140 71 Q1430 -21 1800 34 V214 H0Z','#77b8ee')
      path(c,'M0 169 Q260 137 610 168 T1240 121 Q1550 26 1800 61 V214 H0Z',blue)
      for (let j=0;j<4;j++) path(c,'M0 '+(186+11*j)+' q250 -32 610 0 t630 -47 q315 -94 560 -60',null,'#5486dc',2)
    })
    await image('roll','卷纸与纸带',785,232,927,576,c=>{
      oval(c,509,497,383,57,'#316dc1')
      oval(c,475,484,316,46,'#204d9a')
      // The curved side, top opening and loose sheet belong to the same roll.
      const grad=c.createLinearGradient(215,0,818,0)
      ;['#d4e1ee','#ffffff','#fffdf7','#e3ecef','#acc6e4'].forEach((v,i)=>grad.addColorStop(i/4,v))
      path(c,'M215 119 H818 V398 C818 538 215 538 215 398Z',grad,navy,5)
      path(c,'M215 288 C215 417 818 417 818 288',null,'#a9bfd9',2.5)
      for(let j=0;j<5;j++) for(let i=0;i<14;i++) {
        const t=.23+.20*i
        const x=517-301*Math.cos(t),y=149+j*50+102*Math.sin(t)
        at(c,x,y,0,()=>{
          c.scale(Math.sin(t),1)
          path(c,'M-12 0 Q0 0 0 -12 Q0 0 12 0 Q0 0 0 12 Q0 0 -12 0','#cadbe9')
        })
      }
      path(c,'M227 135 Q254 191 429 211 C383 275 421 423 334 510 Q306 544 243 551 L19 518 Q132 496 156 345 Q177 171 227 135Z','#fff',navy,5)
      c.setLineDash([8,9])
      path(c,'M143 401 L366 434',null,'#6c8cb1',3)
      c.setLineDash([])
      path(c,'M104 486 Q146 445 160 339 Q196 185 225 173',null,'#dbe9f8',6)
      path(c,'M222 549 Q326 531 352 471 Q329 537 243 551Z','#b8d1ed')
      oval(c,517,119,304,105,navy)
      oval(c,517,119,299,100,'#fff')
      for(let r=287;r>=109;r-=12) {
        c.beginPath();c.ellipse(517,119,r,r*.32,0,0,Math.PI*2)
        c.strokeStyle='#d4e4ed';c.lineWidth=1.8;c.stroke()
      }
      oval(c,517,119,105,35,navy)
      oval(c,517,119,97,29,'#b86c34')
      oval(c,517,125,94,23,'#eaa76e')
    },'product')
    await image('bird','橘色小鸟',1171,59,258,216,c=>{
      path(c,'M124 148 L122 186 L102 191 M154 148 L157 187 L138 192',null,navy,6)
      path(c,'M14 91 Q34 140 77 145 Q178 191 203 87 Q224 36 167 29 Q125 21 113 60 Q97 112 14 91Z',coral,navy,4)
      path(c,'M208 57 L240 74 L206 81Z','#f6ae2d',navy,4)
      path(c,'M59 115 Q112 36 148 94 Q152 141 59 115Z','#ffb032',navy,4)
      oval(c,180,59,6,6,navy)
      path(c,'M123 40 L115 25 M131 34 L129 15',null,navy,4)
    })
    shape('dot','强调圆点',124,208,25,25,coral,'ellipse')
    text('english','英文品类',174,232,579,'BATH TISSUE',36,blue,'SansSC-Bold',185)
    text('title','产品名称',110,429,678,'绵柔卷纸',155,navy,'SansSC-Heavy')
    shape('line','规格分隔线',123,490,604,4,blue)
    text('spec','层数',119,610,220,'3 层',78,coral,'SansSC-Bold')
    shape('divider','规格分栏',298,548,3,67,blue)
    text('pack','包装数量',352,610,380,'12 卷装',78,navy)
  } else {
    const cream='#fff2d1', yellow='#ffbe50', leaf='#48a884', lime='#a8c967', dark='#123f38'
    const coral='#f16248', peach='#ffc2aa'
    function branch(c,x,y,ang,length,color) {
      at(c,x,y,ang,()=>{
        c.scale(length/300,length/300)
        path(c,'M0 0 Q-50 -100 0 -290',null,color,4)
        for(let i=0;i<7;i++) {
          const dir=i%2===0 ? 1 : -1
          at(c,-22+i*2,-47-i*33,dir*.72,()=>{
            c.scale(dir*(1-i*.067),1-i*.065)
            path(c,'M0 0 Q-52 -55 -5 -118 Q52 -61 0 0',color)
            path(c,'M0 -4 Q-11 -52 -5 -98',null,dark,2.5)
          })
        }
      })
    }
    function flower(c,x,y,r,color,center,n,angle) {
      at(c,x,y,angle,()=>{
        c.scale(r/100,r/100)
        for(let i=0;i<n;i++) at(c,0,0,2*Math.PI*i/n,()=>{
          c.scale(9/n,1)
          path(c,'M0 0 C-22 -17 -51 -94 -14 -97 Q-9 -108 0 -96 Q23 -106 28 -83 Q34 -45 0 0',color)
          path(c,'M0 -20 L0 -70 M-6 -31 L-13 -61',null,'#123f3838',1.3)
        })
        oval(c,0,0,26,26,center)
        for(let i=0;i<15;i++) at(c,0,0,Math.PI*2*i/15,()=>{
          path(c,'M0 -15 L0 -33',null,yellow,1.3)
          oval(c,0,-33,2.8,2.8,yellow)
        })
        oval(c,0,0,10,10,yellow)
      })
    }
    const bouquet = (c,idx) => {
      const palettes = idx ? [coral,cream,peach,yellow] : [peach,yellow,cream,coral]
      for(const [x,y,a,size,color] of [
        [92,200,1.52,553,leaf],[338,190,1.3,385,lime],[164,350,3.31,317,leaf],
        [73,488,3.12,217,lime],[480,104,1.81,450,leaf],[876,118,1.58,340,lime],
        [1151,5,3.09,505,leaf],[1071,193,2.53,284,lime],[15,370,.33,336,lime]
      ]) branch(c,x,y,a,size,color)
      flower(c,203,198,166,palettes[0],dark,9,-.17)
      flower(c,407,95,88,palettes[1],dark,7,.1)
      flower(c,69,389,85,palettes[1],dark,7,.5)
      flower(c,972,133,114,palettes[2],dark,12,.13)
      flower(c,1146,309,73,palettes[3],dark,8,-.2)
      flower(c,620,55,51,palettes[3],dark,6,0)
      for(const [x,y,r] of [[65,491,20],[513,253,15],[92,66,21],[773,209,26],[1026,389,22],[662,296,13]]) star(c,x,y,r,yellow)
    }
    await image('spring','左上花枝',0,0,1200,840,c=>bouquet(c,0))
    await image('autumn','右下花枝',0,360,1200,840,c=>at(c,1200,840,Math.PI,()=>bouquet(c,1)))
    shape('left','左金线',354,414,152,2,yellow)
    shape('right','右金线',694,414,152,2,yellow)
    shape('pollen','花心',585,400,30,30,yellow,'ellipse')
    shape('left-seed','左花籽',546,410,10,10,yellow,'ellipse')
    shape('right-seed','右花籽',644,410,10,10,yellow,'ellipse')
    text('title','礼盒名称',278,645,675,'春日花礼',147,cream,'SerifSC-Bold',120)
    text('english','英文副题',384,763,543,'SPRING BLOOM',39,yellow,'SerifSC-SemiBold',264)
  }
  const preview = A.renderAssembly(doc,bitmaps)
  if (preview.issues.length) throw new Error(preview.issues.join(', '))
  const canvas = document.createElement('canvas')
  canvas.width = doc.width
  canvas.height = doc.height
  canvas.getContext('2d').putImageData(new ImageData(preview.preview.data,doc.width,doc.height),0,0)
  images['reference.png'] = canvas.toDataURL().split(',')[1]
  return {scene:{document:A.validateAssembly(doc),assets}, images}
}
