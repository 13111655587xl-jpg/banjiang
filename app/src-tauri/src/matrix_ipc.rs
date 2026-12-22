use crate::{execute_photoshop_build, javascript_string_literal, run_timed_command, PHOTOSHOP_BUILD_TIMEOUT_SECONDS};
use serde_json::{json, Value};
use std::{collections::HashSet, fs, path::{Path, PathBuf}, sync::{Arc, Mutex}, time::{SystemTime, UNIX_EPOCH}};
use tauri::State;
use std::io::Write;

fn trace(root:&Path,op:&str,phase:&str,data:Value) {
    if std::env::var("BANJIANG_MATRIX_GUI_SMOKE").ok().as_deref()!=Some("1"){return;}
    let entry=json!({"operationId":op,"phase":phase,"timestampMs":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),"thread":format!("{:?}",std::thread::current().id()),"data":data});
    if let Ok(mut file)=fs::OpenOptions::new().create(true).append(true).open(root.join("matrix-operation-trace.jsonl")){let _=writeln!(file,"{}",entry);}
}
fn host_ready(root:&Path)->Result<(),String>{
    crate::native_stop::ensure_ready(root)?;
    let file=root.join("host-state.json");
    if file.exists(){
        let state:Value=serde_json::from_slice(&fs::read(file).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
        if state["ready"]!=true{return Err("Photoshop脚本接口尚未恢复，文档安全状态未确认。已阻止新任务；请处理宿主后点击恢复检查，不会自动重复提交。".into());}
    }
    Ok(())
}
fn operation(job:&Path,op:&str,phase:&str,data:Value)->Result<(),String>{
    crate::atomic_write_json(&job.join("operation-state.json"),&json!({"operationId":op,"phase":phase,"updatedAtMs":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),"data":data}))
}
fn finish(job:&Path,op:&str,value:&Result<Value,String>)->Result<(),String>{
    match value {
        Ok(v)=>{
            let phase=if v["status"]=="blocked"{"blocked_text"}else if v["candidatePath"].is_string(){"candidate_ready_unvalidated"}else{"completed_unvalidated"};
            operation(job,op,phase,json!({"reason":v["reason"],"candidatePath":v["candidatePath"],"previewPath":v["previewPath"],"originalPreserved":true}))?;
            if v["candidatePath"].is_string(){crate::atomic_write_json(&job.join("last-good-edit.json"),v)?;}
        }
        Err(e)=>{
            operation(job,op,"failed_recoverable",json!({"reason":e,"originalPreserved":true,"automaticRetry":false}))?;
            if e.contains("-1712")||e.contains("超过")||e.contains("超时"){
                crate::atomic_write_json(&job.parent().ok_or("no root")?.join("host-state.json"),&json!({"ready":false,"reason":e,"documentSafety":"unknown","automaticRetry":false}))?;
                crate::native_stop::record_failure(job,e)?;
            }
        }
    }
    Ok(())
}
#[tauri::command]
pub fn matrix_operation_status(job_id:Option<String>,jobs:State<'_,PsdJobRoot>)->Result<Value,String>{
    let load=|p:PathBuf|->Result<Value,String>{if p.exists(){serde_json::from_slice(&fs::read(p).map_err(|e|e.to_string())?).map_err(|e|e.to_string())}else{Ok(Value::Null)}};
    let mut result=json!({"host":load(jobs.root.join("host-state.json"))?,"nativeBusy":!jobs.active.lock().map_err(|e|e.to_string())?.is_empty()});
    if let Some(id)=job_id {let job=jobs.job(&id)?;result["operation"]=load(job.join("operation-state.json"))?;result["lastGoodCandidate"]=load(job.join("last-good-edit.json"))?;result["capabilityReview"]=load(job.join("capability-review.json"))?;result["graphicsRisk"]=load(job.join("graphics-risk.json"))?;}
    Ok(result)
}
fn snapshot_safe_for_build(d:&Value)->bool{
    d["documentCount"].as_u64()==Some(0) && d["unsavedCount"].as_u64()==Some(0) && d["documents"].as_array().is_some_and(|docs|docs.is_empty())
}
#[tauri::command]
pub async fn check_matrix_host(jobs:State<'_,PsdJobRoot>)->Result<Value,String>{
    crate::native_stop::ensure_ready(&jobs.root)?;
    let root=jobs.root.clone();let lease=jobs.lease("host-check")?;
    tauri::async_runtime::spawn_blocking(move||{
        let _lease=lease;
        let token=SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let run=root.join("host-probes").join(format!("probe-{token}"));fs::create_dir_all(&run).map_err(|e|e.to_string())?;
        let jsx=run.join("readonly.jsx");
        fs::write(&jsx,"(function(){var rows=[],unsaved=0;for(var i=0;i<app.documents.length;i++){var d=app.documents[i];if(!d.saved)unsaved++;rows.push('{\\\"id\\\":'+d.id+',\\\"saved\\\":'+d.saved+'}');}return '{\\\"documentCount\\\":'+rows.length+',\\\"unsavedCount\\\":'+unsaved+',\\\"documents\\\":['+rows.join(',')+']}';})()").map_err(|e|e.to_string())?;
        let url=url::Url::from_file_path(&jsx).map_err(|_|"probe path")?;
        let runner=run.join("run.applescript");fs::write(&runner,format!("with timeout of 10 seconds\n tell application id \"com.adobe.Photoshop\"\n do javascript \"$.evalFile(decodeURI('{}'))\"\n end tell\nend timeout\n",url.as_str())).map_err(|e|e.to_string())?;
        let stdout=run.join("stdout.json");let stderr=run.join("stderr.txt");
        let mut cmd=crate::native_stop::photoshop_command(&runner,9)?;
        let out=fs::File::create(&stdout).map_err(|e|e.to_string())?;let err=fs::File::create(&stderr).map_err(|e|e.to_string())?;
        cmd.stdout(std::process::Stdio::from(out));cmd.stderr(std::process::Stdio::from(err));
        // A bounded child with private files; no activation, close or restart.
        let mut child=cmd.spawn().map_err(|e|e.to_string())?;let started=std::time::Instant::now();
        let outcome=loop {if let Some(exit)=child.try_wait().map_err(|e|e.to_string())?{break exit.success();}if started.elapsed().as_secs()>=12{let _=child.kill();let _=child.wait();break false;}std::thread::sleep(std::time::Duration::from_millis(100));};
        let docs=if outcome{serde_json::from_slice::<Value>(&fs::read(stdout).map_err(|e|e.to_string())?).ok()}else{None};
        let detail=fs::read_to_string(stderr).unwrap_or_default();
        if docs.is_none(){crate::native_stop::record_failure(&root,if detail.trim().is_empty(){"READONLY_HOST_FAILED_NO_RESPONSE"}else{detail.trim()})?;}
        let status=if let Some(d)=docs{json!({"ready":snapshot_safe_for_build(&d),"documents":d,"documentSafety":"metadata_known_no_documents_closed","reason":"只读接口已响应；只有无用户文档且无未保存文档时允许构建，其他文档保持原样","automaticRetry":false})}else{json!({"ready":false,"documentSafety":"unknown","reason":if detail.trim().is_empty(){"脚本接口未返回，未保存文档状态未知"}else{detail.trim()},"automaticRetry":false})};
        crate::atomic_write_json(&root.join("host-state.json"),&status)?;Ok(status)
    }).await.map_err(|e|e.to_string())?
}
pub struct TracedResponse {value:Value,root:PathBuf,op:String}
impl tauri::ipc::IpcResponse for TracedResponse {
    fn body(self)->tauri::Result<tauri::ipc::InvokeResponseBody>{
        let body=serde_json::to_string(&self.value)?;
        trace(&self.root,&self.op,"rust_framework_serialized",json!({"bytes":body.len()}));
        Ok(tauri::ipc::InvokeResponseBody::Json(body))
    }
}
#[tauri::command]
pub fn trace_matrix_event(operation_id:String,phase:String,data:Value,jobs:State<'_,PsdJobRoot>){
    trace(&jobs.root,&operation_id,&phase,data);
}
fn diagnostic_path(root:&Path,input:&Path)->Result<PathBuf,String>{
    let root=root.canonicalize().map_err(|e|e.to_string())?;
    let p=if input.is_absolute(){input.to_path_buf()}else{root.join(input)}.canonicalize().map_err(|e|e.to_string())?;
    if !p.starts_with(&root)||p.file_name().and_then(|x|x.to_str())!=Some("result.json"){return Err("diagnostic outside fixture".into());}
    Ok(p)
}
#[tauri::command]
pub fn replay_matrix_response(operation_id:String,path:String,jobs:State<'_,PsdJobRoot>)->Result<TracedResponse,String>{
    if std::env::var("BANJIANG_MATRIX_GUI_SMOKE").ok().as_deref()!=Some("1"){return Err("only isolated diagnostics".into());}
    let input=PathBuf::from(path);
    let p=diagnostic_path(&jobs.root, &input)?;
    trace(&jobs.root,&operation_id,"rust_replay_entry",Value::Null);
    let value=serde_json::from_slice(&fs::read(p).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    Ok(TracedResponse{value,root:jobs.root.clone(),op:operation_id})
}

pub struct PsdJobRoot { pub root: PathBuf, active: Arc<Mutex<HashSet<String>>> }
impl PsdJobRoot {
    pub fn new(root: PathBuf) -> Self { Self { root, active: Arc::new(Mutex::new(HashSet::new())) } }
    fn job(&self, id: &str) -> Result<PathBuf,String> {
        if id.is_empty() || id.len()>96 || !id.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-'||c==b'_') { return Err("任务ID不合法".into()); }
        let root=self.root.canonicalize().map_err(|e|e.to_string())?;
        let job=root.join(id).canonicalize().map_err(|e|e.to_string())?;
        if !job.starts_with(root) { return Err("任务目录超出隔离范围".into()); } Ok(job)
    }
    fn lease(&self,id:&str)->Result<Lease,String> {
        let mut active=self.active.lock().map_err(|e|e.to_string())?;
        if !active.is_empty() {return Err("Photoshop已有任务执行中，已阻止重复或跨组并发提交；请等待当前操作结束。".into());}
        active.insert(id.into());
        Ok(Lease{active:self.active.clone(),id:id.into()})
    }
}
struct Lease {active:Arc<Mutex<HashSet<String>>>,id:String}
impl Drop for Lease {fn drop(&mut self){if let Ok(mut a)=self.active.lock(){a.remove(&self.id);}}}

fn native(job:&Path, action:&str, request:Value, candidate:Option<String>,op:&str)->Result<Value,String>{
    crate::native_stop::ensure_ready(job)?;
    let host=job.parent().ok_or("no fixture root")?.join("host-state.json");
    if host.exists(){let state:Value=serde_json::from_slice(&fs::read(&host).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;if state["ready"]==false{return Err("HOST_FAIL_STOP_NO_NEW_PS_CALLS".into());}}

    let root=job.parent().ok_or("no fixture root")?;
    trace(root,op,"rust_worker_entry",json!({"action":action}));
    let default=job.join("reconstruction_bridge_build.psd");
    let source=if let Some(path)=candidate {
        let p=PathBuf::from(path).canonicalize().map_err(|e|e.to_string())?;
        if !p.starts_with(job.join("work/text-edits")) || p.extension().and_then(|x|x.to_str())!=Some("psd"){return Err("编辑候选必须来自当前任务的隔离目录".into());} p
    }else if default.exists(){default}else{job.join("reconstruction_bridge_build.next.psd")};
    let before=crate::file_sha256(&source)?;
    let token=SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let run=job.join("work/text-edits").join(format!("run-{token}"));
    fs::create_dir_all(&run).map_err(|e|e.to_string())?;
    let input=run.join("request.json");let result=run.join("result.json");
    fs::write(&input,serde_json::to_vec_pretty(&json!({"manifestPath":job.join("reconstruction_manifest.json"),"sourcePath":source,"action":action,"request":request,"candidatePath":run.join("edited-candidate.psd"),"previewPath":run.join("edited-preview.png"),"resultPath":result})).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    let driver=include_str!("../resources/dual_text_ipc.jsx").replace("__IPC_INPUT__",&javascript_string_literal(&input.to_string_lossy()));
    let guard=include_str!("../resources/native_document_guard_start.jsx").replace("__NATIVE_ROOT_INPUT__",&javascript_string_literal(&job.join("reconstruction_manifest.json").to_string_lossy()));
    let script=format!("{}\n{}\n{}\n{}",guard,include_str!("../resources/dual_text_edit.jsx"),driver,include_str!("../resources/native_document_guard_end.jsx"));
    let jsx=run.join("edit.jsx");fs::write(&jsx,crate::photoshop_ascii_source(&script)).map_err(|e|e.to_string())?;
    let url=url::Url::from_file_path(&jsx).map_err(|_|"脚本路径无法编码")?;
    let runner=run.join("run.applescript");
    fs::write(&runner,format!("with timeout of 60 seconds\n tell application id \"com.adobe.Photoshop\"\n do javascript \"$.evalFile(decodeURI('{}'))\"\n end tell\nend timeout\n",url.as_str().replace('\''," %27").trim().replace(" %27","%27"))).map_err(|e|e.to_string())?;
    let cmd=crate::native_stop::photoshop_command(&runner,58)?;
    operation(job,op,"photoshop_running",json!({"runFolder":run,"action":action,"sourcePreserved":true}))?;
    let execution=run_timed_command(cmd,PHOTOSHOP_BUILD_TIMEOUT_SECONDS,"文字候选编辑",None);
    trace(root,op,"rust_ps_completed",json!({"success":execution.is_ok(),"error":execution.as_ref().err()}));
    fs::write(run.join("execution.json"),serde_json::to_vec(&json!({"success":execution.is_ok(),"error":execution.as_ref().err()})).unwrap()).map_err(|e|e.to_string())?;
    if let Err(ref error)=execution{crate::atomic_write_json(&host,&json!({"ready":false,"reason":error,"automaticRetry":false,"nativeSenderInFlight":0,"photoshopInternalState":"unconfirmed"}))?;}
    execution?;
    if crate::file_sha256(&source)?!=before{return Err("原PSD在操作期间发生变化，候选未验收".into());}
    trace(root,op,"rust_source_hash_verified",Value::Null);
    let mut value:Value=serde_json::from_slice(&fs::read(result).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    if value["status"]=="error"{return Err(value["error"].to_string());}
    // Real-webview replay proves the full >8KB payload resolves normally.
    // Preserve measurements and snapshots; payload reduction was not the fix.
    value["diagnosticPath"]=json!(run.join("result.json"));
    value["message"]=json!(if value["status"]=="blocked"{"文字超出可用区域，已阻止保存候选。请选择段落换行、明确允许缩字号并设下限、调整画布内文字框，或取消。原PSD保留。"}else{"读取实际显隐／另存编辑候选完成；字体为替代字体，图形编辑能力限制仍保留。"});
    trace(root,op,"rust_worker_return_ready",json!({"status":value["status"],"bytes":serde_json::to_vec(&value).map_err(|e|e.to_string())?.len()}));
    Ok(value)
}
#[tauri::command]
pub fn list_matrix_jobs(jobs:State<'_,PsdJobRoot>)->Result<Vec<String>,String>{
    let mut out=Vec::new();for e in fs::read_dir(&jobs.root).map_err(|e|e.to_string())?{let e=e.map_err(|e|e.to_string())?;if e.path().join("reconstruction_manifest.json").is_file(){out.push(e.file_name().to_string_lossy().into_owned());}}out.sort();Ok(out)
}
#[tauri::command]
pub fn record_matrix_gui_smoke(payload:Value,jobs:State<'_,PsdJobRoot>)->Result<(),String>{
    if std::env::var("BANJIANG_MATRIX_GUI_SMOKE").ok().as_deref()!=Some("1"){return Err("仅隔离GUI验证模式可写审计".into());}
    fs::write(jobs.root.join("real-webview-smoke.json"),serde_json::to_vec_pretty(&payload).map_err(|e|e.to_string())?).map_err(|e|e.to_string())
}
#[tauri::command]
pub async fn read_dual_text_state(job_id:String,candidate_path:Option<String>,operation_id:Option<String>,jobs:State<'_,PsdJobRoot>)->Result<TracedResponse,String>{
    let op=operation_id.unwrap_or_else(||format!("auto-{}",SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()));
    trace(&jobs.root,&op,"rust_command_entry",json!({"action":"read"}));
    host_ready(&jobs.root)?;let job=jobs.job(&job_id)?;let lease=jobs.lease(&job_id)?;operation(&job,&op,"checking_source",Value::Null)?;let finish_job=job.clone();let root=jobs.root.clone();let worker_op=op.clone();
    trace(&root,&op,"rust_lease_acquired",Value::Null);
    let value=tauri::async_runtime::spawn_blocking(move||{let _lease=lease;native(&job,"read",Value::Null,candidate_path,&worker_op)}).await.map_err(|e|e.to_string())?;
    trace(&root,&op,"rust_async_join",json!({"success":value.is_ok(),"error":value.as_ref().err()}));
    finish(&finish_job,&op,&value)?;
    Ok(TracedResponse{value:value?,root,op})
}
#[tauri::command]
pub async fn edit_dual_text(job_id:String,request:Value,candidate_path:Option<String>,operation_id:Option<String>,jobs:State<'_,PsdJobRoot>)->Result<TracedResponse,String>{
    let op=operation_id.unwrap_or_else(||format!("auto-{}",SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()));
    trace(&jobs.root,&op,"rust_command_entry",json!({"action":"edit"}));
    host_ready(&jobs.root)?;let job=jobs.job(&job_id)?;let lease=jobs.lease(&job_id)?;operation(&job,&op,"checking_source",Value::Null)?;let finish_job=job.clone();let root=jobs.root.clone();let worker_op=op.clone();
    trace(&root,&op,"rust_lease_acquired",Value::Null);
    let value=tauri::async_runtime::spawn_blocking(move||{let _lease=lease;native(&job,"edit",request,candidate_path,&worker_op)}).await.map_err(|e|e.to_string())?;
    trace(&root,&op,"rust_async_join",json!({"success":value.is_ok(),"error":value.as_ref().err()}));
    finish(&finish_job,&op,&value)?;
    Ok(TracedResponse{value:value?,root,op})
}
#[tauri::command]
pub async fn set_dual_text_visibility(job_id:String,request:Value,candidate_path:Option<String>,operation_id:Option<String>,jobs:State<'_,PsdJobRoot>)->Result<TracedResponse,String>{
    let op=operation_id.unwrap_or_else(||format!("auto-{}",SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()));
    trace(&jobs.root,&op,"rust_command_entry",json!({"action":"visibility"}));
    host_ready(&jobs.root)?;let job=jobs.job(&job_id)?;let lease=jobs.lease(&job_id)?;operation(&job,&op,"checking_source",Value::Null)?;let finish_job=job.clone();let root=jobs.root.clone();let worker_op=op.clone();
    trace(&root,&op,"rust_lease_acquired",Value::Null);
    let value=tauri::async_runtime::spawn_blocking(move||{let _lease=lease;native(&job,"visibility",request,candidate_path,&worker_op)}).await.map_err(|e|e.to_string())?;
    trace(&root,&op,"rust_async_join",json!({"success":value.is_ok(),"error":value.as_ref().err()}));
    finish(&finish_job,&op,&value)?;
    Ok(TracedResponse{value:value?,root,op})
}
#[tauri::command]
pub async fn build_checked_psd(job_id:String,jobs:State<'_,PsdJobRoot>)->Result<Value,String>{
    host_ready(&jobs.root)?;let job=jobs.job(&job_id)?;let lease=jobs.lease(&job_id)?;
    let op=format!("build-{}",SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos());
    operation(&job,&op,"building_unvalidated",Value::Null)?;
    tauri::async_runtime::spawn_blocking(move||{let _lease=lease;
        let result=execute_photoshop_build(&job,&job.join("reconstruction_manifest.json")).map(|(psd,preview,log)|json!({"psdPath":psd,"previewPath":preview,"logPath":log,"deliveryState":"PSD_BUILT_UNVALIDATED"}));
        finish(&job,&op,&result)?;result
    }).await.map_err(|e|e.to_string())?
}

#[cfg(test)]
mod tests {
 use super::*;
 fn invoke(window:&tauri::WebviewWindow<tauri::test::MockRuntime>,cmd:&str,body:Value)->Result<Value,Value>{
  tauri::test::get_ipc_response(window,tauri::webview::InvokeRequest{cmd:cmd.into(),callback:tauri::ipc::CallbackFn(0),error:tauri::ipc::CallbackFn(1),url:"tauri://localhost".parse().unwrap(),body:tauri::ipc::InvokeBody::Json(body),headers:Default::default(),invoke_key:tauri::test::INVOKE_KEY.into()}).map(|r|r.deserialize::<Value>().unwrap())
 }
 #[test]
 fn recovery_metadata_does_not_authorize_build_with_user_or_unknown_documents(){
  assert!(snapshot_safe_for_build(&json!({"documentCount":0,"unsavedCount":0,"documents":[]})));
  for state in [json!({}),json!({"documentCount":0,"unsavedCount":0}),json!({"documentCount":1,"unsavedCount":0,"documents":[{"id":9,"saved":true}]}),json!({"documentCount":1,"unsavedCount":1,"documents":[{"id":9,"saved":false}]}),json!({"documentCount":0,"unsavedCount":0,"documents":[{"id":9}]})] { assert!(!snapshot_safe_for_build(&state)); }
 }
 #[test]
 fn replay_resolves_current_relative_fixture_and_rejects_escape(){
  let root=std::env::temp_dir().join(format!("matrix-replay-{}",std::process::id()));
  fs::create_dir_all(root.join("jobs/complex/diagnostics")).unwrap();
  fs::write(root.join("jobs/complex/diagnostics/result.json"),"{}").unwrap();fs::write(root.join("result.json"),"{}").unwrap();
  let jobs=root.join("jobs");
  assert_eq!(diagnostic_path(&jobs,Path::new("complex/diagnostics/result.json")).unwrap(),jobs.join("complex/diagnostics/result.json").canonicalize().unwrap());
  assert!(diagnostic_path(&jobs,Path::new("../result.json")).is_err());
  assert!(diagnostic_path(&jobs,&root.join("result.json")).is_err());
  fs::write(jobs.join("complex/diagnostics/other.json"),"{}").unwrap();assert!(diagnostic_path(&jobs,Path::new("complex/diagnostics/other.json")).is_err());
  fs::remove_dir_all(root).unwrap();
 }
 #[test]
 fn rejects_traversal_and_outside_job(){
  let root=std::env::temp_dir().join(format!("matrix-ipc-validation-{}",std::process::id()));fs::create_dir_all(root.join("owned")).unwrap();
  let state=PsdJobRoot::new(root.clone());assert!(state.job("../owned").is_err());assert!(state.job("owned").is_ok());let lease=state.lease("owned").unwrap();assert!(state.lease("owned").is_err());drop(lease);assert!(state.lease("owned").is_ok());fs::remove_dir_all(root).unwrap();
 }
 #[test]
 fn blocks_cross_job_native_overlap_and_preserves_last_good_on_failure(){
  let root=std::env::temp_dir().join(format!("matrix-recovery-{}",std::process::id()));fs::create_dir_all(root.join("a")).unwrap();
  let state=PsdJobRoot::new(root.clone());let lease=state.lease("a").unwrap();assert!(state.lease("b").is_err());drop(lease);assert!(state.lease("b").is_ok());
  let job=root.join("a");finish(&job,"ok",&Ok(json!({"status":"edited","candidatePath":"owned-first.psd","previewPath":"owned.png"}))).unwrap();
  fs::write(root.join("PS-NATIVE-STOP.json"),br#"{"ready":true,"recoveryEvidence":"mock-owned-only"}"#).unwrap();
  let before=fs::read(job.join("last-good-edit.json")).unwrap();finish(&job,"failure",&Err("AppleEvent -1712".into())).unwrap();
  assert_eq!(fs::read(job.join("last-good-edit.json")).unwrap(),before);assert!(host_ready(&root).is_err());
  let shared:Value=serde_json::from_slice(&fs::read(root.join("PS-NATIVE-STOP.json")).unwrap()).unwrap();assert_eq!(shared["ready"],false);assert_eq!(shared["previousHostRecord"]["recoveryEvidence"],"mock-owned-only");
  let op:Value=serde_json::from_slice(&fs::read(job.join("operation-state.json")).unwrap()).unwrap();assert_eq!(op["phase"],"failed_recoverable");assert_eq!(op["data"]["automaticRetry"],false);
  fs::remove_dir_all(root).unwrap();
 }

 #[test]
 fn graphics_risk_registered_ipc_preserves_text_and_original_files(){
  let root=std::env::temp_dir().join(format!("matrix-graphics-risk-{}",std::process::id()));let job=root.join("owned");fs::create_dir_all(job.join("assets")).unwrap();
  let encode=|path:&Path,data:&[u8]|{let f=fs::File::create(path).unwrap();let mut e=png::Encoder::new(f,4,4);e.set_color(png::ColorType::Rgba);e.set_depth(png::BitDepth::Eight);let mut w=e.write_header().unwrap();w.write_image_data(data).unwrap();};
  let source=vec![255;64];encode(&job.join("source.png"),&source);let mut alpha=vec![0;64];for i in [5,6,9,10]{alpha[i*4..i*4+4].copy_from_slice(&[255,255,255,255])}encode(&job.join("assets/text.png"),&alpha);encode(&job.join("assets/thread.png"),&alpha);
  let srcsha=crate::file_sha256(&job.join("source.png")).unwrap();let spec=|name:&str|json!({"asset_path":format!("assets/{name}.png"),"asset_sha256":crate::file_sha256(&job.join(format!("assets/{name}.png"))).unwrap(),"source_route":"local-matting-inferred","source_pixel_mapping":{"native_pixel_scale":1,"source_sha256":srcsha},"bounds_px":{"x":0,"y":0}});
  let m=json!({"source_reference":job.join("source.png"),"source_reference_sha256":srcsha,"items":[{"id":"TEXT-BRAND","role":"text","text_versions":{"source_graphic":spec("text"),"editable_text":{"unicode_text":"保持双文字","target_bounds_px":{"x":0,"y":0,"width":4,"height":4}}}},{"id":"THREAD-LINES","role":"decoration","asset_path":"assets/thread.png","asset_sha256":crate::file_sha256(&job.join("assets/thread.png")).unwrap(),"source_route":"local-matting-inferred","source_pixel_mapping":{"native_pixel_scale":1,"source_sha256":srcsha},"bounds_px":{"x":0,"y":0}}]});
  crate::atomic_write_json(&job.join("reconstruction_manifest.json"),&m).unwrap();let before=fs::read(job.join("reconstruction_manifest.json")).unwrap();fs::write(job.join("last-good-edit.json"),br#"{"candidatePath":"preserved-text-candidate.psd"}"#).unwrap();
  let app=tauri::test::mock_builder().manage(PsdJobRoot::new(root.clone())).invoke_handler(tauri::generate_handler![inspect_matrix_graphics,matrix_operation_status]).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();let window=tauri::WebviewWindowBuilder::new(&app,"risk-ipc",Default::default()).build().unwrap();
  let report=invoke(&window,"inspect_matrix_graphics",json!({"jobId":"owned"})).unwrap();assert!(report["issues"].as_array().unwrap().iter().any(|r|r["code"]=="POSSIBLE_TEXT_OWNERSHIP_CONFLICT"));let status=invoke(&window,"matrix_operation_status",json!({"jobId":"owned"})).unwrap();assert_eq!(status["graphicsRisk"]["graphicsDeliveryAllowed"],false);assert_eq!(fs::read(job.join("reconstruction_manifest.json")).unwrap(),before);assert_eq!(fs::read(job.join("last-good-edit.json")).unwrap(),br#"{"candidatePath":"preserved-text-candidate.psd"}"#);assert_eq!(crate::file_sha256(&job.join("source.png")).unwrap(),srcsha);fs::remove_dir_all(root).unwrap();
 }
 #[test]
 #[ignore = "explicit current isolated sources and native Photoshop only"]
 fn native_ipc_three_current_sources(){
  let root=PathBuf::from(std::env::var("BANJIANG_MATRIX_IPC_FIXTURES").expect("isolated fixture root required"));
  let isolation=Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().canonicalize().unwrap();
  let root=root.canonicalize().expect("existing isolated fixture root");
  assert!(root.starts_with(&isolation),"native fixtures must belong to the current isolated workspace");
  let frozen:Value=serde_json::from_slice(&fs::read(root.join("native-test-authorization.json")).expect("explicit same-version three-source freeze required")).unwrap();
  assert_eq!(frozen["threeSourcesFrozen"],true,"do not mix historical native passes");
  let app=tauri::test::mock_builder().manage(PsdJobRoot::new(root.clone())).invoke_handler(tauri::generate_handler![list_matrix_jobs,read_dual_text_state,edit_dual_text,set_dual_text_visibility,build_checked_psd]).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
  let window=tauri::WebviewWindowBuilder::new(&app,"ipc-native",Default::default()).build().unwrap();
  let mut results=Vec::new();
  for (group,count,title,footer) in [("simple",4,"TEXT-TITLE","TEXT-FOOTER"),("medium",6,"TEXT-PRODUCT","TEXT-FOOTER"),("complex",10,"TEXT-PRODUCT","TEXT-NONCOMMERCIAL")]{
   println!("NATIVE_IPC_START {group}");
   let built=invoke(&window,"build_checked_psd",json!({"jobId":group})).unwrap();
   let original=root.join(group).join("reconstruction_bridge_build.psd");let original_sha=crate::file_sha256(&original).unwrap();
   let state=invoke(&window,"read_dual_text_state",json!({"jobId":group,"candidatePath":null})).unwrap();
   assert_eq!(state["state"]["items"].as_array().unwrap().len(),count);
   assert!(state["state"]["items"].as_array().unwrap().iter().all(|r|r["currentVersion"]=="source_graphic"));
   let title_copy="新版日用抽纸 Daily Paper 180抽 × 4层；编号2026-10（测试），完整文字与标点。";
   let footer_copy="正文编辑测试 English, 0123456789; 中文标点：（），。非商品。";
   let blocked=invoke(&window,"edit_dual_text",json!({"jobId":group,"candidatePath":null,"request":{"id":title,"contents":title_copy,"policy":"block"}})).unwrap();
   assert_eq!(blocked["status"],"blocked");assert!(blocked["candidatePath"].is_null());
   assert_eq!(crate::file_sha256(&original).unwrap(),original_sha);
   let impossible=invoke(&window,"edit_dual_text",json!({"jobId":group,"candidatePath":null,"request":{"id":title,"contents":title_copy,"policy":"wrap_and_shrink","minFontSizePt":18,"frame":{"x":60,"y":650,"width":100,"height":20}}})).unwrap();
   assert_eq!(impossible["status"],"blocked");
   let edited=invoke(&window,"edit_dual_text",json!({"jobId":group,"candidatePath":null,"request":{"id":title,"contents":title_copy,"policy":"wrap_and_shrink","minFontSizePt":12,"frame":{"x":60,"y":650,"width":1000,"height":190}}})).unwrap();
   assert_eq!(edited["status"],"edited");assert_eq!(edited["contents"],title_copy);
   let body=invoke(&window,"edit_dual_text",json!({"jobId":group,"candidatePath":edited["candidatePath"],"request":{"id":footer,"contents":footer_copy,"policy":"wrap_and_shrink","minFontSizePt":12,"frame":{"x":60,"y":870,"width":1300,"height":130}}})).unwrap();
   assert_eq!(body["status"],"edited");assert_eq!(body["contents"],footer_copy);
   let read=invoke(&window,"read_dual_text_state",json!({"jobId":group,"candidatePath":body["candidatePath"]})).unwrap();
   assert_eq!(read["state"]["deliveryAllowed"],true);
   for (id,copy) in [(title,title_copy),(footer,footer_copy)]{
    let row=read["state"]["items"].as_array().unwrap().iter().find(|r|r["id"]==id).unwrap();
    assert_eq!(row["contents"],copy);assert_eq!(row["currentVersion"],"editable_text");assert_eq!(row["gate"],"PASS");
   }
   let restored=invoke(&window,"set_dual_text_visibility",json!({"jobId":group,"candidatePath":body["candidatePath"],"request":{"id":title,"version":"source_graphic"}})).unwrap();
   assert!(restored["state"]["items"].as_array().unwrap().iter().all(|r|r["graphicVisible"].as_bool().unwrap()!=r["fontVisible"].as_bool().unwrap()));
   let title_row=restored["state"]["items"].as_array().unwrap().iter().find(|r|r["id"]==title).unwrap();assert_eq!(title_row["currentVersion"],"source_graphic");assert_eq!(title_row["contents"],title_copy);
   let before_runs=fs::read_dir(root.join(group).join("work/photoshop")).unwrap().count();
   invoke(&window,"build_checked_psd",json!({"jobId":group})).unwrap();
   assert_eq!(fs::read_dir(root.join(group).join("work/photoshop")).unwrap().count(),before_runs);
   let original_bytes=fs::read(&original).unwrap();let mut changed=original_bytes.clone();changed[100]^=1;fs::write(&original,&changed).unwrap();
   let tamper=invoke(&window,"build_checked_psd",json!({"jobId":group}));assert!(tamper.is_err());assert_eq!(fs::read(&original).unwrap(),changed);fs::write(&original,&original_bytes).unwrap();
   let source=root.join(group).join("source.png");let source_bytes=fs::read(&source).unwrap();let mut bad_source=source_bytes.clone();bad_source[100]^=1;fs::write(&source,bad_source).unwrap();
   let stale=invoke(&window,"build_checked_psd",json!({"jobId":group}));assert!(stale.is_err());assert_eq!(crate::file_sha256(&original).unwrap(),original_sha);fs::write(source,source_bytes).unwrap();
   invoke(&window,"build_checked_psd",json!({"jobId":group})).unwrap();
   assert_eq!(crate::file_sha256(&original).unwrap(),original_sha);
   results.push(json!({"group":group,"currentSourceBuild":built,"defaultState":state,"defaultBlock":blocked,"minimumBlock":impossible,"title":edited,"footer":body,"freshReopen":read,"sourceVisibilityCandidate":restored,"cacheHitNoNativeRun":true,"tamperedCacheBlockedPreserved":tamper.err(),"staleSourceBlocked":stale.err(),"retryAfterRestore":"PASS","originalPSDUnchanged":true,"graphicsBackground":if group=="simple"{"LIMITED_INFERRED_BACKGROUND"}else{"HARD_FAIL"}}));
   fs::write(root.join("native-ipc-results.json"),serde_json::to_vec_pretty(&json!({"status":"IN_PROGRESS","completedGroups":results})).unwrap()).unwrap();
   println!("NATIVE_IPC_PASS {group}");
  }
  fs::write(root.join("native-ipc-results.json"),serde_json::to_vec_pretty(&json!({"status":"PASS","transport":"registered Tauri mock runtime IPC invokes actual commands and real Photoshop; real GUI webview not tested","groups":results})).unwrap()).unwrap();
 }
}

#[tauri::command]
pub async fn inspect_matrix_graphics(job_id:String,jobs:State<'_,PsdJobRoot>)->Result<Value,String>{
 let job=jobs.job(&job_id)?;let lease=jobs.lease(&job_id)?;
 tauri::async_runtime::spawn_blocking(move||{let _lease=lease;
  let manifest:Value=serde_json::from_slice(&fs::read(job.join("reconstruction_manifest.json")).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
  let mut report=crate::graphics_risk::inspect(&job,&manifest)?;report["scannedAtUnixMs"]=json!(SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis());
  crate::atomic_write_json(&job.join("graphics-risk.json"),&report)?;Ok(report)
 }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
pub fn finish_matrix_smoke(app:tauri::AppHandle,jobs:State<'_,PsdJobRoot>)->Result<(),String>{
 if std::env::var("BANJIANG_MATRIX_GUI_SMOKE").ok().as_deref()!=Some("1"){return Err("only own isolated smoke application".into())}
 if !jobs.active.lock().map_err(|e|e.to_string())?.is_empty(){return Err("native operation still active; own app kept open".into())}
 app.exit(0);Ok(())
}
