import {useEffect,useMemo,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {alignToProof,blankAssembly,loadAssemblyDemo,makeAssemblyAsset,unpackAssemblyProject,validateAssembly,validateDirection} from '../src/bj/assembly'
import {assemblyFonts,canvasForMm,packagingPresets,splitSizes,type SplitSize,type AssemblyLayer as Layer} from '../src/bj/assemblyTypes'
import {loadDraft,saveDraft} from '../src/bj/assemblyStorage'
import {directionProof} from '../src/bj/directionProof'
import {exportFile,isDesktop,revealExport,verifyPsd} from '../src/bj/backend'
import {loadImg,type Img} from '../src/bj/imaging'
import {attach,decorate,dedupe,difference,eligible,registerLayer,uid,type Candidate} from './compose'
import {motifs,ornament,type Motif} from './ornament'
import {adoptPlan,cancel,generate,modelRatio,padProof,plan,proofScene,split,status,type Engine,type Job,type Status} from './engine'
import {audit,blankPrint,deliver,fitType,layout300,pack,render,type Project} from './output'
import {compareReceipt,checkRequest,type Revision} from './revision'
import {captureText} from '../src/bj/textPreview'
import {inspectOriginals} from '../src/bj/originalVisibility'
import {Clock,Num,Pick,Preview,PrintPanel} from './tools'
import {openCheck,revealDemo,RevealDialog,type RevealSession} from './RevealDialog'
import './pilot.css'

function fresh():Project{
  return {document:{...blankAssembly(),layers:[]},assets:{},direction:{phase:'brief',layoutReady:false,brief:'',image:null}}
}
const str=(e:unknown)=>e instanceof Error?e.message:String(e)
const images='.png,.jpg,.jpeg,.webp'
const tabs=['定方向','做细节','印前与导出']
function App(){
 const [project,setProject]=useState(fresh), [candidate,setCandidate]=useState<Candidate>()
 const [revision,review]=useState<Revision & {id:string;expected:string}>()
 const verdict=revision?.id?checkRequest(revision,revision.id,revision.expected):undefined
 const [inspection,inspect]=useState<RevealSession>()
 const [notice,tell]=useState('从包装需求开始，或导入一张已确认的包装正面。')
 const [step,go]=useState(0),[selected,select]=useState(''),[engine,choose]=useState<Engine>('codex')
 const [statusMap,ready]=useState<Partial<Record<Engine,Status>>>({})
 const [proof,setProof]=useState<Img>(), [redact,mark]=useState(false),[checked,consent]=useState(false)
 const [print,settings]=useState(blankPrint)
 const [splitSize,setSplitSize]=useState<SplitSize>('1K')
 const [last,exported]=useState<Awaited<ReturnType<typeof deliver>>>()
 const [busy,working]=useState(''),[job,track]=useState<Job>(), [restore,resume]=useState(false)
 const pending=useRef<Job|undefined>(undefined),mounted=useRef(true)
 const [undo,backup]=useState<Project>(),[original,raw]=useState<Candidate>()
 const [comparing,compare]=useState(true)
 const [lineColor,ink]=useState('#b4934d')
 const p=candidate??project,d=p.document,dir=project.direction
 const layer=d.layers.find(l=>l.id===selected)
 const generated=d.layers.filter(eligible)
 const {image,originals,textPreview}=useMemo(()=>{
   if(!dir.layoutReady)return {image:null,originals:[],textPreview:undefined}
   const {preview,layers}=render(p)
   return {image:preview,originals:inspectOriginals(d,layers),textPreview:captureText(d,layers)}
 },[p,dir.layoutReady])
 const check=useMemo(()=>audit(p,print,originals),[p,print,originals])
 const selectedAsset=check.assets.find(a=>a.id===selected)
 const metric=useMemo(()=>candidate&&proof&&image?difference(candidate,proof,image):null,[candidate,proof,image])
 const connected=statusMap[engine]?.configured
 const cloud=checked&&!!proof&&proof.width===d.width&&proof.height===d.height
 const suggest=!!candidate
 const refresh=()=>{
   for(const e of ['codex','gemini'] as const)status(e).then(x=>ready(m=>({...m,[e]:x}))).catch(err=>ready(m=>({...m,[e]:{configured:false,engine:e,detail:str(err)}})))
 }
 useEffect(()=>{mounted.current=true;refresh();void loadDraft().then(x=>resume(!!x)).catch(e=>tell(str(e)));return()=>{mounted.current=false}},[])
 useEffect(()=>{let live=true;setProof(undefined);consent(false);mark(false)
   if(dir.image)loadImg(dir.image,6000).then(x=>{if(live)setProof(x)}).catch(e=>tell(str(e)))
   return()=>{live=false}
 },[dir.image])
 useEffect(()=>{
   if(!dir.image&&!dir.brief&&!project.document.layers.length)return
   if((window as Window & {__pilotSmoke?:boolean}).__pilotSmoke)return
   const t=setTimeout(()=>{const a=Object.values(project.assets).map(({blob,name,source,id})=>({blob,name,source,id}))
     void saveDraft(project.document,a,null,!dir.image&&dir.layoutReady?undefined:dir).then(()=>resume(true)).catch(e=>tell('本地草稿未保存 · '+str(e)))},500)
   return()=>clearTimeout(t)
 },[project])
 function change(next:Project,remember=true){
   try{const doc=validateAssembly(next.document)
     const old=project.document
     if(next.direction.image!==dir.image||next.direction.layoutReady!==dir.layoutReady||
        doc.width!==old.width||doc.height!==old.height||doc.widthMm!==old.widthMm||doc.heightMm!==old.heightMm)
       settings(blankPrint)
     consent(false);backup(remember?project:undefined)
     review(undefined)
     setProject({...next,document:doc});setCandidate(undefined);raw(undefined);exported(undefined)
   }catch(e){tell(str(e))}
 }
 function reset(next:Project){
   setSplitSize('1K')
   change(next,false);settings(blankPrint);select(next.document.layers.at(-1)?.id||'');go(next.direction.layoutReady?1:0)
   tell(next.direction.layoutReady?'已加载工程。请核准原件和排版。':'请核对正面，按需先遮挡敏感内容。')
 }
 function patch(changes:Partial<Layer>){
   if(!layer)return
   const doc={...d,layers:d.layers.map(l=>l.id===selected?{...l,...changes}:l)}
   try{
     validateAssembly(doc)
     if(candidate)setCandidate({...candidate,document:doc})
     else change({...project,document:doc})
   }catch(e){tell(str(e))}
 }
 function move(delta:number){
   const layers=d.layers.slice(),i=layers.findIndex(l=>l.id===selected),j=i+delta
   if(i<0||!layers[j])return
   ;[layers[i],layers[j]]=[layers[j],layers[i]]
   change({...project,document:{...d,layers}})
 }
 function add(kind:Layer['kind']){
   const l:Layer={id:uid(),name:kind==='text'?'新文字':kind==='shape'?'几何色块':'独立图片',x:Math.round(d.width*.1),y:Math.round(d.height*.3),width:Math.round(d.width*.4),height:Math.round(d.height*.15),visible:true,kind,role:kind==='image'?'artwork':kind}
   if(kind==='text')Object.assign(l,{text:'新文案',color:'#22493c',font:'SourceHanSansSC-Regular',size:Math.round(d.height*.06)})
   if(kind==='shape')Object.assign(l,{shape:'rect',fill:'#c4dbca'})
   if(kind==='image')Object.assign(l,{sourceRule:'generate',prompt:''})
   change({...project,document:{...d,layers:[...d.layers,l]}});select(l.id)
 }
 async function local(title:string,fn:()=>Promise<void>){
   if(busy)return
   working(title)
   try{await fn()}catch(e){tell(str(e))}finally{working('')}
 }
 async function remote(slot:string,title:string,fn:(job:Job)=>Promise<Project|Candidate>){
   if(busy||pending.current||!isDesktop())return
   consent(false);const item={runId:uid(),slot}
   pending.current=item;track(item);working(title);tell('完成前可以取消。本地取消无法撤回已提交的云端费用。')
   try{
     const next=await fn(item)
     if(pending.current!==item||!mounted.current)return
     if('ids' in next){setCandidate(next);raw(next);select(next.ids.at(-1)!);compare(true);tell('候选尚未写入工程。逐层检查位置、重影和前后遮挡。')}
     else {settings(blankPrint);change(next);if(slot==='plan'){go(1);select(next.document.layers.at(-1)?.id||'');tell('图层已规划。导入原件，或开始制作独立素材。')}else tell('方向稿已生成。请检查文字与敏感信息。')}
   }catch(e){if(pending.current===item)tell('任务未完成 · '+str(e))}
   finally{if(pending.current===item){pending.current=undefined;track(undefined);working('')}}
 }
 async function stop(){
   if(!job)return
   pending.current=undefined;track(undefined);working('正在取消')
   try{await cancel(job);tell('已停止等待，迟到结果不会覆盖工程。云端仍可能计费。')}
   catch(e){tell('仅停止接收结果，远端状态未知 · '+str(e))}finally{working('')}
 }
 function fileProof(file:File){
   void local('读取方向稿',async()=>reset(await proofScene(project,await directionProof(file))))
 }
 async function open(file:File){
   if(file.size>180000000)throw Error('工程文件过大')
   const res=await unpackAssemblyProject(await file.text())
   reset({...res,direction:res.direction??{phase:res.reference?'approved':'brief',brief:'',image:res.reference,layoutReady:true}})
 }
 async function demo(kind:'assembly-demo'|'direction-demo'){
   const a=await loadAssemblyDemo(kind)
   reset({...a,direction:{phase:'approved',layoutReady:true,brief:a.document.name,image:a.reference}})
 }
 function sizes(widthMm:number,heightMm:number){
   const dims=canvasForMm(widthMm,heightMm)
   change({...project,document:{...d,widthMm,heightMm,...(!dir.image&&!dir.layoutReady?{width:dims.width,height:dims.height}:{})}})
 }
 const dimensions=<div className="grid"><Num label="净宽 mm" min={10} max={2000} n={d.widthMm||0} on={v=>sizes(v,d.heightMm||Math.max(10,Math.round(v*d.height/d.width)))}/><Num label="净高 mm" min={10} max={2000} n={d.heightMm||0} on={v=>sizes(d.widthMm||Math.max(10,Math.round(v*d.width/d.height)),v)}/></div>
 async function save(){
   const bytes=new TextEncoder().encode(await pack(project))
   tell(await exportFile('工作台工程','设计-'+Date.now()+'.banjiang.json',bytes))
 }
 const checkCloud=<label className="consent"><input type="checkbox" checked={checked} onChange={e=>consent(e.target.checked)}/>已核对上传范围，图文已脱敏，保留品牌</label>
 const canEdit=!busy&&!candidate
 return <div className="app">
   {inspection&&<RevealDialog session={inspection} close={()=>inspect(undefined)}/>}
   <header>
     <div className="mark">版</div><b>版匠</b><span>包装工作台</span>
     <nav>{tabs.map((name,i)=><button key={name} className={i===step?'on':''} disabled={!!busy||suggest||(i>0&&!dir.layoutReady)} onClick={()=>go(i)}>{i+1}　{name}</button>)}</nav>
     <fieldset disabled={!canEdit} className="row">
       <button onClick={()=>reset(fresh())}>新建</button>
       <Pick label="打开工程" accept=".json" onPick={f=>local('打开工程',()=>open(f))}/>
       <button onClick={()=>local('保存工程',save)}>保存</button>
       <button disabled={!undo} onClick={()=>{if(undo){change(undo,false);go(undo.direction.layoutReady?1:0)}}}>撤销</button>
     </fieldset>
   </header>
   <div className="layout">
   <aside>
    <fieldset disabled={!canEdit}>
     <h3>图像引擎</h3>
     <select aria-label="图像引擎" value={engine} onChange={e=>{consent(false);setSplitSize('1K');choose(e.target.value as Engine)}}><option value="codex">Codex · 默认</option><option value="gemini">Nano Banana 3 · Vertex</option></select>
     <p className={connected?'ok':''}>{statusMap[engine]?.detail||'正在检测…'}</p>
     <div className="row"><small>规划 · Codex {statusMap.codex?.configured?'可用':'未就绪'}</small><button onClick={refresh}>刷新</button></div>
    </fieldset>
    <fieldset disabled={!!busy}>
    {step===0?<><h3>包装正面</h3>
     <select aria-label="包装规格" value="" onChange={e=>{const a=packagingPresets.find(x=>x.id===e.target.value);if(a)sizes(a.widthMm,a.heightMm)}}>
      <option value="">选用常用尺寸</option>{packagingPresets.map(x=><option key={x.id} value={x.id}>{x.short} mm</option>)}
     </select>
     {dimensions}
     {engine==='gemini'&&<small>2K 推荐画幅 {modelRatio(d)}，请在确认前核对净尺寸。</small>}
     <label>设计需求<textarea rows={6} maxLength={4000} placeholder="品类、品牌、文案、风格与留白要求" value={dir.brief} onChange={e=>{consent(false);change({...project,direction:{...dir,brief:e.target.value}})}}/></label>
     <button className="primary wide" disabled={!connected||!dir.brief.trim()||!checked} onClick={()=>remote('direction','正在绘制方向稿',j=>generate(project,engine,j))}>{engine==='gemini'?'生成 2K 方向稿':'生成方向稿'}</button>
     <Pick label="导入已有方向稿" accept={images+',.svg'} onPick={fileProof}/>
     <p>导入或生成新方向将新建版面，请先保存当前工程。</p>
    </>:<>
     <h3>图层 <small>{d.layers.length} 层 · 上方在前</small></h3>
     {!candidate&&step===1&&<div className="row">{(['image','text','shape'] as const).map((k,i)=><button key={k} onClick={()=>add(k)}>＋{['图片','文字','形状'][i]}</button>)}</div>}
     <div className="layers">{[...d.layers].reverse().map(l=><div key={l.id} className={selected===l.id?'chosen':''}>
      <input aria-label={l.name+' 显隐'} type="checkbox" checked={l.visible} disabled={step===2} onChange={e=>{
        const document={...d,layers:d.layers.map(a=>a.id===l.id?{...a,visible:e.target.checked}:a)}
        if(candidate)setCandidate({...candidate,document,hiddenCopies:candidate.hiddenCopies?.filter(id=>id!==l.id)})
        else change({...project,document})
      }}/>
      <button onClick={()=>select(l.id)}>{l.name}</button>
      <small>{l.kind==='text'?'字':l.kind==='shape'?'形':l.assetId?'已载':l.sourceRule==='original'?'原件':'待做'}</small>
     </div>)}</div>
    </>}
    </fieldset>
    <Clock notice={tell} remote={!!job}/>
   </aside>
   <main>
    <section className="canvasBar"><strong>{d.name}</strong><span>{d.width} × {d.height} px</span>
      {step>0&&proof&&<button onClick={()=>compare(!comparing)}>{comparing?'只看合成':'左右对照'}</button>}
    </section>
    <div className={'stage '+(step>0&&proof&&comparing?'pair':'')}>
     {proof&&(step===0||comparing)&&<section><small>{redact?'框选区域将被白色覆盖':'方向稿'}</small><Preview img={proof} mask={redact&&!busy?promise=>{consent(false);void local('遮挡敏感信息',async()=>{const b=await promise;change({...project,direction:{...dir,image:b,phase:'draft',layoutReady:false},assets:{},document:{...d,layers:[]}});tell('已覆盖选区，原文件未改动。可再次框选。')})}:undefined}/></section>}
     {step>0&&image&&<section><small>{candidate?'待确认的合成':'当前合成'}{metric!==null?' · 非文字区误差 '+metric.toFixed(2):''}</small><Preview img={image} die={step===2?print.die:undefined}/></section>}
     {!proof&&step===0&&<article><span>01　/　包装正面</span><h1>先定方向，再做细节</h1><p>填写左侧需求生成方案，或从一张已有的包装正面开始。</p>
        <div className="row"><button disabled={!!busy} onClick={()=>local('读取示例',()=>demo('assembly-demo'))}>卷纸改稿示例</button><button disabled={!!busy} onClick={()=>local('读取示例',()=>demo('direction-demo'))}>花卉礼盒示例</button></div>
        <button className="inspect-example" disabled={!!busy} onClick={()=>local('准备合成示例',async()=>inspect(await revealDemo()))}>试一试 · 拆层缺口</button>
        {restore&&<button disabled={!!busy} onClick={()=>local('恢复草稿',async()=>{
          const r=await loadDraft();if(!r)throw Error('未找到草稿')
          const assets=Object.fromEntries(await Promise.all(r.assets.map(async a=>[a.id,await makeAssemblyAsset(a.blob,a.name,a.source,a.id)])))
          reset({document:validateAssembly(r.document),assets,direction:r.direction?await validateDirection(r.direction):{...fresh().direction,layoutReady:true}})
        })}>恢复上次草稿</button>}
     </article>}
    </div>
    <section className="notice" aria-live="polite"><div>{busy&&<b>{busy}　</b>}{notice}</div>{job&&<button onClick={stop}>取消任务</button>}</section>
   </main>
   <aside className="details"><fieldset disabled={!!busy}>
   {step===0?<><h3>确认方向</h3>
    <p>云端仅需包装正面。请遮挡厂址、电话、订单号、条码及二维码，检查设计需求中的个人信息。</p>
    {proof&&!dir.layoutReady&&d.widthMm&&d.heightMm&&Math.abs(d.width*d.heightMm/(d.height*d.widthMm)-1)>.01&&<>
      <p className="warning">正面比例与净尺寸不符。可居中留白，不拉伸原稿，确认后需补齐背景。</p>
      <button onClick={()=>local('适配画幅',async()=>change(await padProof(project)))}>留白适配净尺寸</button></>}
    {proof&&!dir.layoutReady&&<button className={redact?'on':''} onClick={()=>mark(!redact)}>{redact?'退出遮挡':'框选遮挡敏感信息'}</button>}
    {checkCloud}
    <button className="primary wide" disabled={!cloud||!statusMap.codex?.configured||redact} onClick={()=>remote('plan','Codex 正在规划图层',j=>plan(project,j))}>确认方向并规划图层</button>
    {proof&&<><Pick label="导入图层规划 JSON" accept=".json,.txt" onPick={file=>local('校验布局',async()=>{reset(adoptPlan(project,await file.text()))})}/>
      <button className="wide" onClick={()=>{change({...project,direction:{...dir,phase:'approved',layoutReady:true}});go(1)}}>手动排版</button></>}
    <p>规划固定由 Codex 完成。选用 Nano Banana 后，方向稿和拆层使用 Vertex，按实际请求计费。</p>
    </>:step===1?<>{candidate?<><h3>检查候选</h3>
      <p>{candidate.note}</p><p>核对主图位置、品牌留白、前后穿插。误差仅供参考。手动切换显隐只用于对照。</p>
      <div className="row"><button disabled={!layer||!candidate.ids.includes(layer.id)||layer.role==='background'||candidate.ids.length<2} onClick={()=>local('搜索对齐',async()=>{setCandidate(registerLayer(candidate,selected,proof!));tell('仅调整候选位置，请核对整稿。')})}>对齐选中前景</button>
      <button disabled={candidate.ids.length<3} onClick={()=>{
        const a=dedupe(candidate)
        setCandidate(a.scene)
        tell(a.count?'已隐藏完全重复的后层，保留原素材。':'未发现新的完整副本。局部重叠与半透明边缘保持不变。')
      }}>后景去重</button></div>
      {!!candidate.hiddenCopies?.length&&<p>采用时将隐藏重复层「{d.layers.filter(l=>candidate.hiddenCopies!.includes(l.id)).map(l=>l.name).join('、')}」。勾选该层可取消隐藏。</p>}
      <button onClick={()=>setCandidate(original)}>还原候选</button>
      <button className="primary wide" onClick={()=>{
       const document={...d,layers:d.layers.map((l,i)=>({...l,visible:project.document.layers[i].visible&&!candidate.hiddenCopies?.includes(l.id)}))}
       change({...project,document,assets:candidate.assets});tell('已采用候选。可以撤销或继续精修。')
      }}>确认采用</button>
      <button className="wide" onClick={()=>{setCandidate(undefined);raw(undefined);tell('已放弃候选，原稿保持不变。')}}>放弃候选</button>
     </>:<>
      <h3>素材制作</h3>
      {engine==='gemini'&&<>
        <label>拆层尺寸
          <select aria-label="拆层尺寸" value={splitSize} onChange={e=>{setSplitSize(e.target.value as SplitSize);consent(false)}}>
            {splitSizes.map(s=><option key={s} value={s}>{s} · {s==='1K'?'试拆':s==='2K'?'精细':'高清'}</option>)}
          </select>
        </label>
        <p className={splitSize==='1K'?'':'warning'}>联合与并行拆层按所选档位重新生成。{splitSize==='1K'?'先检查位置，再按需选择高清档。':'费用和内存用量可能增加，实际像素以返回结果为准。'}</p>
      </>}
      {checkCloud}
      {proof&&(proof.width!==d.width||proof.height!==d.height)&&<p className="warning">已重排至印刷尺寸。要重新请求素材，请先撤销重排或导入同尺寸方向稿。</p>}
      {engine==='gemini'&&<><button className="primary wide" disabled={!connected||!cloud} onClick={()=>remote('layers',splitSize+' 联合拆层',j=>split(project,j,'joint',splitSize))}>联合拆层 · {generated.length} 层</button>
      <button className="wide" disabled={!connected||!cloud} onClick={()=>remote('layers',splitSize+' 并行拆层',j=>split(project,j,'parallel',splitSize))}>并行拆层 · {generated.length} 次请求</button>
      <p>采用后，工程内保留每层原图。品牌原件、文字与色块保持独立。</p></>}
      <button className="wide" onClick={()=>go(2)}>下一步 · 印前与导出</button>
     </>}
     {layer&&<><h3>{layer.name}</h3>
       {layer.visible&&<button className="wide" onClick={()=>local('准备后景检查',async()=>inspect(openCheck(p,layer.id)))}>移开看后景</button>}
       {layer.splitSize&&selectedAsset&&<div>
         <p>请求 {layer.splitSize} · 原图 {selectedAsset.sourcePx.join(' × ')} px</p>
         {selectedAsset.minPpi!==null&&check.ppi!==null&&<p className={Math.min(selectedAsset.minPpi,check.ppi)<299.9?'warning':'ok'}>
           素材约 {Math.round(selectedAsset.minPpi)} PPI · 画布约 {Math.round(check.ppi)} PPI
         </p>}
       </div>}
       {!candidate&&<div className="row"><button onClick={()=>move(1)}>上移</button><button onClick={()=>move(-1)}>下移</button><button onClick={()=>{change({...project,document:{...d,layers:d.layers.filter(l=>l.id!==selected)}});select('')}}>删除</button></div>}
       {layer.kind==='image'&&!candidate&&<>
         <Pick label={layer.sourceRule==='original'?'导入正式原件':'替换图片'} accept={images} onPick={file=>local('载入图片',async()=>{
           const a=await makeAssemblyAsset(file,'local-'+uid(),'操作者导入')
           change({...project,...attach(project,layer.id,a)});tell('图片已替换，请核对位置及授权。')
         })}/>
         <label>用途<select value={layer.sourceRule==='original'?'original':layer.role} onChange={e=>patch(e.target.value==='original'?{role:'artwork',sourceRule:'original',hue:undefined,fit:undefined,assetId:undefined,source:undefined,splitSize:undefined}:{role:e.target.value as Layer['role'],sourceRule:'generate'})}>
           <option value="original">客户原件</option><option value="background">背景</option><option value="product">产品</option><option value="artwork">透明装饰</option></select></label>
         {eligible(layer)&&<><label>素材说明<textarea maxLength={6000} rows={3} value={layer.prompt||''} onChange={e=>{patch({prompt:e.target.value});consent(false)}}/></label>
         <button className="wide" disabled={!connected||!cloud} onClick={()=>remote('single','生成单层',j=>generate(project,engine,j,layer))}>单独重做这一层{engine==='gemini'?' · 2K':''}</button></>}
         {layer.sourceRule!=='original'&&layer.role==='artwork'&&<details>
          <summary>本地绘制装饰 · SVG</summary>
          <p>按当前图层位置与尺寸绘制，选择样式将替换这层并重置色相。路径另存于 geometry.svg。</p>
          <label>描边色<input type="color" value={lineColor} onChange={e=>ink(e.target.value)}/></label>
          <div className="row">{(Object.keys(motifs) as Motif[]).map(style=><button key={style} onClick={()=>local('绘制装饰',async()=>{
            change({...project,...await decorate(project,layer,style,lineColor)})
            tell('已加入独立装饰，随工程保存，不参与云端拆层。')
          })}>{motifs[style]}</button>)}</div>
         </details>}
         <Num label="色相 °" n={layer.hue||0} min={-180} max={180} on={hue=>patch({hue})}/>
         {ornament(layer)&&<small>当前描边色 {ornament(layer)?.color} · PSD 和 SVG 共用</small>}
       </>}
       {layer.kind==='text'&&<>
        <textarea value={layer.text} rows={2} maxLength={1000} onChange={e=>patch({text:e.target.value})}/>
        <select value={layer.font} onChange={e=>patch({font:e.target.value})}>{assemblyFonts.map(f=><option key={f.ps} value={f.ps}>{f.label}</option>)}</select>
        <div className="grid"><Num label="字号 px" n={layer.size!} min={4} max={1000} on={size=>patch({size})}/><Num label="字距" n={layer.tracking||0} min={-200} max={1000} on={tracking=>patch({tracking})}/></div>
        <input aria-label="文字颜色" type="color" value={layer.color} onChange={e=>patch({color:e.target.value})}/>
        <button disabled={!proof} onClick={()=>local('匹配字距',async()=>{const m=alignToProof(proof!,d,layer,p.assets);if(m)patch(m.layer);else tell('当前文字已接近参考，未调整。')})}>对齐方向稿</button>
       </>}
       {layer.kind==='shape'&&<>
        <select aria-label="形状" value={layer.shape} onChange={e=>patch({shape:e.target.value as Layer['shape']})}><option value="rect">矩形</option><option value="rounded">圆角矩形</option><option value="ellipse">椭圆</option></select>
        {layer.shape==='rounded'&&<Num label="圆角 px" min={0} max={3000} n={layer.radius??16} on={radius=>patch({radius})}/>}
        <label>填充<input type="color" value={layer.fill} onChange={e=>patch({fill:e.target.value})}/></label>
        <label className="consent"><input type="checkbox" checked={!!layer.fill2} onChange={e=>patch({fill2:e.target.checked?'#ffffff':undefined})}/>纵向渐变</label>
        {layer.fill2&&<label>渐变底色<input type="color" value={layer.fill2} onChange={e=>patch({fill2:e.target.value})}/></label>}
       </>}
       <div className="grid">{(['x','y','width','height'] as const).map((k,i)=><Num key={layer.id+k} label={['横坐标','纵坐标','宽度','高度'][i]} n={layer[k]} min={i<2?-6000:1} max={i<2?12000:6000} on={v=>patch({[k]:v})}/>)}</div>
     </>}
    </>:<>
     <h3>印前预检 · 校样</h3>{dimensions}
     <p>{check.ppi?'画布约 '+check.ppi.toFixed(1)+' PPI':'尚无成品尺寸'}　{d.widthMm&&d.heightMm?'300 PPI 需要 '+[d.widthMm,d.heightMm].map(v=>Math.round(v*300/25.4)).join(' × '):''}</p>
     {d.layers.some(l=>l.splitSize)&&<p>PSD 按当前画布导出。重排时从工程内的拆层原图重新取样，请核对各层清晰度。</p>}
     <button disabled={!d.widthMm||!d.heightMm} onClick={()=>local('重排校样',async()=>{change(layout300(project));tell('文字和几何图形按净尺寸重排。请核查位图有效分辨率并重新选择印前附件。')})}>按净尺寸重排至 300 PPI</button>
     <button onClick={()=>{
       const fitted=fitType(project.document)
       if(fitted.changed.length)change({...project,document:fitted.document})
       tell(fitted.changed.length?'已收小 '+fitted.changed.join('、')+' 的字号。请复核可读性和位置，可撤销。':'没有可自动收小的溢出文字，请复核字形和位置。')
     }}>收小超出文字框的字号</button>
     <button className="primary wide" disabled={!!check.blocks.length} onClick={()=>local('正在组装导出包',async()=>{
       const result=await deliver(project,print,textPreview);exported(result);tell('已导出可编辑 PSD 和校样资料 · '+result.path)
     })}>导出分层 PSD {print.profile?'与 CMYK 校样':''}</button>
     {last&&isDesktop()&&<div className="row"><button onClick={()=>local('打开目录',()=>revealExport(last.path,false))}>显示文件</button><button onClick={()=>local('Photoshop 核验',async()=>{const r=await verifyPsd(last.path,last.expected);tell(r.structureVerified?'Photoshop 已核对图层结构，仍需目视检查。':r.message||r.error||r.status)})}>Photoshop 核验</button></div>}
     {check.blocks.map((s,i)=><p key={i} className="error">{s}</p>)}
     <details className="revision">
       <summary>和上版核对改动</summary>
       <p>选同一工程上次导出的 preflight.json。仅在本机比对图层、画布和素材摘要，不含外部 PSD 编辑、字体替代及印前附件。</p>
       <Pick label="选取上版预检单" accept=".json" onPick={file=>local('对照上版',async()=>{
         review(undefined)
         const changes=await compareReceipt(file,project)
         review({...changes,id:'',expected:''})
         tell('已完成本地对照。请核对改动是否符合订单。')
       })}/>
       {revision&&<div aria-live="polite">
         <b>{revision.changes.length?'请核对以下改动':'所查字段未发现变化'}</b>
         {!!revision.choices.length&&<label>本次只改哪一层文字（可选）
           <select aria-label="本次只改哪一层文字" value={revision.id} onChange={e=>review({...revision,id:e.target.value,expected:''})}>
             <option value="">查看全部改动</option>
             {revision.choices.map(t=><option key={t.id} value={t.id}>{t.name}{revision.choices.some(c=>c.id!==t.id&&c.name===t.name)?' · '+t.id:''}</option>)}
           </select>
         </label>}
         {revision.id&&<label>订单要求的完整新文字
           <textarea aria-label="订单要求的完整新文字" rows={2} placeholder="含空格和换行" value={revision.expected} onChange={e=>review({...revision,expected:e.target.value})}/>
         </label>}
         {verdict&&<strong className={verdict.ok?'ok':'warning'}>{verdict.message}</strong>}
         {revision.changes.map((line,i)=><p key={i} className={verdict&&verdict.allowed!==i?'check-line':''}>{line}</p>)}
         <button onClick={()=>review(undefined)}>清除对照</button>
       </div>}
     </details>
     <PrintPanel value={print} on={x=>{settings(x);exported(undefined)}} notice={tell}/>
     <h3>待复核 · {check.warnings.length}</h3>
     {check.warnings.map((s,i)=><p key={i} className="warning">{s}</p>)}
     <p>输出仅供校样。请由制版人员复核刀模、印刷色、文字、原件、套印与陷印。</p>
    </>}
   </fieldset></aside>
   </div>
 </div>
}
createRoot(document.getElementById('root')!).render(<App/>)
