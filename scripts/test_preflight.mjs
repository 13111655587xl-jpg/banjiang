// Run against the same Vite modules as the workbench, with synthetic artwork only.
export async function checkPreflight(page,modules){
  await page.evaluate(async({assembly})=>{
    const A=await import(assembly),O=await import('/output.ts'),C=await import('/compose.ts')
    const base={...A.blankAssembly(),width:200,height:200,widthMm:20.32,heightMm:20.32}
    const scene=(...layers)=>({document:{...base,layers},assets:{}})
    const warnings=s=>O.audit(s,O.blankPrint).warnings.join(' / ')
    const png=async(w,h)=>{
      const c=document.createElement('canvas')
      c.width=w;c.height=h
      const ctx=c.getContext('2d')
      ctx.fillStyle='red';ctx.fillRect(0,0,w,h)
      return A.makeAssemblyAsset(await new Promise(resolve=>c.toBlob(resolve)),'red.png','操作者导入')
    }
    const mark={...base.layers[0],role:'artwork',sourceRule:'original',hue:120,x:20,y:20,width:160,height:160}
    const red=await png(160,160)
    const place=changes=>C.attach(scene({...mark,...changes}),mark.id,red)
    const fresh=place({})
    const reloaded=await A.unpackAssemblyProject(await A.packAssemblyProject(fresh.document,fresh.assets,null))
    const preview=O.render(reloaded).preview.data
    if(preview[(100*200+100)*4]!==255||warnings(reloaded).includes('色相'))throw Error('新原件继承了旧色相')
    if(place({sourceRule:'generate'}).document.layers[0].hue!==120)throw Error('普通装饰的色相不应重置')
    reloaded.document.layers[0].hue=120
    if(!warnings(reloaded).includes('色相'))throw Error('需提示主动调整的原件色相')
    if(!warnings(place({x:200})).includes('没有可见像素')||warnings(place({x:199})).includes('没有可见像素'))
      throw Error('原件完全越界与仅剩一列必须区分')
    const banner=C.attach(scene({...mark,y:-100}),mark.id,await png(160,8))
    if(!warnings(banner).includes('没有可见像素'))throw Error('空白边不能代替原件')
  },modules)
  console.log('PASS 正式原件替换、色相和净画布可见性')
}
