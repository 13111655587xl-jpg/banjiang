import assert from 'node:assert/strict'
import {join} from 'node:path'

export async function checkReveal(page,out) {
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  await click('试一试 · 拆层缺口')
  const panel=page.getByRole('dialog',{name:/移开看后景/})
  const read=()=>panel.locator('.readout').innerText()
  assert.match(await read(),/整图差异 0 像素/)
  await click('隐藏前景')
  assert.match(await read(),/完全新露出 1600 像素/)
  assert.match(await read(),/新露出区域差异 800 像素.*30, 40.*70, 60/)
  await page.screenshot({path:join(out,'后景检查.png')})
  await page.getByLabel('标出新露出区域的差异').uncheck()
  await click('右移 20 px')
  assert.match(await read(),/新露出区域差异 400 像素.*30, 40.*50, 60/)
  await page.keyboard.press('Escape')
  await panel.waitFor({state:'detached'})

  const samples=await page.evaluate(async()=>{
    const R=await import('/reveal.ts')
    const O=await import('/output.ts')
    const a=await R.demoScene(false),b=await R.demoScene(true)
    const project=s=>O.pack({...s,direction:{brief:'',phase:'brief',layoutReady:true,image:null}})
    const base=await project(b)
    const prep=s=>R.prepareInspection(s,'square')
    const ref=prep(a),test=prep(b)
    const cases=[['original',0,null],['hidden',800,800],['right',400,400]]
    for(const [mode,total,changed] of cases){
      const r=R.inspectReveal(test,mode,ref)
      if(r.total!==total||r.changed!==changed)throw Error('隐藏或移动后的差异计数不符')
    }
    const cover={kind:'shape',id:'top',name:'遮挡',shape:'rect',role:'shape',visible:true,
      x:30,y:30,width:40,height:40,fill:'#ffffff'}
    const top=s=>prep({...s,document:{...s.document,layers:[...s.document.layers,cover]}})
    const blank=R.inspectReveal(top(b),'hidden',top(a))
    if(blank.area||blank.changed!==null)throw Error('全遮挡不能判为通过')
    if(R.inspectReveal(test,'hidden').changed!==null)throw Error('无参照不能假设正确')
    const semi=prep(a)
    const r=semi.target.raster
    r.rgba=r.rgba.slice()
    r.rgba[((40-r.top)*r.width+31-r.left)*4+3]=254
    const edge=R.inspectReveal(semi,'hidden')
    if(edge.area!==1599||edge.partial!==1)throw Error('半透明边缘不能计入全遮挡')
    const wrong=await R.demoScene(false)
    wrong.document.layers[1].x=1
    const unrelated=await R.demoScene(false)
    unrelated.document.width+=1
    for(const x of [prep(wrong),top(a),prep(unrelated)]){
      let failed=false
      try{R.inspectReveal(test,'hidden',x)}catch{failed=true}
      if(!failed)throw Error('错位、错画布或不同上层不能直接比较')
    }
    if(base!==await project(b))throw Error('检查改动了原稿')
    return [await project(a),base,await project(wrong)]
  })
  const project=i=>({name:'test.banjiang.json',mimeType:'application/json',buffer:Buffer.from(samples[i])})
  await page.getByLabel('打开工程').setInputFiles(project(1))
  await click('前景方块')
  const saved=async()=>page.locator('main .stage canvas').last().evaluate(c=>c.toDataURL())
  const before=await saved()
  await click('移开看后景')
  assert.match(await read(),/无分层对照/)
  const choose=i=>panel.getByLabel('载入对照工程').setInputFiles(project(i))
  await choose(0)
  await panel.getByText(/新露出区域差异 800/).waitFor()
  await click('右移 20 px')
  assert.match(await read(),/新露出区域差异 400/)
  await choose(2)
  await panel.getByRole('alert').waitFor()
  assert.match(await read(),/无分层对照/)
  await click('关闭检查')
  assert.equal(await saved(),before)
  assert.equal(await page.getByLabel('横坐标',{exact:true}).inputValue(),'0')
  assert.equal(await page.getByLabel('前景方块 显隐').isChecked(),true)
  await click('新建')
  console.log('PASS 后景预览原位 0、隐藏 800、右移 400，半透明、错稿、无参照与原稿保护')
}
