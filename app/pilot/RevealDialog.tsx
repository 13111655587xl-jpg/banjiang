import {useEffect,useMemo,useRef,useState} from 'react'
import {unpackAssemblyProject} from '../src/bj/assembly'
import {demoScene,inspectReveal,prepareInspection,verifyReference,type Inspection,type View} from './reveal'
import {Pick,Preview} from './tools'
import type {Scene} from './compose'

export type RevealSession={source:Inspection;reference?:Inspection}
export async function revealDemo():Promise<RevealSession>{
  return {source:prepareInspection(await demoScene(true),'square'),
          reference:prepareInspection(await demoScene(false),'square')}
}
export function openCheck(scene:Scene,id:string):RevealSession{
  return {source:prepareInspection(scene,id)}
}

export function RevealDialog({session,close}:{session:RevealSession;close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  const [mode,choose]=useState<View>(session.reference?'original':'hidden')
  const [reference,set]=useState(session.reference)
  const [error,warn]=useState('')
  const [busy,reading]=useState(false)
  const [show,mark]=useState(true)
  const s=session.source
  const data=useMemo(()=>inspectReveal(s,mode,reference),[s,mode,reference])
  const {current,other,marked,area,partial,total,changed,box}=data
  useEffect(()=>{
    const el=dialog.current!
    el.showModal()
    return ()=>el.close()
  },[])
  async function load(f:File){
    set(undefined);warn('');reading(true)
    try{
      if(f.size>180000000)throw Error('工程文件过大')
      const old=prepareInspection(await unpackAssemblyProject(await f.text()),s.target.layer.id)
      verifyReference(s,old)
      set(old)
    }catch(e){warn(e instanceof Error?e.message:'无法读取对照工程')}
    finally{reading(false)}
  }
  return <dialog ref={dialog} className="reveal" aria-labelledby="reveal-name" onCancel={e=>{e.preventDefault();close()}}>
    <div className="row"><h3 id="reveal-name">移开看后景 · {s.target.layer.name}</h3>
      <button onClick={close}>关闭检查</button></div>
    <p>临时预览，不改工程、显隐或撤销记录。两版会同步移开所选前景。</p>
    <div className="row">
      {([['original','原位'],['hidden','隐藏前景'],['right','右移 20 px']] as const).map(([k,label])=>
        <button key={k} className={mode===k?'on':''} aria-pressed={mode===k} onClick={()=>choose(k)}>{label}</button>)}
      {!session.reference&&<fieldset className="row" disabled={busy}>
        <Pick label="载入对照工程" accept=".json" onPick={load}/>
        {reference&&<button onClick={()=>set(undefined)}>移除对照</button>}
      </fieldset>}
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="compare-scenes">
      {other&&<section><small>{session.reference?'示例 · 完整后景':'对照工程'}</small><Preview img={other}/></section>}
      <section><small>{session.reference?'示例 · 待查后景':'当前工程'}{show&&changed?' · 洋红标出差异':''}</small>
        <Preview img={show&&changed&&marked?marked:current}/></section>
    </div>
    <div className="readout" aria-live="polite">
      {busy?<b>正在读取对照工程…</b>:<>
        {total!==null&&<strong>整图差异 {total} 像素</strong>}
        {mode!=='original'&&<p>完全新露出 {area} 像素{partial>0?' · 半透明过渡 '+partial+' 像素另计':''}</p>}
        {!other?<p className="warning">无分层对照，后景完整性待确认。可载入同一版的 project.banjiang.json，单张方向稿无法证明遮挡处的内容。</p>
          :mode==='original'?<p>原位合成相同也可能有缺口。请隐藏或移动前景复查。</p>
          :changed===null?<p className="warning">没有完全露出的可比像素，后景无法判定。</p>
          :<p className={changed?'warning':'ok'}>新露出区域差异 {changed} 像素{box?' · 左上 ('+box[0]+', '+box[1]+')，右下 ('+box[2]+', '+box[3]+')，不含右下边界':''}</p>}
        {!!changed&&<label className="consent"><input type="checkbox" checked={show} onChange={e=>mark(e.target.checked)}/>标出新露出区域的差异</label>}
      </>}
    </div>
    <p>只比较像素。差异可能来自有意改稿、渲染变化或后景缺失，需结合对照来源判断。关闭后不保留对照文件。</p>
  </dialog>
}
