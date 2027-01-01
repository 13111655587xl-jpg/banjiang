// Explicit local-only packaged webview test. No planner or image request.
(async()=>{
  window.__pilotSmoke=true
  const call=window.__TAURI__.core.invoke
  const wait=async fn=>{for(let i=0;i<600;i++){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,100))}throw Error('未找到界面控件')}
  const btn=text=>Array.from(document.querySelectorAll('button:enabled')).find(b=>b.textContent.includes(text)&&!b.disabled)
  const receipt={}
  try{
    receipt.id=await window.__TAURI__.app.getIdentifier()
    if(receipt.id!=='org.banjiang.studio')throw Error('应用标识错误')
    receipt.codex=(await call('studio_engine_status',{engine:'codex'})).configured
    const image=await call('studio_engine_status',{engine:'gemini'}).catch(()=>({configured:false}))
    receipt.nano=image.configured
    receipt.planner=image.planningModel
    receipt.image=image.imageModel
    ;(await wait(()=>btn('卷纸改稿示例'))).click()
    await wait(()=>document.querySelectorAll('.layers>div').length>5)
    receipt.rows=document.querySelectorAll('.layers>div').length
    const engine=await wait(()=>document.querySelector('[aria-label="图像引擎"]'))
    engine.value='gemini'
    engine.dispatchEvent(new Event('change',{bubbles:true}))
    const sizes=await wait(()=>document.querySelector('[aria-label="拆层尺寸"]'))
    receipt.splitSizes=Array.from(sizes.options,o=>o.value)
    if(sizes.value!=='1K'||receipt.splitSizes.join()!=='1K,2K,4K')throw Error('拆层尺寸选项异常')
    sizes.value='4K'
    sizes.dispatchEvent(new Event('change',{bubbles:true}))
    await wait(()=>document.querySelector('.details .warning')?.innerText.includes('费用'))
    if(btn('联合拆层')||btn('并行拆层'))throw Error('没有确认上传时拆层按钮应禁用')
    ;(await wait(()=>btn('定方向'))).click()
    const preset=await wait(()=>document.querySelector('[aria-label="包装规格"]'))
    preset.value='tissue-landscape'
    preset.dispatchEvent(new Event('change',{bubbles:true}))
    await wait(()=>document.querySelector('aside input[type=number]')?.value==='200')
    ;(await wait(()=>btn('印前与导出'))).click()
    ;(await wait(()=>btn('按净尺寸重排'))).click()
    receipt.canvas=await wait(()=>document.querySelector('.canvasBar span')?.innerText.includes('2362 × 1181')&&'2362x1181')
    await wait(()=>document.querySelector('.notice')?.innerText.includes('按净尺寸重排')&&!document.querySelector('.details fieldset:disabled'))
    ;(await wait(()=>btn('导出分层 PSD'))).click()
    await wait(()=>document.querySelector('.notice')?.innerText.includes('已导出'))
    receipt.export=document.querySelector('.notice').innerText
    receipt.ok=receipt.rows>5&&receipt.canvas==='2362x1181'&&receipt.export.includes('已导出')
  } catch(e){receipt.error=String(e);receipt.stage=document.querySelector('nav .on')?.innerText;receipt.size=document.querySelector('.canvasBar span')?.innerText;receipt.notice=document.querySelector('.notice')?.innerText}
  await call('studio_pilot_smoke_done',{receipt})
})()
