// Run against the same Vite modules as the workbench, with synthetic artwork only.
export async function checkPreflight(page,modules){
  await page.evaluate(async({assembly})=>{
    const A=await import(assembly),O=await import('/output.ts'),C=await import('/compose.ts')
    const base={...A.blankAssembly(),width:200,height:200,widthMm:20.32,heightMm:20.32}
    const G=await import(assembly.replace('assembly.ts','textPreview.ts'))
    const testing={...A.blankAssembly().layers[1],text:'12 卷',x:10,y:45,size:30}
    const proof={left:5,top:6,width:12,height:2,rgba:new Uint8ClampedArray(12*2*4).fill(112)}
    const held=G.captureText(base,[{layer:testing,raster:proof}])
    const drift={...proof,rgba:proof.rgba.slice()}
    drift.rgba[0]+=1
    drift.rgba[5]+=3
    const use=(doc=base,l=testing,r=drift)=>G.reconcileText(doc,l,r,held)===proof
    if(!use())throw Error('同版两处边缘舍入变化应使用当前预览')
    for(const change of [{text:'10 卷'},{x:11},{y:46},{tracking:60},{size:27},{visible:false},
        {font:'SourceHanSansSC-Regular'},{color:'#ffffff'},{id:'different'}]){
      if(use(base,{...testing,...change}))throw Error('文字字段改变后误用了旧像素')
    }
    if(use({...base,width:201})||use(base,testing,{...drift,left:6}))throw Error('新画布或边界不能沿用旧像素')
    drift.rgba[5]+=3
    if(use())throw Error('较大通道差异应保留重新渲染的结果')
    drift.rgba.set(proof.rgba)
    proof.rgba.set([255,1,0,1])
    drift.rgba.set([0,1,0,1])
    if(!use())throw Error('低透明度的非预乘差异应按实际合成效果比较')
    drift.rgba[3]=4
    if(use())throw Error('透明度变化不能仅检查黑底效果')
    proof.rgba.set([100,0,0,255])
    drift.rgba.set([101,0,0,255])
    if(use())throw Error('实色变化必须保留')
    proof.rgba.fill(112)
    drift.rgba.fill(113)
    if(use())throw Error('广泛变化不能当作少量边缘舍入')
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
    const cover=(id,x,w)=>({...rect(x,w),id,y:20,height:160,fill:'#ffffff'})
    const under=(...layers)=>({...fresh,document:{...fresh.document,layers:[...fresh.document.layers,...layers]}})
    const covered=s=>warnings(s).includes('完全遮挡')
    const all=cover('all',20,160),left=cover('left',20,80),right=cover('right',100,80)
    const blocked=under(left,right)
    if(!covered(under(all))||!covered(blocked)||warnings(blocked).includes('没有可见像素'))
      throw Error('必须区分原件越界与上层合并遮挡')
    for(const scene of [under({...all,visible:false}),under({...all,shape:'ellipse'}),under({...all,width:159}),
        under(left,{...right,x:101}),place({x:210})]){
      if(covered(scene))throw Error('隐藏、留缝、圆外透明和越界不应误报遮挡')
    }
    const stacked=under({...fresh.document.layers[0],id:'front',name:'front'})
    const result=O.audit(stacked,O.blankPrint)
    if(result.warnings.filter(s=>s.includes('完全遮挡')).length!==1||result.warnings.some(s=>s.startsWith('front ·')&&s.includes('完全遮挡')))throw Error('前后两层正式原件必须按顺序检查')
    const translucent=under({...fresh.document.layers[0],id:'glass',sourceRule:'generate',assetId:'glass'})
    const alpha=fresh.assets[red.id].image.data.slice()
    for(let i=3;i<alpha.length;i+=4)alpha[i]=254
    translucent.assets={...fresh.assets,glass:{...red,id:'glass',image:{...red.image,data:alpha}}}
    if(covered(translucent))throw Error('半透明上层不能算完全遮挡')
    const exported=await O.makeOutput({...blocked,direction:{layoutReady:true}},O.blankPrint)
    const report=JSON.parse(new TextDecoder().decode(exported.bundle['preflight.json']))
    if(report.productionApproved||!report.warnings.some(s=>s.includes('完全遮挡'))||report.originals[0].status!=='fully-covered')
      throw Error('导出报告须提示被上层完全覆盖的原件')
    for(const side of [180,200,220,240,270,300,400]){
      for(let x=1;x<100;x++){
        const [a,b]=A.fitToReference(scene(rect(x,62),rect(x+62,20)).document,{width:side,height:side}).layers
        if(a.x+a.width!==b.x||a.y+a.height!==b.y)throw Error('相邻图形重排后出现缝隙或重叠')
      }
    }
    const strips=(edges,vertical=false)=>{
      const layers=edges.slice(1).map((end,i)=>({...rect(edges[i],end-edges[i]),
        ...(vertical?{x:0,width:200}:{y:0,height:200})}))
      return {assets:{},document:{...base,widthMm:12.7,heightMm:12.7,layers:layers.reverse()}}
    }
    for(const vertical of [false,true]){
      const pos=vertical?'y':'x',size=vertical?'height':'width'
      for(let i=1;i<199;i++){
        const input=strips([0,i,i+1,200],vertical)
        const result=O.layout300(input).document.layers.slice().reverse()
        let end=0
        for(const l of result){
          if(l[pos]!==end||l[size]<1)throw Error('窄条缩小后出现重叠或空隙 '+pos+'='+i)
          end+=l[size]
        }
        if(end!==150)throw Error('连续色块外沿改变')
      }
    }
    const narrow=strips([0,2,3,200])
    const box=O.layout300(narrow).document.layers.slice().reverse()
    if(box.map(l=>l.x).join()!=='0,2,3'||box.map(l=>l.width).join()!=='2,1,147')
      throw Error('共享边界应给中间色条留出 1 px')
    const packed=strips([0,1,2,3,4,5])
    let message=''
    try{O.layout300(packed)}catch(e){message=e.message}
    if(!message.includes('相邻色块')||packed.document.width!==200)throw Error('像素不足须提示并保留原稿')
    const reference=A.fitToReference(packed.document,{width:150,height:150})
    if(reference.width!==150)throw Error('印刷约束不应阻断规划导入')
    const offPage=strips([0,1,2,3,4,5])
    for(const l of offPage.document.layers)l.y=220
    if(O.layout300(offPage).document.width!==150)throw Error('移出净画布的色条不应阻止重排')
    const free=strips([0,2,3,200])
    free.document.layers[0].y=20
    if(O.layout300(free).document.layers[0].x!==2)throw Error('别行的图形不能跟着色条移动')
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
    // A layer can carry hue after a role round trip. Test the actual saved export.
    for(const [style,hue,expected] of [['frame',120,'#4db493'],['seal',-120,'#934db4'],['left',0,'#b4934d'],['right',120,'#4db493']]){
      const deco=await C.decorate(scene(art),art,style,'#b4934d')
      Object.assign(deco.document.layers[0],{height:150,hue})
      const reopened=await A.unpackAssemblyProject(await A.packAssemblyProject(deco.document,deco.assets,null))
      const {bundle}=await O.makeOutput({...reopened,direction:{layoutReady:true}},O.blankPrint)
      const svg=new TextDecoder().decode(bundle['geometry.svg'])
      if(!svg.includes('stroke="'+expected+'"'))throw Error(style+' SVG 描边色未跟随色相 '+hue)
      if(reopened.document.layers[0].source!=='本地矢量 v1 '+style+' #b4934d')throw Error('源色不应被改写')
      const im=new Image()
      im.src='data:image/svg+xml,'+encodeURIComponent(svg)
      await im.decode()
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=200
      const ctx=canvas.getContext('2d')
      ctx.fillStyle='white';ctx.fillRect(0,0,200,200);ctx.drawImage(im,0,0)
      const vector=ctx.getImageData(0,0,200,200).data
      const raster=O.render(reopened).preview.data
      if(!raster.some(v=>v!==255)||raster.some((v,i)=>Math.abs(vector[i]-v)>1))
        throw Error(style+' 栅格与 SVG 的实际像素不一致')
    }
    const label={...base.layers[1],x:10,y:199,text:'gypq',size:40,width:180}
    if(!warnings(scene(label)).includes('裁切')||warnings(scene({...label,y:150})).includes('裁切'))
      throw Error('预检须区分字尾裁切和正常基线')
    if(!warnings(scene({...label,y:149,text:'A\ngypq',leading:50,tracking:40})).includes('裁切'))
      throw Error('带字距的多行文字也需检查字尾')
    const spec=(id,text,visible=true)=>({...label,id,name:id,y:60,size:16,text,visible})
    const qty=(...ls)=>warnings(scene(...ls)).includes('卷数不一致')
    const ten=spec('cn','10 卷装'),twelve=spec('en','12 ROLLS')
    if(!qty(ten,twelve)||qty(ten,{...twelve,visible:false})||qty(ten,spec('en','１０ ROLLS / 4 PLY')))
      throw Error('中英文卷数冲突、隐藏层与全角数字须区分')
    if(qty(ten,spec('sku','SKU-12 / 6包 × 90抽 / 3层'))||qty(ten,spec('id','A-12 ROLLS')))
      throw Error('货号、层数、外包数和每包抽数不能当作卷数')
    const n=spec('n','12'),unit={...spec('unit','卷'),x:31}
    if(!qty(ten,n,unit)||qty(ten,n,{...unit,x:140}))throw Error('分开的数字和单位仅在相邻时识别')
    const other=warnings(scene(spec('front','6包 × 90抽 3层'),spec('back','8 PACKS / 80 PULLS / 4-PLY')))
    for(const term of ['包数','抽数','层数'])if(!other.includes(term+'不一致'))throw Error('未发现'+term+'冲突')
    const wide=await png(600,30)
    const {compareReceipt,checkRequest}=await import('/revision.ts')
    const file=()=>new File([exported.bundle['preflight.json']],'preflight.json')
    if((await compareReceipt(file(),blocked)).changes.length)throw Error('相同版面不应提示变化')
    const moved=under(right,{...left,x:21,visible:false})
    const edits=(await compareReceipt(file(),moved)).changes
    if(!edits.some(s=>s.includes('相对顺序'))||!edits.some(s=>s.includes('位置')&&s.includes('隐藏')))
      throw Error('需报告顺序、移动和隐藏')
    const swapped={...blocked,assets:{...blocked.assets,[red.id]:{...red,blob:wide.blob}}}
    if(!(await compareReceipt(file(),swapped)).changes.some(s=>s.includes('素材文件内容改变')))
      throw Error('同一素材 ID 下仍要比对原件内容')
    const prefix='纸品测试'.repeat(12)
    const oldText={...A.blankAssembly().layers[1],text:prefix+'12 卷'}
    const priorText=new File([JSON.stringify({export:{...report.export,document:scene(oldText).document,sources:[]}})],'preflight.json')
    const updated={...oldText,text:prefix+'10 卷'}
    const onlyText=await compareReceipt(priorText,scene(updated))
    const lines=onlyText.changes
    if(!checkRequest(onlyText,updated.id,updated.text).ok)throw Error('指定层应只允许完整匹配的新文案')
    for(const wrong of ['','10 卷',updated.text+' ',prefix+'16 卷']){
      if(checkRequest(onlyText,updated.id,wrong).allowed!==-1)throw Error('不允许自动接受空白、截断或错误数字')
    }
    const same=await compareReceipt(priorText,scene(oldText))
    if(checkRequest(same,updated.id,oldText.text).ok)throw Error('未改文字不得作为完成改字')
    for(const tweak of [{x:updated.x+1},{tracking:37},{visible:false},{id:'other'}]){
      const extra=await compareReceipt(priorText,scene({...updated,...tweak}))
      if(checkRequest(extra,updated.id,updated.text).ok)throw Error('改变位置、字距、显隐或 ID 不能算只改字')
    }
    if(!lines[0]?.includes('12 卷')||!lines[0]?.includes('10 卷'))throw Error('长文案须显示实际改动处')
    const malformed=new File(['{"export":{"sources":[]}}'],'bad.json')
    if(!await compareReceipt(malformed,blocked).then(()=>false,()=>true))throw Error('拒绝格式异常的预检单')
    const density=(height,role='artwork')=>{
      const s=C.attach(scene({...mark,role,height,y:100-height/2}),mark.id,wide)
      return O.audit(s,O.blankPrint).assets[0].minPpi
    }
    for(const ppi of [density(8),density(160),density(160,'background')]){
      if(Math.abs(ppi-937.5)>.001)throw Error('有效分辨率应按实际落版尺寸计算')
    }
  },modules)
  console.log('PASS 预览文字舍入、重新渲染与旧字形失效')
  console.log('PASS 四类纸品数量、分层单位、隐藏与中英文冲突')
  console.log('PASS 396 组横竖窄色块缩小，像素不足时保留原稿')
  console.log('PASS 原件透明区、完全遮挡、半透明上层和导出状态')
  console.log('PASS 本地装饰重开后共用描边色，核对 SVG 与合成像素')
  console.log('PASS 字形裁切、多行字距和落版分辨率')
  console.log('PASS 相邻色块重排和金线框变形')
  console.log('PASS 正式原件替换、色相和净画布可见性')
}
