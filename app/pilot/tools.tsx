import {useEffect,useRef,useState} from 'react'
import {exportFile} from '../src/bj/backend'
import type {Img} from '../src/bj/imaging'
import {imgToBlob} from '../src/bj/imaging'
import type {Print} from './output'

export function Pick({label,accept,onPick}:{label:string,accept:string,onPick:(f:File)=>void}){
  return <label className="file">{label}<input type="file" accept={accept} aria-label={label} onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)onPick(file)}}/></label>
}
export function Num({label,n,on,min=-6000,max=12000}:{label:string,n:number,on:(v:number)=>void,min?:number,max?:number}){
  const [v,set]=useState(String(n))
  useEffect(()=>set(String(n)),[n])
  return <label>{label}<input type="number" step="any" min={min} max={max} value={v} onChange={e=>set(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}} onBlur={()=>{const x=Number(v);set(String(n));if(v!==''&&Number.isFinite(x)&&x>=min&&x<=max&&x!==n)on(x)}}/></label>
}
export function Preview({img,die,mask}:{img:Img,die?:File,mask?:(b:Promise<Blob>)=>void}){
  const el=useRef<HTMLCanvasElement>(null)
  const [url,set]=useState('')
  const start=useRef<number[]|null>(null)
  const [box,mark]=useState<number[]>()
  useEffect(()=>{const canvas=el.current!
    canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(img.data),img.width,img.height),0,0)
  },[img])
  useEffect(()=>{if(!die){set('');return}const u=URL.createObjectURL(die);set(u);return ()=>URL.revokeObjectURL(u)},[die])
  function point(e:React.PointerEvent<HTMLCanvasElement>){
    const r=e.currentTarget.getBoundingClientRect()
    return [Math.max(0,Math.min(img.width,Math.round((e.clientX-r.left)*img.width/r.width))),Math.max(0,Math.min(img.height,Math.round((e.clientY-r.top)*img.height/r.height)))]
  }
  return <div className="preview">
    <canvas ref={el} width={img.width} height={img.height} style={{cursor:mask?'crosshair':'default'}} onPointerDown={e=>{
      if(!mask)return;start.current=point(e);e.currentTarget.setPointerCapture(e.pointerId)
    }} onPointerMove={e=>{if(start.current)mark([...start.current,...point(e)])}}
    onPointerCancel={()=>{start.current=null;mark(undefined)}}
    onPointerUp={e=>{
      if(!start.current||!mask)return
      const [x,y]=start.current,[u,v]=point(e)
      start.current=null;mark(undefined)
      if(Math.abs(x-u)<2||Math.abs(y-v)<2)return
      const ctx=e.currentTarget.getContext('2d')!
      ctx.fillStyle='#fff';ctx.fillRect(x,y,u-x,v-y)
      mask(imgToBlob({width:img.width,height:img.height,data:ctx.getImageData(0,0,img.width,img.height).data}))
    }}/>
    {box&&<i style={{left:Math.min(box[0],box[2])/img.width*100+'%',top:Math.min(box[1],box[3])/img.height*100+'%',width:Math.abs(box[0]-box[2])/img.width*100+'%',height:Math.abs(box[1]-box[3])/img.height*100+'%'}}/>}
    {url&&<img className="die" src={url} alt="刀线叠图"/>}
  </div>
}
export function PrintPanel({value:p,on,notice}:{value:Print,on:(p:Print)=>void,notice:(s:string)=>void}){
  const upd=(changes:Partial<Print>)=>on({...p,...changes})
  return <>
    <h3>分色校样</h3>
    <p>选印厂 ICC 后生成 300 PPI CMYK TIFF。无需打样时留空。</p>
    <div className="grid">
      <Num label="单边出血 mm" n={p.bleed} min={0} max={20} on={bleed=>upd({bleed})}/>
      <label>工艺<input value={p.method} placeholder="如柔印" onChange={e=>upd({method:e.target.value})}/></label>
    </div>
    <label>承印材料<input value={p.material} onChange={e=>upd({material:e.target.value})}/></label>
    {([['profile','印厂 ICC'],['die','透明刀线叠图'],['white','白墨蒙版'],['spot','专色蒙版']] as const).map(([key,label])=><div key={key} className="row">
      <Pick label={label} accept={key==='profile'?'.icc,.icm':'.png'} onPick={async file=>{
        const bytes=new Uint8Array(await file.slice(0,30).arrayBuffer())
        if(key!=='profile'&&bytes.slice(0,8).join()!=='137,80,78,71,13,10,26,10'){notice('需要 PNG 文件');return}
        if((key==='spot'||key==='white')&&(bytes[24]!==8||bytes[25]!==0)){notice('分版蒙版须为 8 位灰度 PNG');return}
        upd({[key]:file})
      }}/>
      {p[key]&&<button title={p[key].name} onClick={()=>upd({[key]:undefined})}>已载入 ×</button>}
    </div>)}
    {p.spot&&<label>专色油墨编号<input value={p.ink} onChange={e=>upd({ink:e.target.value})}/></label>}
    <p>蒙版须为同尺寸 8 位灰度 PNG，白色着墨。刀线只叠加检查。附件仅用于本次校样，重开工程需重新选择。</p>
  </>
}

