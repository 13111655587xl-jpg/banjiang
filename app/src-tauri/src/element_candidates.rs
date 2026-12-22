//! Subscription-only, immutable element candidates. No provider credentials or API calls.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateRequest {
    job_id: String,
    item_id: String,
    instruction: String,
}

const POLICY: &str = "subscription-element-v1";

fn fingerprint(
    source_sha: &str,
    item: &ProcessingItemRequest,
    instruction: &str,
) -> Result<String, String> {
    let template = asset_prompt(item, Path::new("__CANDIDATE_OUTPUT__"));
    let value = json!({"sourceSha256": source_sha, "item": item, "instruction": instruction.trim(), "promptTemplate": template,
        "promptPolicy": POLICY, "generation": {"provider": "codex-chatgpt-subscription",
        "imageModelVersion": "unknown", "outputFormat": "png", "alphaRequired": item.role.as_deref() != Some("background")}});
    let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn load_context(
    job_dir: &Path,
    item_id: &str,
) -> Result<(ProcessingJobRequest, ProcessingItemRequest, PathBuf, Value), String> {
    let request: ProcessingJobRequest = serde_json::from_value(read_json_value(
        &job_dir.join("processing-request.json"),
        "加工要求",
    )?)
    .map_err(|e| e.to_string())?;
    let source = PathBuf::from(&request.selected_image_path)
        .canonicalize()
        .map_err(|_| "母图已不存在".to_string())?;
    ensure_input_contract(job_dir, &request, &source)?;
    if !layout_source_is_approved(&request) {
        return Err("请先确认平面母图".to_string());
    }
    let item = request
        .items
        .iter()
        .find(|i| i.id == item_id)
        .cloned()
        .ok_or_else(|| "元素不存在".to_string())?;
    if !item_requires_codex(&item)
        || is_brand_item(&item)
        || is_text_item(&item)
        || is_simple_geometry_item(&item)
    {
        return Err("文字、Logo 和简单几何保持原加工路线，不能由生图重做".to_string());
    }
    let status = read_json_value(&job_dir.join("processing-status.json"), "加工状态")?;
    if matches!(
        status.get("status").and_then(Value::as_str),
        Some("queued" | "working" | "delivery_working")
    ) {
        return Err("请等当前加工或 PSD 构建完成".to_string());
    }
    Ok((request, item, source, status))
}

fn candidate_dir(job_dir: &Path, candidate_id: &str) -> Result<PathBuf, String> {
    Ok(job_dir.join("candidates").join(safe_segment(candidate_id)?))
}

fn asset_inside_job(job_dir: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = job_dir
        .join(relative)
        .canonicalize()
        .map_err(|_| "原素材不存在".to_string())?;
    let root = job_dir.canonicalize().map_err(|e| e.to_string())?;
    if !path.starts_with(root) || !path.is_file() {
        return Err("素材越出任务目录".to_string());
    }
    Ok(path)
}

fn active_asset(job_dir: &Path, item_id: &str) -> Result<PathBuf, String> {
    let manifest = read_json_value(&job_dir.join("reconstruction_manifest.json"), "布局清单")?;
    let item = manifest
        .get("items")
        .and_then(Value::as_array)
        .and_then(|a| {
            a.iter()
                .find(|v| v.get("id").and_then(Value::as_str) == Some(item_id))
        })
        .ok_or_else(|| "布局中没有该元素".to_string())?;
    asset_inside_job(
        job_dir,
        item.get("asset_path")
            .and_then(Value::as_str)
            .ok_or_else(|| "请先完成原元素加工".to_string())?,
    )
}

/// The same lock is used by processing, candidate generation/selection and PSD build.
pub(super) struct JobLease {
    app: AppHandle,
    id: String,
}
impl JobLease {
    pub(super) fn from_registered(app: &AppHandle, id: &str) -> Self {
        Self { app: app.clone(), id: id.to_string() }
    }
    pub(super) fn acquire(app: &AppHandle, id: &str) -> Result<Self, String> {
        let state = app.state::<AppState>();
        let mut active = state
            .active_processing_jobs
            .lock()
            .map_err(|_| "任务锁不可用".to_string())?;
        if !active.insert(id.to_string()) {
            return Err("本任务正在操作，请等待；没有重复提交生图".to_string());
        }
        Ok(Self {
            app: app.clone(),
            id: id.to_string(),
        })
    }
}
impl Drop for JobLease {
    fn drop(&mut self) {
        if let Ok(mut active) = self.app.state::<AppState>().active_processing_jobs.lock() {
            active.remove(&self.id);
        }
    }
}

// Image inspection runs outside the short terminal/cancellation commit lock.
fn prepare_candidate_result(dir: &Path, mut result: Value, generated: Result<(), String>, item: &ProcessingItemRequest) -> Value {
    if let Err(error) = generated {
        result["status"] = json!("failed");
        result["message"] = json!(error);
    } else if inspect_asset_png(&dir.join("candidate.png"), item.role.as_deref() != Some("background")).is_some() {
        result["status"] = json!("ready");
        result["message"] = json!("候选已生成，待比较选用；未自动通过画质或印前验收");
        result["imagePath"] = json!(dir.join("candidate.png").to_string_lossy());
        result["imageSha256"] = json!(file_sha256(&dir.join("candidate.png")).unwrap_or_default());
    } else {
        result["status"] = json!("failed");
        result["message"] = json!("候选没有通过 PNG、尺寸与透明像素检查");
    }
    result
}

fn finish_candidate_record(active: &Mutex<HashSet<String>>, dir: &Path, result: &mut Value) -> Result<(), String> {
    let _guard = active.lock().map_err(|_| "任务锁不可用".to_string())?;
    if dir.join("cancel-requested").exists() {
        result["status"] = json!("cancelled");
        result["message"] = json!("已停止助手；原素材与 PSD 未改变。已经发起的订阅任务不能保证退回额度");
        result["imagePath"] = Value::Null;
        result["imageSha256"] = Value::Null;
    }
    atomic_write_json(&dir.join("candidate.json"), result)
}

fn cancel_candidate_files(active: &Mutex<HashSet<String>>, dir: &Path) -> Result<(), String> {
    let _guard = active.lock().map_err(|_| "任务锁不可用".to_string())?;
    let record = read_json_value(&dir.join("candidate.json"), "候选")?;
    if matches!(record["status"].as_str(), Some("queued" | "working")) {
        fs::write(dir.join("cancel-requested"), b"cancel").map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn start_element_candidate(app: AppHandle, request: CandidateRequest) -> Result<Value, String> {
    let id = safe_segment(&request.job_id)?;
    let item_id = safe_segment(&request.item_id)?;
    let instruction = request.instruction.trim().to_string();
    if instruction.is_empty() || instruction.chars().count() > 1200 {
        return Err("请填写 1–1200 字的局部修改要求".to_string());
    }
    let lease = JobLease::acquire(&app, &id)?;
    let job_dir = processing_job_dir(&app, &id)?;
    let (_, item, source, _) = load_context(&job_dir, &item_id)?;
    let original = active_asset(&job_dir, &item_id)?;
    let key = fingerprint(&file_sha256(&source)?, &item, &instruction)?;
    let candidate_id = format!("{}-{}", item_id, key);
    let dir = candidate_dir(&job_dir, &candidate_id)?;
    let record_path = dir.join("candidate.json");
    if record_path.exists() {
        let mut existing = read_json_value(&record_path, "候选记录")?;
        if matches!(existing["status"].as_str(), Some("queued" | "working")) {
            existing["status"] = json!("interrupted");
            existing["message"] = json!("上次订阅任务已中断，生成是否完成未知；没有自动再次提交");
        }
        // Never automatically resubmit failed/interrupted/uncertain subscription requests.
        return Ok(existing);
    }
    let binary = codex_binary().ok_or_else(|| "未找到 Codex；旧素材已保留".to_string())?;
    if !codex_login_status(&binary) {
        return Err("请先用 ChatGPT 账号登录 Codex".to_string());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let original_snapshot = dir.join("original.png");
    fs::copy(&original, &original_snapshot).map_err(|e| e.to_string())?;
    let prompt = format!("{}\n\n用户对这一独立元素的补充要求：{}\n不得改动核准文字、Logo、刀线和其他元素。只交付本元素的新候选；禁止写入原素材或布局清单。", asset_prompt(&item, &dir.join("candidate.png")), instruction);
    fs::write(dir.join("prompt.txt"), &prompt).map_err(|e| e.to_string())?;
    let record = json!({"schemaVersion": "prepress-element-candidate.v1", "candidateId": candidate_id, "jobId": id,
        "itemId": item_id, "name": item.name, "status": "queued", "message": "独立候选已进入订阅任务，旧素材不会改变",
        "instruction": instruction, "fingerprint": key, "sourceSha256": file_sha256(&source)?, "itemSpec": item,
        "originalPath": original_snapshot.to_string_lossy(), "originalSha256": file_sha256(&original_snapshot)?,
        "imagePath": Value::Null, "provider": "codex-chatgpt-subscription", "imageModelVersion": "unknown",
        "promptPolicy": POLICY, "promptSha256": format!("{:x}", Sha256::digest(prompt.as_bytes())),
        "protection": "immutable-independent-asset; no full-canvas mask supplied", "selected": false});
    atomic_write_json(&record_path, &record)?;
    let queued = record.clone();
    thread::spawn(move || {
        let _lease = lease;
        let mut result = record;
        let work = CodexImageWorkerRequest {
            binary_path: binary.to_string_lossy().to_string(),
            work_dir: dir.to_string_lossy().to_string(),
            prompt_path: dir.join("prompt.txt").to_string_lossy().to_string(),
            last_message_path: dir.join("last-message.txt").to_string_lossy().to_string(),
            stdout_path: dir.join("codex-events.jsonl").to_string_lossy().to_string(),
            stderr_path: dir.join("codex-stderr.log").to_string_lossy().to_string(),
            reference_path: Some(source.to_string_lossy().to_string()),
            cancellation_path: Some(dir.join("cancel-requested").to_string_lossy().to_string()),
        };
        result["status"] = json!("working");
        let _ = atomic_write_json(&record_path, &result);
        let generated = run_codex_via_helper(
            &work,
            &dir.join("worker-request.json"),
            &dir.join("candidate.png"),
            Some(item.role.as_deref() != Some("background")),
            &item.name,
            |elapsed, phase| {
                result["elapsedSeconds"] = json!(elapsed);
                result["message"] = json!(phase);
                let _ = atomic_write_json(&record_path, &result);
            },
        );
        let mut result = prepare_candidate_result(&dir, result, generated, &item);
        let state = app.state::<AppState>();
        let _ = finish_candidate_record(&state.active_processing_jobs, &dir, &mut result);
    });
    Ok(queued)
}

#[tauri::command]
pub fn list_element_candidates(
    app: AppHandle,
    job_id: String,
    item_id: String,
) -> Result<Vec<Value>, String> {
    let job_dir = processing_job_dir(&app, &safe_segment(&job_id)?)?;
    let item_id = safe_segment(&item_id)?;
    let root = job_dir.join("candidates");
    if !root.exists() {
        return Ok(vec![]);
    }
    let mut records = vec![];
    let active = app
        .state::<AppState>()
        .active_processing_jobs
        .lock()
        .map_err(|_| "任务锁不可用".to_string())?
        .contains(&job_id);
    for entry in fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        if let Ok(mut record) = read_json_value(&entry.path().join("candidate.json"), "候选") {
            if record.get("itemId").and_then(Value::as_str) == Some(&item_id) {
                if !active && matches!(record["status"].as_str(), Some("queued" | "working")) {
                    record["status"] = json!("interrupted");
                    record["message"] = json!("应用重启后没有本地任务在运行；此前订阅生成状态未确认，不自动重提。请先查看任务记录");
                    // Read-only history lookup reports an interruption without touching the task files.
                }
                records.push(record);
            }
        }
    }
    records.sort_by_key(|r| r["candidateId"].as_str().unwrap_or_default().to_string());
    Ok(records)
}

#[tauri::command]
pub fn cancel_element_candidate(
    app: AppHandle,
    job_id: String,
    candidate_id: String,
) -> Result<(), String> {
    let job_dir = processing_job_dir(&app, &safe_segment(&job_id)?)?;
    let dir = candidate_dir(&job_dir, &candidate_id)?;
    let state = app.state::<AppState>();
    cancel_candidate_files(&state.active_processing_jobs, &dir)
}

/// Only replace the asset pointer; coordinates, text and every other element stay byte-for-byte equivalent as JSON values.
fn replace_asset(
    manifest: &mut Value,
    item_id: &str,
    relative: &str,
    sha: &str,
    record: &Value,
) -> Result<(), String> {
    let item = manifest
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .and_then(|a| a.iter_mut().find(|v| v["id"].as_str() == Some(item_id)))
        .ok_or_else(|| "布局元素不存在".to_string())?;
    item["asset_path"] = json!(relative);
    item["asset_sha256"] = json!(sha);
    item["generation_source"] = json!({"provider": "codex-chatgpt-subscription", "imageModelVersion": "unknown", "candidateId": record["candidateId"], "fingerprint": record["fingerprint"]});
    Ok(())
}

#[tauri::command]
pub fn select_element_candidate(
    app: AppHandle,
    job_id: String,
    candidate_id: String,
) -> Result<Value, String> {
    let id = safe_segment(&job_id)?;
    let _lease = JobLease::acquire(&app, &id)?;
    let job_dir = processing_job_dir(&app, &id)?;
    select_candidate_files(&job_dir, &candidate_id)
}

fn select_candidate_files(job_dir: &Path, candidate_id: &str) -> Result<Value, String> {
    let dir = candidate_dir(job_dir, candidate_id)?;
    let mut record = read_json_value(&dir.join("candidate.json"), "候选")?;
    if record["status"] != "ready" || dir.join("cancel-requested").exists() {
        return Err("候选尚未成功或已取消，不能选用".to_string());
    }
    let item_id = record["itemId"]
        .as_str()
        .ok_or_else(|| "候选缺少元素编号".to_string())?;
    let (_, item, source, mut status) = load_context(&job_dir, item_id)?;
    if record["sourceSha256"].as_str() != Some(&file_sha256(&source)?)
        || record["itemSpec"] != serde_json::to_value(&item).map_err(|e| e.to_string())?
    {
        return Err("母图或元素范围已变化，请生成新的候选".to_string());
    }
    let output = asset_inside_job(
        &job_dir,
        &format!("candidates/{candidate_id}/candidate.png"),
    )?;
    if inspect_asset_png(&output, item.role.as_deref() != Some("background")).is_none()
        || record["imageSha256"].as_str() != Some(&file_sha256(&output)?)
    {
        return Err("候选文件不完整或已变化".to_string());
    }
    let names = [
        "reconstruction_manifest.json",
        "layout.json",
        "processing-status.json",
    ];
    let originals = names
        .iter()
        .map(|name| read_json_value(&job_dir.join(name), name))
        .collect::<Result<Vec<_>, _>>()?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let snapshot = dir.join(format!("selection-{timestamp}"));
    fs::create_dir_all(&snapshot).map_err(|e| e.to_string())?;
    for (name, original) in names.iter().zip(&originals) {
        atomic_write_json(&snapshot.join(name), original)?;
    }
    let relative = format!("candidates/{candidate_id}/candidate.png");
    let sha = file_sha256(&output)?;
    let mut manifest = originals[0].clone();
    replace_asset(&mut manifest, item_id, &relative, &sha, &record)?;
    let mut layout = originals[1].clone();
    replace_asset(&mut layout, item_id, &relative, &sha, &record)?;
    if let Some(items) = status["items"].as_array_mut() {
        if let Some(asset) = items.iter_mut().find(|v| v["id"].as_str() == Some(item_id)) {
            asset["previewPath"] = json!(output.to_string_lossy());
            asset["assetRelativePath"] = json!(relative);
            asset["message"] = json!("已选用新候选；需重建 PSD 并复核");
        }
    }
    status["psdNeedsRebuild"] = json!(true);
    status["psdPath"] = Value::Null;
    status["deliveryPreviewPath"] = Value::Null;
    status["deliveryAuditPath"] = Value::Null;
    status["deliveryState"] = json!("ASSETS_READY");
    status["visualMatch"] = Value::Null;
    status["qualityStatus"] = json!("needs_correction");
    status["message"] = json!("新候选已选用；旧资产与旧 PSD 保留，重建后另行验收");
    let values = [&manifest, &layout, &status];
    for (index, (name, value)) in names.iter().zip(values).enumerate() {
        if let Err(error) = atomic_write_json(&job_dir.join(name), value) {
            for (old_name, old) in names.iter().zip(&originals).take(index) {
                atomic_write_json(&job_dir.join(old_name), old).map_err(|rollback| {
                    format!(
                        "{error}; 回滚失败：{rollback}；恢复快照 {}",
                        snapshot.display()
                    )
                })?;
            }
            return Err(error);
        }
    }
    record["selected"] = json!(true);
    record["selectionSnapshot"] = json!(snapshot.to_string_lossy());
    // The selected layout is authoritative even if this optional history update fails.
    let _ = atomic_write_json(&dir.join("candidate.json"), &record);
    Ok(status)
}

#[cfg(test)]
mod candidate_tests {
    use super::*;
    fn spec() -> ProcessingItemRequest {
        serde_json::from_value(json!({"id":"rabbit","name":"兔子","role":"subject","sourceRoute":"raster-artwork","region":{"x":0.4,"y":0.1,"width":0.5,"height":0.8}})).unwrap()
    }
    #[test]
    fn cache_tracks_source_region_and_prompt_without_inventing_model_version() {
        let mut item = spec();
        let a = fingerprint("src", &item, "完整主体").unwrap();
        assert_eq!(a, fingerprint("src", &item, " 完整主体 ").unwrap());
        assert_ne!(a, fingerprint("changed", &item, "完整主体").unwrap());
        assert_ne!(a, fingerprint("src", &item, "改颜色").unwrap());
        item.region.as_mut().unwrap().x = 0.2;
        assert_ne!(a, fingerprint("src", &item, "完整主体").unwrap());
    }
    #[test]
    fn candidate_selection_preserves_layout_copy_logo_and_other_assets() {
        let mut manifest = json!({"brand_unicode":"示例","items":[{"id":"rabbit","asset_path":"old.png","bounds_mm":{"x":20,"y":30,"width":40,"height":50},"placement":"contain","z_index":2},{"id":"logo","unicode_text":"示例","asset_path":"logo.svg"}]});
        let old = manifest.clone();
        replace_asset(
            &mut manifest,
            "rabbit",
            "candidates/new.png",
            "hash",
            &json!({"candidateId":"new","fingerprint":"fp"}),
        )
        .unwrap();
        assert_eq!(manifest["brand_unicode"], old["brand_unicode"]);
        assert_eq!(manifest["items"][1], old["items"][1]);
        for field in ["bounds_mm", "placement", "z_index"] {
            assert_eq!(manifest["items"][0][field], old["items"][0][field]);
        }
        assert_eq!(
            manifest["items"][0]["generation_source"]["imageModelVersion"],
            "unknown"
        );
    }

    struct Fixture(PathBuf);
    impl std::ops::Deref for Fixture {type Target=PathBuf;fn deref(&self)->&PathBuf{&self.0}}
    impl AsRef<Path> for Fixture {fn as_ref(&self)->&Path{&self.0}}
    impl Drop for Fixture {fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    fn fixture() -> Fixture {
        static NEXT:std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);
        let root=loop {
            let id=NEXT.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
            let path=std::env::temp_dir().join(format!("banjiang-candidate-{}-{id}",std::process::id()));
            match fs::create_dir(&path) {Ok(())=>break path,Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>continue,Err(e)=>panic!("unique fixture: {e}")}
        };
        let dir = root.join("candidates/test");
        fs::create_dir_all(&dir).unwrap();
        fn png(path: &Path) {
            let file = File::create(path).unwrap();
            let mut encoder = png::Encoder::new(file, 512, 512);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            let mut data = vec![255; 512 * 512 * 4];
            data[3] = 0;
            writer.write_image_data(&data).unwrap();
        }
        png(&root.join("source.png"));
        png(&root.join("old.png"));
        png(&dir.join("candidate.png"));
        let item = spec();
        let request: ProcessingJobRequest = serde_json::from_value(json!({"jobId":"job","selectedImagePath":root.join("source.png").to_string_lossy(),"widthMm":100,"heightMm":100,"items":[item],"inputKind":"FLAT_FRONT_ARTWORK","layoutSourceApproved":true,"brandUnicode":"示例"})).unwrap();
        create_input_contract(&root, &request, &root.join("source.png")).unwrap();
        atomic_write_json(
            &root.join("processing-request.json"),
            &serde_json::to_value(&request).unwrap(),
        )
        .unwrap();
        let manifest = json!({"items":[{"id":"rabbit","asset_path":"old.png","bounds_mm":{"x":20,"y":30,"width":40,"height":50},"placement":"contain"},{"id":"logo","unicode_text":"示例"}]});
        for name in ["layout.json", "reconstruction_manifest.json"] {
            atomic_write_json(&root.join(name), &manifest).unwrap();
        }
        atomic_write_json(&root.join("processing-status.json"), &json!({"status":"completed","psdReady":true,"psdPath":"old.psd","items":[{"id":"rabbit","status":"ready","previewPath":"old.png"}]})).unwrap();
        fs::write(
            root.join("reconstruction_bridge_build.psd"),
            b"old-PSD-must-survive",
        )
        .unwrap();
        atomic_write_json(&dir.join("candidate.json"), &json!({"status":"ready","candidateId":"test","itemId":"rabbit","itemSpec":item,"sourceSha256":file_sha256(&root.join("source.png")).unwrap(),"imageSha256":file_sha256(&dir.join("candidate.png")).unwrap()})).unwrap();
        Fixture(root)
    }

    #[test]
    fn parallel_fixtures_are_isolated_and_cleanup_owned_directories() {
        let barrier=std::sync::Barrier::new(8);
        let roots=thread::scope(|scope|{
            let handles=(0..8).map(|i|{
                let gate=&barrier;
                scope.spawn(move||{
                    let root=fixture();
                    fs::write(root.join("isolation-marker"),i.to_string()).unwrap();
                    gate.wait();
                    assert_eq!(fs::read_to_string(root.join("isolation-marker")).unwrap(),i.to_string());
                    root
                })
            }).collect::<Vec<_>>();
            handles.into_iter().map(|h|h.join().unwrap()).collect::<Vec<_>>()
        });
        let paths=roots.iter().map(|r|r.0.clone()).collect::<HashSet<_>>();
        assert_eq!(paths.len(),8);
        drop(roots);
        assert!(paths.iter().all(|p|!p.exists()));
    }

    #[test]
    fn successful_selection_keeps_old_asset_and_psd_and_invalidates_preview() {
        let root = fixture();
        let old = fs::read(root.join("old.png")).unwrap();
        let result = select_candidate_files(&root, "test").unwrap();
        assert_eq!(fs::read(root.join("old.png")).unwrap(), old);
        assert_eq!(
            fs::read(root.join("reconstruction_bridge_build.psd")).unwrap(),
            b"old-PSD-must-survive"
        );
        assert_eq!(result["psdNeedsRebuild"], true);
        assert!(result["psdPath"].is_null());
        assert!(root.join("candidates/test/candidate.png").exists());
        let history =
            read_json_value(&root.join("candidates/test/candidate.json"), "test").unwrap();
        assert!(Path::new(history["selectionSnapshot"].as_str().unwrap())
            .join("layout.json")
            .exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cancelled_or_tampered_candidate_cannot_mutate_current_layout() {
        let root = fixture();
        let before = fs::read(root.join("layout.json")).unwrap();
        fs::write(root.join("candidates/test/cancel-requested"), b"cancel").unwrap();
        assert!(select_candidate_files(&root, "test").is_err());
        assert_eq!(fs::read(root.join("layout.json")).unwrap(), before);
        fs::remove_file(root.join("candidates/test/cancel-requested")).unwrap();
        fs::write(root.join("candidates/test/candidate.png"), b"broken").unwrap();
        assert!(select_candidate_files(&root, "test").is_err());
        assert_eq!(fs::read(root.join("layout.json")).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn partial_write_failure_rolls_back_manifest_and_preserves_assets() {
        let root = fixture();
        let before = fs::read(root.join("reconstruction_manifest.json")).unwrap();
        let original = fs::read(root.join("old.png")).unwrap();
        fs::create_dir(root.join("layout.json.tmp")).unwrap(); // Force the second transaction write to fail.
        assert!(select_candidate_files(&root, "test").is_err());
        assert_eq!(
            fs::read(root.join("reconstruction_manifest.json")).unwrap(),
            before
        );
        assert_eq!(fs::read(root.join("old.png")).unwrap(), original);
        fs::remove_dir_all(root).unwrap();
    }
    // Force both commit orders; use actual PNG/context validation and selection.
    fn forced_cancel_completion_order(cancel_first: bool) {
        let root = fixture();
        let dir = root.join("candidates/test");
        let mut record = read_json_value(&dir.join("candidate.json"), "fixture").unwrap();
        record["status"] = json!("working");
        record["selected"] = json!(false);
        atomic_write_json(&dir.join("candidate.json"), &record).unwrap();
        let before = fs::read(root.join("layout.json")).unwrap();
        let active = Mutex::new(HashSet::new());
        let order = std::sync::Barrier::new(2);
        let mut ready = record.clone();
        ready["status"] = json!("ready");
        ready["imagePath"] = json!(dir.join("candidate.png").to_string_lossy());
        thread::scope(|scope| {
            let cancellation = scope.spawn(|| {
                if cancel_first {
                    let result = cancel_candidate_files(&active, &dir);
                    order.wait();
                    result
                } else {
                    order.wait();
                    cancel_candidate_files(&active, &dir)
                }
            });
            let completion = scope.spawn(|| {
                if cancel_first {
                    order.wait();
                    finish_candidate_record(&active, &dir, &mut ready)
                } else {
                    let result = finish_candidate_record(&active, &dir, &mut ready);
                    order.wait();
                    result
                }
            });
            cancellation.join().unwrap().unwrap();
            completion.join().unwrap().unwrap();
        });
        let terminal = read_json_value(&dir.join("candidate.json"), "terminal").unwrap();
        assert_eq!(terminal["selected"], false);
        assert_eq!(fs::read(root.join("layout.json")).unwrap(), before);
        if cancel_first {
            assert_eq!(terminal["status"], "cancelled");
            assert!(dir.join("cancel-requested").exists());
            assert!(terminal["imagePath"].is_null());
            assert!(select_candidate_files(&root, "test").is_err());
            assert_eq!(fs::read(root.join("layout.json")).unwrap(), before);
        } else {
            assert_eq!(terminal["status"], "ready");
            assert!(!dir.join("cancel-requested").exists());
            assert!(select_candidate_files(&root, "test").is_ok());
            assert_ne!(fs::read(root.join("layout.json")).unwrap(), before);
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn barrier_cancel_first_is_cancelled_and_unselectable() {
        forced_cancel_completion_order(true);
    }
    #[test]
    fn barrier_complete_first_is_ready_without_marker_and_selectable() {
        forced_cancel_completion_order(false);
    }

}
