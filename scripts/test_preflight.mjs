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
    const rect=(x,w)=>({id:'r'+x,name:'rect',kind:'shape',role:'shape',shape:'rect',fill:'#ff0000',
      x,y:x,width:w,height:w,visible:true})
    for(const side of [180,200,220,240,270,300,400]){
      for(let x=1;x<100;x++){
        const [a,b]=A.fitToReference(scene(rect(x,62),rect(x+62,20)).document,{width:side,height:side}).layers
        if(a.x+a.width!==b.x||a.y+a.height!==b.y)throw Error('相邻图形重排后出现缝隙或重叠')
      }
    }
    const sheet=scene(...[rect(0,42),rect(42,62),rect(104,96)].map(r=>({...r,y:0,height:200})))
    const pixels=O.render(O.layout300(sheet)).preview.data
    if(pixels.some((v,i)=>i%4===1&&v!==0))throw Error('重排后露出白底')
    const art={...mark,sourceRule:'generate',width:132,height:68}
    const frame=await C.decorate(scene(art),art,'frame','#ff0000')
    for(const height of [68,150]){
      frame.document.layers[0].height=height
      const opened=await A.unpackAssemblyProject(await A.packAssemblyProject(frame.document,frame.assets,null))
      const raster=O.render(opened).layers[1].raster
      if(Math.abs(raster.height-height)>3||Math.abs(raster.top-20)>1)throw Error('金线框尺寸未随 SVG 更新')
    }
    const label={...base.layers[1],x:10,y:199,text:'gypq',size:40,width:180}
    if(!warnings(scene(label)).includes('裁切')||warnings(scene({...label,y:150})).includes('裁切'))
      throw Error('预检须区分字尾裁切和正常基线')
    if(!warnings(scene({...label,y:149,text:'A\ngypq',leading:50,tracking:40})).includes('裁切'))
      throw Error('带字距的多行文字也需检查字尾')
    const wide=await png(600,30)
    const density=(height,role='artwork')=>{
      const s=C.attach(scene({...mark,role,height,y:100-height/2}),mark.id,wide)
      return O.audit(s,O.blankPrint).assets[0].minPpi
    }
    for(const ppi of [density(8),density(160),density(160,'background')]){
      if(Math.abs(ppi-937.5)>.001)throw Error('有效分辨率应按实际落版尺寸计算')
    }
  },modules)
  console.log('PASS 字形裁切、多行字距和落版分辨率')
  console.log('PASS 相邻色块重排和金线框变形')
  console.log('PASS 正式原件替换、色相和净画布可见性')
}