type Mode='setup'|'ai'|'touch'|'pause'
export function Clock({notice,remote}:{notice:(s:string)=>void,remote:boolean}){
  const [session,update]=useState<{mode:Mode,from:number,start:number,setup:number,ai:number,touch:number}>({mode:'pause',from:0,start:0,setup:0,ai:0,touch:0})
  const [now,tick]=useState(Date.now())
  const [caseId,id]=useState(''),[key,order]=useState(''),[baseline,original]=useState(''),[decision,decide]=useState('')
  const [receipt,setReceipt]=useState('')
  useEffect(()=>{const timer=setInterval(()=>tick(Date.now()),1000);return()=>clearInterval(timer)},[])
  function times(at:number){
    const v={...session}
    if(v.mode!=='pause')v[v.mode]+=Math.max(0,at-v.from)
    return v
  }
  function switchTo(mode:Mode){const at=Date.now();tick(at);update({...times(at),mode,from:at,start:session.start||at})}
  const last=useRef(false),prior=useRef<Mode>('pause')
  useEffect(()=>{
    if(remote!==last.current&&session.start&&session.mode!=='pause'){
      if(remote){prior.current=session.mode;switchTo('ai')}
      else if(session.mode==='ai')switchTo(prior.current)
    }
    last.current=remote
  },[remote])
  const t=times(now), minutes=(ms:number)=>(ms/60000).toFixed(3)
  async function save(){
    if(!/^BJ-[0-9a-f]{12}$/.test(caseId)||!/^O-[A-Z0-9]{3,32}$/.test(key)||!/^R-[A-Z0-9]{3,32}$/.test(receipt)||!decision||(baseline!==''&&(!Number.isFinite(+baseline)||+baseline<=0))||!session.start||session.mode!=='pause'||t.setup+t.touch<1000){
      notice('请先计时并暂停，再填写匿名编号、回执号与结论。原工时未知时留空。');return
    }
    const elapsed=t.setup+t.ai+t.touch
    const data=['case,order_key,canvas_width_mm,canvas_height_mm,original_min,pilot_setup_min,touchup_min,ai_wait_min,elapsed_min,decision,receipt_ref',
      [caseId,key,'','',baseline===''?'':Number(baseline),minutes(t.setup),minutes(t.touch),minutes(t.ai),Math.max(Math.ceil(elapsed/60)/1000,Number(minutes(t.setup))+Number(minutes(t.touch))),decision,receipt].join(',')].join('\n')
    try{notice(await exportFile('匿名工时',receipt+'.csv',new TextEncoder().encode(data)))}catch(e){notice(String(e))}
  }
  return <details className="timer"><summary>订单计时 · {minutes(t.setup+t.touch)} 分钟人工</summary>
    <p>本次计时仅保存在当前窗口。暂停后导出单行 CSV，再按匿名编号汇入本地台账。</p>
    <div className="row">{([['setup','开稿'],['ai','等 AI'],['touch','精修'],['pause','暂停']] as const).map(([mode,s])=><button key={mode} disabled={remote} className={mode===t.mode?'on':''} onClick={()=>switchTo(mode)}>{s}</button>)}</div>
    <p>开稿 {minutes(t.setup)} · 等待 {minutes(t.ai)} · 精修 {minutes(t.touch)}</p>
    <div className="grid"><input placeholder="BJ-12位小写哈希" value={caseId} onChange={e=>id(e.target.value)}/><input placeholder="订单 O-001" value={key} onChange={e=>order(e.target.value)}/>
    <input type="number" min="0" placeholder="原工时（可空）" value={baseline} onChange={e=>original(e.target.value)}/><input placeholder="回执 R-001" value={receipt} onChange={e=>setReceipt(e.target.value)}/></div>
    <small>原人工时间按分钟填，未知请留空。缺原工时的样本仅计新版耗时和结论。</small>
    <select value={decision} onChange={e=>decide(e.target.value)}><option value="">设计师验收结果</option><option value="accepted">可接受</option><option value="rework">返工</option><option value="rejected">弃用</option></select>
    <div className="row"><button onClick={save}>导出工时</button><button disabled={remote} onClick={()=>{update({mode:'pause',from:0,start:0,setup:0,ai:0,touch:0});id('');order('');original('');decide('');setReceipt('')}}>清零</button></div>
  </details>
}
