//! 版匠 2.0 简明工作台的后端命令：通用 AI 生图、读取图片、保存临时图、导出文件。
//! PSD 由前端直接写出；可选 Photoshop 回读用于核验实际图层与合成预览。
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioImageRequest {
    engine: Option<gemini_studio::Engine>,
    prompt: String,
    #[serde(default)]
    reference_path: Option<String>,
    run_id: String,
    slot: String,
    #[serde(default)]
    image_size: Option<gemini_studio::ImageSize>,
    #[serde(default)]
    aspect_ratio: Option<String>,
    #[serde(default)]
    image_role: Option<gemini_studio::Role>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioImageResult {
    image_path: String,
    job_dir: String,
    elapsed_seconds: u64,
}

fn studio_root(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app_jobs_dir(app)?.join("studio");
    fs::create_dir_all(&path).map_err(|error| format!("无法创建工作目录：{error}"))?;
    Ok(path)
}

fn codex_generated_images_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex").join("generated_images"))
}

/// 允许读取版匠数据/导出目录及 Codex 默认生成图目录中的图片。
fn readable_image_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(path)
        .canonicalize()
        .map_err(|_| "图片不存在或已被移动".to_string())?;
    if !candidate.is_file() || !is_image_path(&candidate) {
        return Err("不是可读取的图片文件".to_string());
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(data) = app.path().app_data_dir() {
        roots.push(data.canonicalize().unwrap_or(data));
    }
    if let Some(dir) = codex_generated_images_dir() {
        roots.push(dir.canonicalize().unwrap_or(dir));
    }
    if let Ok(dir) = export_root(app).and_then(|dir| dir.canonicalize().map_err(|error| error.to_string())) {
        roots.push(dir);
    }
    if roots.iter().any(|root| candidate.starts_with(root)) {
        Ok(candidate)
    } else {
        Err("图片不在版匠可读取的目录中".to_string())
    }
}

// Accept only a complete PNG inside this job or the thread identified by its
// own event stream. Canonicalization prevents symlink and `..` escapes.
fn permitted_png(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    if !roots.iter().any(|root| path.starts_with(root)) || !path.is_file()
        || !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
        || inspect_complete_png_with_alpha(&path, None).is_none() { return None; }
    let decoder = png::Decoder::new(BufReader::new(File::open(&path).ok()?));
    let mut reader = decoder.read_info().ok()?;
    let size = reader.output_buffer_size()?;
    if size > 128_000_000 { return None; }
    reader.next_frame(&mut vec![0; size]).ok()?;
    Some(path)
}

fn thread_from_events(events: &str) -> Option<String> {
    let mut ids = HashSet::new();
    for line in events.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else { continue };
        if value.get("type").and_then(Value::as_str) != Some("thread.started") { continue; }
        let id = value.get("thread_id").and_then(Value::as_str)?;
        if id.len() != 36 || !id.bytes().enumerate().all(|(i, b)| if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_hexdigit() }) { return None; }
        ids.insert(id.to_owned());
    }
    if ids.len() == 1 { ids.into_iter().next() } else { None }
}

fn referenced_png_from_text(text: &str, job_dir: &Path, roots: &[PathBuf], prefixes: &[PathBuf]) -> Option<PathBuf> {
    // Exact values support JSON event paths, quoted relative paths and Markdown.
    let clean = text.trim().trim_matches(|c: char| matches!(c, '`' | '\'' | '"' | '(' | ')' | '[' | ']' | ','));
    let candidate = Path::new(clean);
    let candidate = if candidate.is_absolute() { candidate.to_path_buf() } else { job_dir.join(candidate) };
    if let Some(path) = permitted_png(&candidate, roots) { return Some(path); }
    // For prose, anchor at an allowed absolute root and stop at each .png;
    // this preserves spaces without guessing where a path begins.
    for root in prefixes {
        let prefix = format!("{}/", root.to_string_lossy());
        for (start, _) in text.match_indices(&prefix) {
            let tail = &text[start..];
            for (end, _) in tail.match_indices(".png") {
                if let Some(path) = permitted_png(Path::new(&tail[..end + 4]), roots) { return Some(path); }
            }
        }
    }
    None
}

fn referenced_png_from_json(value: &Value, job_dir: &Path, roots: &[PathBuf], prefixes: &[PathBuf]) -> Option<PathBuf> {
    match value {
        Value::String(s) => referenced_png_from_text(s, job_dir, roots, prefixes),
        Value::Array(items) => items.iter().find_map(|v| referenced_png_from_json(v, job_dir, roots, prefixes)),
        Value::Object(items) => items.values().find_map(|v| referenced_png_from_json(v, job_dir, roots, prefixes)),
        _ => None,
    }
}

fn find_studio_output(job_dir: &Path, generated_dir: Option<&Path>, events: &str, last_message: &str) -> Option<PathBuf> {
    let job_root = job_dir.canonicalize().ok()?;
    let mut roots = vec![job_root.clone()];
    let mut prefixes = vec![job_dir.to_path_buf(), job_root.clone()];
    if let (Some(base), Some(thread)) = (generated_dir, thread_from_events(events)) {
        if let Ok(root) = base.join(&thread).canonicalize() {
            // A malicious thread directory symlink must not widen the allowed root.
            if let Ok(canonical_base) = base.canonicalize() { if root == canonical_base.join(&thread) { prefixes.push(base.join(&thread)); prefixes.push(root.clone()); roots.push(root); } }
        }
    }
    if let Some(path) = permitted_png(&job_dir.join("result.png"), &roots) { return Some(path); }
    for line in events.lines() {
        if let Ok(value) = serde_json::from_str::<Value>(line) {
            if let Some(path) = referenced_png_from_json(&value, &job_root, &roots, &prefixes) { return Some(path); }
        }
    }
    referenced_png_from_text(last_message, &job_root, &roots, &prefixes)
}

#[tauri::command]
pub async fn studio_engine_status(app: AppHandle, engine: Option<gemini_studio::Engine>) -> Result<gemini_studio::EngineStatus, String> {
    tauri::async_runtime::spawn_blocking(move || gemini_studio::status(gemini_studio::Settings::selected(&app, engine)?))
        .await
        .map_err(|_| "引擎检测线程异常".to_string())?
}

fn studio_reference(app: &AppHandle, reference: Option<&str>) -> Result<Option<PathBuf>, String> {
    reference.filter(|path| !path.trim().is_empty())
        .map(|path| readable_image_path(app, path))
        .transpose()
}

fn studio_gemini_reference(reference: Option<&Path>) -> Result<(), String> {
    if let Some(path) = reference {
        let length = fs::metadata(path).map_err(|_| "无法读取参考图")?.len();
        if length == 0 || length > MAX_REFERENCE_BYTES as u64 {
            return Err("参考图为空或超过 20 MB".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn studio_generate_image(
    app: AppHandle,
    request: StudioImageRequest,
) -> Result<StudioImageResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = gemini_studio::Settings::selected(&app, request.engine)?;
        let engine = settings.engine;
        let segment = match engine {
            gemini_studio::Engine::Gemini => gemini_studio::job_segment,
            gemini_studio::Engine::Codex => safe_segment,
        };
        let run_id = segment(&request.run_id)?;
        let slot = segment(&request.slot)?;
        let job_dir = studio_root(&app)?.join("generations").join(&run_id).join(&slot);
        fs::create_dir_all(&job_dir).map_err(|error| format!("无法创建生图目录：{error}"))?;
        studio_check_cancel(&job_dir)?;
        if let gemini_studio::Engine::Gemini = engine {
            let started = Instant::now();
            let config = gemini_studio::Config::from_settings(settings)?;
            let reference = studio_reference(&app, request.reference_path.as_deref())?;
            studio_gemini_reference(reference.as_deref())?;
            let size = request.image_size.unwrap_or_else(|| {
                if slot == "direction" || reference.is_none() {
                    gemini_studio::ImageSize::TwoK
                } else {
                    gemini_studio::ImageSize::OneK
                }
            });
            let image = config.image(&job_dir, &gemini_studio::ImageCall {
                prompt: request.prompt.trim(),
                reference: reference.as_deref(),
                size,
                aspect_ratio: request.aspect_ratio.as_deref(),
                roles: &[request.image_role.unwrap_or(gemini_studio::Role::Any)],
            })?;
            return Ok(StudioImageResult {
                image_path: image.to_string_lossy().into_owned(),
                job_dir: job_dir.to_string_lossy().into_owned(),
                elapsed_seconds: started.elapsed().as_secs(),
            });
        }
        let binary = codex_binary()
            .ok_or_else(|| "未找到 Codex。请先安装并打开 Codex（或 ChatGPT 桌面版）".to_string())?;
        if !codex_login_status(&binary) {
            return Err("Codex 尚未登录，请先打开 Codex 用 ChatGPT 账号登录".to_string());
        }
        if request.prompt.trim().chars().count() < 4 || request.prompt.len() > 16_000 {
            return Err("描述太短或太长".to_string());
        }
        let desired_path = job_dir.join("result.png");
        let reference = match &request.reference_path {
            Some(path) if !path.trim().is_empty() => Some(readable_image_path(&app, path)?),
            _ => None,
        };
        let worker_prompt = format!(
            "请使用已安装的 imagegen skill 和 Image Gen 工具完成这一项任务。不得调用外部中转站或其他付费图像接口。\n\n{}\n\n要求：只生成 1 张图。生成结束后，把最终位图保存或复制到这个绝对路径：{}。完成前确认该文件真实存在。最终回复只写这一张图片的绝对路径。",
            request.prompt.trim(),
            desired_path.to_string_lossy()
        );
        let prompt_path = job_dir.join("worker-prompt.txt");
        fs::write(&prompt_path, &worker_prompt).map_err(|error| format!("无法保存生图要求：{error}"))?;
        atomic_write_json(
            &job_dir.join("request.json"),
            &json!({
                "schema_version": "banjiang-studio-image.v2",
                "slot": slot,
                "prompt": request.prompt,
                "reference_path": reference,
                "expected_image_path": desired_path,
            }),
        )?;
        let stdout_path = job_dir.join("codex-events.jsonl");
        let worker_request = CodexImageWorkerRequest {
            binary_path: binary.to_string_lossy().to_string(),
            work_dir: job_dir.to_string_lossy().to_string(),
            prompt_path: prompt_path.to_string_lossy().to_string(),
            last_message_path: job_dir.join("last-message.txt").to_string_lossy().to_string(),
            stdout_path: stdout_path.to_string_lossy().to_string(),
            stderr_path: job_dir.join("codex-stderr.log").to_string_lossy().to_string(),
            cancellation_path: Some(job_dir.join("cancel").to_string_lossy().to_string()),
            reference_path: reference.as_ref().map(|path| path.to_string_lossy().to_string()),
        };
        let started = Instant::now();
        studio_check_cancel(&job_dir)?;
        let run = run_codex_via_helper(
            &worker_request,
            &job_dir.join("worker-request.json"),
            &desired_path,
            None,
            "这张图",
            |_, _| {},
        );
        // Recover only paths explicitly reported by this worker or its expected output.
        let events = fs::read_to_string(&stdout_path).unwrap_or_default();
        let last_message = fs::read_to_string(&worker_request.last_message_path).unwrap_or_default();
        let image_path = find_studio_output(&job_dir, codex_generated_images_dir().as_deref(), &events, &last_message);
        let Some(found) = image_path else {
            return Err(match run {
                Err(error) => error,
                Ok(()) => format!("Codex 已结束，但没有找到本任务的有效 PNG。记录在 {}", job_dir.to_string_lossy()),
            });
        };
        studio_check_cancel(&job_dir)?;
        if found != desired_path {
            fs::copy(&found, &desired_path).map_err(|error| format!("无法保存生成的图片：{error}"))?;
        }
        Ok(StudioImageResult {
            image_path: desired_path.to_string_lossy().to_string(),
            job_dir: job_dir.to_string_lossy().to_string(),
            elapsed_seconds: started.elapsed().as_secs(),
        })
    })
    .await
    .map_err(|error| format!("生图线程异常：{error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioAskRequest {
    #[serde(default)]
    codex_only: bool,
    prompt: String,
    #[serde(default)]
    reference_path: Option<String>,
    run_id: String,
    #[serde(default)]
    response_format: Option<StudioResponseFormat>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum StudioResponseFormat {
    Text,
    Json,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioSplitRequest {
    engine: Option<gemini_studio::Engine>,
    reference_path: String,
    run_id: String,
    slot: String,
    mode: gemini_studio::SplitMode,
    #[serde(default)]
    image_size: gemini_studio::ImageSize,
    layers: Vec<gemini_studio::LayerSpec>,
}

#[test]
fn split_request_defaults_only_omitted_size_to_one_k() {
    let mut input = json!({
        "referencePath": "fixture.png", "runId": "fixture", "slot": "layers",
        "mode": "joint", "layers": [],
    });
    let parse = |body: &Value| serde_json::from_value::<StudioSplitRequest>(body.clone());
    assert_eq!(json!(parse(&input).unwrap().image_size), "1K");
    for size in ["1K", "2K", "4K"] {
        input["imageSize"] = json!(size);
        assert_eq!(json!(parse(&input).unwrap().image_size), size);
    }
    for invalid in [json!("3K"), json!("4k"), json!(4096), Value::Null] {
        input["imageSize"] = invalid;
        assert!(parse(&input).is_err());
    }
}

#[tauri::command]
pub async fn studio_split_layers(
    app: AppHandle,
    request: StudioSplitRequest,
) -> Result<gemini_studio::SplitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = gemini_studio::Settings::selected(&app, request.engine)?;
        if !matches!(settings.engine, gemini_studio::Engine::Gemini) {
            return Err("联合拆层和并行拆层需要启用 Gemini 引擎".into());
        }
        let config = gemini_studio::Config::from_settings(settings)?;
        let reference = readable_image_path(&app, &request.reference_path)?;
        studio_gemini_reference(Some(&reference))?;
        let job_dir = studio_root(&app)?.join("generations")
            .join(gemini_studio::job_segment(&request.run_id)?)
            .join(gemini_studio::job_segment(&request.slot)?);
        fs::create_dir_all(&job_dir).map_err(|_| "无法创建拆层目录")?;
        config.split(&job_dir, &reference, request.mode, request.image_size, &request.layers)
    })
    .await
    .map_err(|error| format!("拆层线程异常：{error}"))?
}

/// 按工作台引擎配置执行文字识别或图层规划。
#[tauri::command]
pub async fn studio_ask(app: AppHandle, request: StudioAskRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pilot = gemini_studio::Settings::pilot(&app);
        if request.codex_only && !pilot { return Err("试用版标识异常，已停止规划".into()); }
        let settings = gemini_studio::Settings::selected(&app, pilot.then_some(gemini_studio::Engine::Codex))?;
        if let gemini_studio::Engine::Gemini = settings.engine {
            let config = gemini_studio::Config::from_settings(settings)?;
            let run_id = gemini_studio::job_segment(&request.run_id)?;
            let job_dir = studio_root(&app)?.join("asks").join(run_id);
            fs::create_dir_all(&job_dir).map_err(|_| "无法创建规划目录")?;
            let reference = studio_reference(&app, request.reference_path.as_deref())?;
            studio_gemini_reference(reference.as_deref())?;
            let as_json = request.response_format == Some(StudioResponseFormat::Json);
            return config.ask(&job_dir, request.prompt.trim(), reference.as_deref(), as_json);
        }
        if request.response_format == Some(StudioResponseFormat::Json) {
            return Err("结构化响应需要启用 Gemini 引擎".into());
        }
        let binary = codex_binary()
            .ok_or_else(|| "未找到 Codex。请先安装并打开 Codex（或 ChatGPT 桌面版）".to_string())?;
        if !codex_login_status(&binary) {
            return Err("Codex 尚未登录，请先打开 Codex 用 ChatGPT 账号登录".to_string());
        }
        let run_id = safe_segment(&request.run_id)?;
        let cancellation = if pilot {
            let marker = studio_root(&app)?.join("generations").join(gemini_studio::job_segment(&request.run_id)?).join("plan");
            studio_check_cancel(&marker)?;
            Some(marker.join("cancel").to_string_lossy().into_owned())
        } else { None };
        let job_dir = studio_root(&app)?.join("asks").join(&run_id);
        fs::create_dir_all(&job_dir).map_err(|error| format!("无法创建任务目录：{error}"))?;
        let reference = match &request.reference_path {
            Some(path) if !path.trim().is_empty() => Some(readable_image_path(&app, path)?),
            _ => None,
        };
        let prompt_path = job_dir.join("worker-prompt.txt");
        fs::write(&prompt_path, request.prompt.trim()).map_err(|error| format!("无法保存要求：{error}"))?;
        let last_message = job_dir.join("last-message.txt");
        let worker_request = CodexImageWorkerRequest {
            binary_path: binary.to_string_lossy().to_string(),
            work_dir: job_dir.to_string_lossy().to_string(),
            prompt_path: prompt_path.to_string_lossy().to_string(),
            last_message_path: last_message.to_string_lossy().to_string(),
            stdout_path: job_dir.join("codex-events.jsonl").to_string_lossy().to_string(),
            stderr_path: job_dir.join("codex-stderr.log").to_string_lossy().to_string(),
            cancellation_path: cancellation,
            reference_path: reference.as_ref().map(|path| path.to_string_lossy().to_string()),
        };
        // 期望输出指向一个永远不会出现的文件，助手会一直等到 Codex 正常结束
        let never = job_dir.join("never.png");
        run_codex_via_helper(&worker_request, &job_dir.join("worker-request.json"), &never, None, "文字识别", |_, _| {})?;
        let answer = fs::read_to_string(&last_message).map_err(|_| "Codex 没有返回内容".to_string())?;
        Ok(answer.trim().to_string())
    })
    .await
    .map_err(|error| format!("识别线程异常：{error}"))?
}

/// 兼容旧前端调用名，按当前工作台引擎配置分发。
#[tauri::command]
pub async fn studio_ask_codex(app: AppHandle, request: StudioAskRequest) -> Result<String, String> {
    studio_ask(app, request).await
}

/// 取消正在进行的生图或拆层（写入取消标记，由助手轮询）
fn studio_check_cancel(job_dir: &Path) -> Result<(), String> {
    if job_dir.join("cancel").exists() { Err("生图已取消".to_string()) } else { Ok(()) }
}

fn studio_mark_cancel(job_dir: &Path) -> Result<(), String> {
    // Cancellation may arrive before the worker has created its directory.
    fs::create_dir_all(job_dir).map_err(|error| format!("无法创建取消标记目录：{error}"))?;
    fs::write(job_dir.join("cancel"), b"cancel").map_err(|error| format!("无法取消：{error}"))
}

fn cancel_job_dir(root: &Path, run_id: &str, slot: &str,
    engine: impl FnOnce() -> Result<gemini_studio::Engine, String>,
) -> Result<PathBuf, String> {
    let run = safe_segment(run_id)?;
    let name = safe_segment(slot)?;
    // Both engines address exact IDs identically. A settings edit mid-flight
    // must not disable cancellation. Only legacy Codex IDs need normalization.
    if (run != run_id || name != slot) && engine()? != gemini_studio::Engine::Codex {
        return Err("Gemini 任务编号无效".into());
    }
    Ok(root.join("generations").join(run).join(name))
}

#[tauri::command]
pub fn studio_cancel_image(app: AppHandle, run_id: String, slot: String) -> Result<(), String> {
    let job_dir = cancel_job_dir(&studio_root(&app)?, &run_id, &slot,
        || Ok(gemini_studio::Settings::read(&app)?.engine))?;
    gemini_studio::with_cancel_lock(|| studio_mark_cancel(&job_dir))
}

#[cfg(test)]
mod studio_cancel_tests {
    use super::*;
    #[test]
    fn cancel_survives_invalid_settings_and_preserves_legacy_codex_ids() {
        let root = Path::new("studio");
        let expected = root.join("generations/job-1/layers");
        assert_eq!(cancel_job_dir(root, "job-1", "layers", || Err("配置损坏".into())).unwrap(), expected);
        assert_eq!(cancel_job_dir(root, "job-1", "la/yers", || Ok(gemini_studio::Engine::Codex)).unwrap(), expected);
        assert!(cancel_job_dir(root, "job-1", "la/yers", || Ok(gemini_studio::Engine::Gemini)).is_err());
    }
    #[test]
    fn studio_early_cancel_survives_worker_directory_creation() {
        let dir = std::env::temp_dir().join(format!("banjiang-early-cancel-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        assert!(studio_check_cancel(&dir).is_ok());
        studio_mark_cancel(&dir).unwrap();
        fs::create_dir_all(&dir).unwrap();
        assert!(studio_check_cancel(&dir).is_err());
        studio_mark_cancel(&dir).unwrap();
        assert!(studio_check_cancel(&dir).is_err());
        fs::remove_file(dir.join("cancel")).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

#[tauri::command]
pub fn studio_read_image(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let path = readable_image_path(&app, &path)?;
    let bytes = fs::read(&path).map_err(|error| format!("无法读取图片：{error}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

fn percent_decode(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).map_err(|_| "文件名编码错误".to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "文件名编码错误".to_string())?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "文件名编码错误".to_string())
}

fn header_text(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let value = request
        .headers()
        .get(name)
        .ok_or_else(|| format!("缺少 {name}"))?
        .to_str()
        .map_err(|_| format!("{name} 编码错误"))?;
    percent_decode(value)
}

fn safe_file_name(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|character| if matches!(character, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || character.is_control() { '_' } else { character })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').chars().take(120).collect::<String>();
    if trimmed.is_empty() { "版匠开源版导出".to_string() } else { trimmed }
}

fn raw_body<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.as_slice()),
        _ => Err("数据格式错误：需要二进制内容".to_string()),
    }
}

/// 保存一张临时图（参考图、元素裁切）到版匠数据目录，返回路径
#[tauri::command]
pub fn studio_save_temp_image(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = raw_body(&request)?;
    if bytes.is_empty() || bytes.len() > 40 * 1024 * 1024 {
        return Err("图片为空或超过 40 MB".to_string());
    }
    let name = safe_file_name(&header_text(&request, "x-name").unwrap_or_else(|_| "image.png".to_string()));
    let extension = image_extension(bytes).unwrap_or("png");
    let directory = studio_root(&app)?.join("temp");
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建临时目录：{error}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let stem = Path::new(&name).file_stem().and_then(|value| value.to_str()).unwrap_or("image");
    let ascii_stem: String = stem.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(40).collect();
    let path = directory.join(format!("{}-{}.{}", if ascii_stem.is_empty() { "image" } else { &ascii_stem }, stamp, extension));
    fs::write(&path, bytes).map_err(|error| format!("无法保存图片：{error}"))?;
    Ok(path.to_string_lossy().to_string())
}

pub(crate) fn export_root(app: &AppHandle) -> Result<PathBuf, String> {
    let documents = app
        .path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|error| format!("无法定位文稿目录：{error}"))?;
    Ok(documents.join("版匠开源版导出"))
}

/// 导出文件到 文稿/版匠开源版导出/<文件夹>/<文件名>，同名自动加序号
#[tauri::command]
pub fn studio_export_file(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = raw_body(&request)?;
    if bytes.is_empty() {
        return Err("导出内容为空".to_string());
    }
    let folder = safe_file_name(&header_text(&request, "x-folder")?);
    let filename = safe_file_name(&header_text(&request, "x-filename")?);
    let directory = export_root(&app)?.join(folder);
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建导出目录：{error}"))?;
    let stem = Path::new(&filename).file_stem().and_then(|value| value.to_str()).unwrap_or("版匠开源版导出").to_string();
    let extension = Path::new(&filename).extension().and_then(|value| value.to_str()).unwrap_or("bin").to_string();
    let mut path = directory.join(format!("{stem}.{extension}"));
    let mut counter = 2;
    while path.exists() {
        path = directory.join(format!("{stem}-{counter}.{extension}"));
        counter += 1;
    }
    let temporary = path.with_extension(format!("{extension}.partial"));
    fs::write(&temporary, bytes).map_err(|error| format!("无法写入导出文件：{error}"))?;
    fs::rename(&temporary, &path).map_err(|error| format!("无法保存导出文件：{error}"))?;
    Ok(path.to_string_lossy().to_string())
}

fn exported_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let root = export_root(app)?;
    let root = root.canonicalize().unwrap_or(root);
    let candidate = PathBuf::from(path).canonicalize().map_err(|_| "文件不存在".to_string())?;
    if candidate.starts_with(&root) {
        Ok(candidate)
    } else {
        Err("只能打开版匠开源版导出目录中的文件".to_string())
    }
}

const STUDIO_VERIFY_TIMEOUT_SECONDS: u64 = 65;
static STUDIO_VERIFY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioVerifyExpected {
    sha256: String,
    width: u32,
    height: u32,
    art_layer_count: usize,
    group_count: usize,
    editable_text_layer_count: usize,
    hidden_text_layer_count: usize,
}

/// Gate the actual native callback, so a different file can never start Photoshop.
fn studio_with_expected_source<T>(
    expected: &StudioVerifyExpected, source_hash: &str, width: u32, height: u32,
    native: impl FnOnce() -> Result<T, (String, String)>,
) -> Result<T, (String, String)> {
    if expected.sha256.len() != 64 || !expected.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        || expected.width == 0 || expected.height == 0 || expected.width > 30_000 || expected.height > 30_000
        || expected.art_layer_count == 0 || expected.art_layer_count > 10_000 || expected.group_count > 10_000
        || expected.art_layer_count.saturating_add(expected.group_count) > 10_000
        || expected.editable_text_layer_count > expected.art_layer_count
        || expected.hidden_text_layer_count > expected.editable_text_layer_count
    {
        return Err(("invalid_expected".to_string(), "导出结构预期无效：请提供本次 PSD 的 SHA256、有效尺寸与图层数量。".to_string()));
    }
    if !expected.sha256.eq_ignore_ascii_case(source_hash) {
        return Err(("source_sha256_mismatch".to_string(), "PSD 指纹与本次导出预期不一致；未启动 Photoshop，本次未核验。".to_string()));
    }
    if expected.width != width || expected.height != height {
        return Err(("structure_mismatch".to_string(), "PSD 文件头尺寸与本次导出预期不一致；未启动 Photoshop，本次未核验。".to_string()));
    }
    native()
}

fn studio_expected_structure_valid(native: &Value, expected: &StudioVerifyExpected) -> Result<(), String> {
    let mut differences = Vec::new();
    for (field, count, label) in [
        ("width", expected.width as u64, "宽度"),
        ("height", expected.height as u64, "高度"),
        ("artLayerCount", expected.art_layer_count as u64, "普通图层数"),
        ("groupCount", expected.group_count as u64, "图层组数"),
        ("editableTextLayerCount", expected.editable_text_layer_count as u64, "可编辑文字层数"),
    ] {
        if native["document"][field].as_f64() != Some(count as f64) {
            differences.push(format!("{label}预期 {count}，实际 {}", native["document"][field]));
        }
    }
    let hidden = native["editableTexts"].as_array().and_then(|texts| {
        if texts.iter().all(|text| text["visible"].is_boolean()) {
            Some(texts.iter().filter(|text| text["visible"] == false).count())
        } else { None }
    });
    if hidden != Some(expected.hidden_text_layer_count) {
        differences.push(format!("隐藏文字层数预期 {}，实际 {}", expected.hidden_text_layer_count,
            hidden.map(|count| count.to_string()).unwrap_or_else(|| "未返回完整显隐状态".to_string())));
    }
    if differences.is_empty() { Ok(()) } else {
        Err(format!("Photoshop 回读结构与本次导出预期不一致：{}。", differences.join("；")))
    }
}

/// The caller supplies an existing export, never an arbitrary input or output path.
fn studio_psd_source(root: &Path, input: &Path) -> Result<(PathBuf, u32, u32), String> {
    let root = root.canonicalize().map_err(|_| "版匠开源版导出目录不存在".to_string())?;
    let source = input.canonicalize().map_err(|_| "导出的 PSD 不存在或已被移动".to_string())?;
    if !source.starts_with(&root) || !source.is_file()
        || !source.extension().and_then(|value| value.to_str()).map(|value| value.eq_ignore_ascii_case("psd")).unwrap_or(false)
    {
        return Err("只能核验版匠开源版导出目录中的 PSD 文件".to_string());
    }
    let mut header = [0u8; 26];
    File::open(&source).and_then(|mut file| file.read_exact(&mut header))
        .map_err(|error| format!("无法读取 PSD 文件头：{error}"))?;
    if &header[..4] != b"8BPS" || header[4..6] != [0, 1] {
        return Err("文件不是受支持的 PSD 格式".to_string());
    }
    let height = u32::from_be_bytes(header[14..18].try_into().unwrap());
    let width = u32::from_be_bytes(header[18..22].try_into().unwrap());
    if width == 0 || height == 0 || width > 30_000 || height > 30_000 {
        return Err("PSD 画布尺寸无效".to_string());
    }
    Ok((source, width, height))
}

/// Require regular, non-symlink evidence in the same canonical export directory.
fn studio_evidence_file(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| format!("核验文件不存在：{error}"))?;
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || !canonical.starts_with(root) {
        return Err("核验文件超出导出目录或不是普通文件".to_string());
    }
    Ok(canonical)
}

fn studio_native_receipt_valid(value: &Value, run_id: &str, source: &Path, source_hash: &str, width: u32, height: u32) -> Result<(), String> {
    if value["schema"] != "banjiang-studio-psd-native.v1" || value["runId"] != run_id
        || value["sourcePsd"].as_str() != source.to_str() || value["sourceSha256"] != source_hash
    {
        return Err("Photoshop 回读记录与本轮 PSD 不一致".to_string());
    }
    if value["status"] != "rendered" {
        return Err(value["message"].as_str().unwrap_or("Photoshop 没有完成本次回读").to_string());
    }
    if value["cleanup"]["ownedDocumentsRemaining"] != 0 || value["cleanup"]["userDocumentsUnchanged"] != true
        || value["cleanup"]["preferencesRestored"] != true || value["cleanup"]["activeDocumentRestored"] != true
    {
        return Err("Photoshop 文档清理或原有文档状态未确认，不能标为已核验".to_string());
    }
    if value["document"]["width"].as_f64() != Some(width as f64)
        || value["document"]["height"].as_f64() != Some(height as f64)
    {
        return Err("Photoshop 回读尺寸与 PSD 文件头不一致".to_string());
    }
    let layers = value["layers"].as_array().ok_or("Photoshop 未返回图层清单")?;
    let groups = value["groups"].as_array().ok_or("Photoshop 未返回图层组清单")?;
    let texts = value["editableTexts"].as_array().ok_or("Photoshop 未返回可编辑文字清单")?;
    if layers.is_empty() || value["document"]["layerCount"].as_u64() != Some(layers.len() as u64)
        || value["document"]["groupCount"].as_u64() != Some(groups.len() as u64)
        || value["document"]["editableTextLayerCount"].as_u64() != Some(texts.len() as u64)
        || value["render"]["fromActualLayers"] != true
    {
        return Err("Photoshop 图层清单或实际图层合成证据不完整".to_string());
    }
    Ok(())
}

fn studio_verify_psd_inner(app: &AppHandle, path: &str, expected: StudioVerifyExpected) -> Result<Value, String> {
    let root = export_root(app)?.canonicalize().map_err(|_| "版匠开源版导出目录不存在".to_string())?;
    let (source, width, height) = studio_psd_source(&root, Path::new(path))?;
    let before_hash = file_sha256(&source)?;
    let parent = source.parent().ok_or("PSD 导出目录无效")?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let run_id = format!("{}-{stamp}", std::process::id());
    // A freshly created directory prevents stale receipts and script-path symlinks.
    let run = parent.join(format!(".版匠核验-{run_id}"));
    fs::create_dir(&run).map_err(|error| format!("无法创建本次核验目录：{error}"))?;
    let preview = parent.join(format!("Photoshop回读-{run_id}.png"));
    let report = parent.join(format!("Photoshop核验-{run_id}.json"));
    let native_report = run.join("native-result.json");
    let cancelled = run.join("cancelled");
    let started = Instant::now();
    let mut result = json!({
        "schema": "banjiang-studio-psd-verification.v1", "runId": run_id,
        "status": "not_verified", "structureVerified": false,
        "visualComparisonRequired": true, "visualSimilarity": {"status": "not_compared", "matchesReference": null},
        "exportAvailable": true, "sourcePsd": source, "sourceSha256": before_hash,
        "expected": expected,
        "sourceSha256After": null, "sourceUnchanged": null,
        "previewPath": null, "previewSha256": null, "reportPath": report,
        "nativeReportPath": null, "document": null, "layers": [], "editableTexts": [], "groups": [],
        "reasonCode": null, "message": "PSD 已导出，尚未经过 Photoshop 回读核验。",
        "timeoutSeconds": STUDIO_VERIFY_TIMEOUT_SECONDS, "automaticRetry": false,
    });

    let execution: Result<Value, (String, String)> = studio_with_expected_source(&expected, &before_hash, width, height, || {
        let _lease = STUDIO_VERIFY_LOCK.try_lock().map_err(|_| (
            "photoshop_busy".to_string(), "已有 Photoshop 回读正在执行；PSD 已导出，本次未核验。".to_string(),
        ))?;
        #[cfg(not(target_os = "macos"))]
        return Err(("unsupported_platform".to_string(), "当前仅支持 macOS Photoshop 回读；PSD 已导出。".to_string()));
        #[cfg(target_os = "macos")]
        {
            native_stop::ensure_ready(&source).map_err(|error| ("photoshop_host_unconfirmed".to_string(), error))?;
            // Reserve our own new preview; never overwrite a previous preview or a user's file.
            fs::OpenOptions::new().write(true).create_new(true).open(&preview)
                .map_err(|error| ("output_unavailable".to_string(), error.to_string()))?;
            let deadline = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() + 60_000;
            let request = json!({
                "runId": run_id, "sourcePsd": source, "sourceSha256": before_hash,
                "previewPath": preview, "resultPath": native_report, "cancelPath": cancelled,
                "deadlineUnixMs": deadline,
            });
            let request_literal = serde_json::to_string(&request).map_err(|error| ("request_invalid".to_string(), error.to_string()))?;
            let jsx = run.join("verify.jsx");
            let script = include_str!("../resources/verify_studio_psd.jsx").replace("__STUDIO_VERIFY_REQUEST__", &request_literal);
            fs::write(&jsx, photoshop_ascii_source(&script)).map_err(|error| ("script_unavailable".to_string(), error.to_string()))?;
            let url = Url::from_file_path(&jsx).map_err(|_| ("script_unavailable".to_string(), "无法编码 Photoshop 核验脚本路径".to_string()))?;
            let runner = run.join("run.applescript");
            fs::write(&runner, format!(
                "with timeout of 60 seconds\n tell application id \"com.adobe.Photoshop\"\n  do javascript \"$.evalFile(decodeURI('{}'))\"\n end tell\nend timeout\n",
                url.path().replace('\'', "%27"),
            )).map_err(|error| ("script_unavailable".to_string(), error.to_string()))?;
            let command = native_stop::photoshop_command(&runner, 58)
                .map_err(|error| ("guard_unavailable".to_string(), error))?;
            let called = run_timed_command_to_files(
                command, STUDIO_VERIFY_TIMEOUT_SECONDS, "Photoshop 回读", "",
                &run.join("stdout.log"), &run.join("stderr.log"), |_| {},
            );
            if let Err(error) = called {
                // Stopping osascript does not stop Photoshop. A queued JSX checks this
                // marker/deadline before touching documents and before writing a preview.
                let _ = fs::write(&cancelled, b"cancelled");
                result["callError"] = json!(error);
                return Err(("photoshop_call_failed".to_string(),
                    "未能完成 Photoshop 回读。PSD 已保存，本次未核验；可用“用 Photoshop 打开”查看，详细原因已保存在核验记录中。".to_string()));
            }
            studio_evidence_file(&root, &native_report).map_err(|error| ("native_receipt_missing".to_string(), error))?;
            if fs::metadata(&native_report).map(|metadata| metadata.len()).unwrap_or(u64::MAX) > 8 * 1024 * 1024 {
                return Err(("native_receipt_invalid".to_string(), "Photoshop 回读记录过大".to_string()));
            }
            let native: Value = serde_json::from_slice(&fs::read(&native_report)
                .map_err(|error| ("native_receipt_missing".to_string(), error.to_string()))?)
                .map_err(|error| ("native_receipt_invalid".to_string(), error.to_string()))?;
            result["nativeReportPath"] = json!(native_report);
            // Preserve what Photoshop actually found even when it silently flattened
            // the file or otherwise lost part of the expected export structure.
            for field in ["document", "layers", "editableTexts", "groups", "render", "cleanup"] {
                result[field] = native[field].clone();
            }
            if native["status"] == "rendered" {
                studio_expected_structure_valid(&native, &expected)
                    .map_err(|error| ("structure_mismatch".to_string(), error))?;
            }
            studio_native_receipt_valid(&native, &run_id, &source, &before_hash, width, height).map_err(|error| {
                let code = native["reasonCode"].as_str().unwrap_or("native_receipt_invalid");
                let message = match code {
                    "source_already_open" => "该 PSD 已在 Photoshop 中打开，请先自行关闭，再进行回读核验；现有文档保持原样。".to_string(),
                    "cancelled_or_timed_out" => "Photoshop 回读已超时，PSD 已导出，本次未核验。".to_string(),
                    _ => format!("Photoshop 本次未完成核验：{error}"),
                };
                (code.to_string(), message)
            })?;
            let image = studio_evidence_file(&root, &preview).map_err(|error| ("preview_missing".to_string(), error))?;
            if native["previewPath"].as_str() != image.to_str() {
                return Err(("preview_unbound".to_string(), "Photoshop 预览未绑定本次输出路径".to_string()));
            }
            let decoder = png::Decoder::new(BufReader::new(File::open(&image)
                .map_err(|error| ("preview_invalid".to_string(), error.to_string()))?));
            let mut reader = decoder.read_info().map_err(|error| ("preview_invalid".to_string(), error.to_string()))?;
            if reader.info().width != width || reader.info().height != height {
                return Err(("preview_dimensions_mismatch".to_string(), "Photoshop PNG 尺寸与 PSD 不一致".to_string()));
            }
            while reader.next_row().map_err(|error| ("preview_invalid".to_string(), error.to_string()))?.is_some() {}
            reader.finish().map_err(|error| ("preview_invalid".to_string(), error.to_string()))?;
            Ok(native)
        }
    });

    let after_hash = file_sha256(&source);
    result["sourceSha256After"] = json!(after_hash.as_ref().ok());
    result["sourceUnchanged"] = json!(after_hash.as_ref().map(|hash| hash == &before_hash).unwrap_or(false));
    match execution {
        Ok(native) if result["sourceUnchanged"] == true => {
            result["status"] = json!("structure_verified_visual_pending");
            result["structureVerified"] = json!(true);
            result["visualSimilarity"]["status"] = json!("comparison_required");
            result["previewPath"] = json!(preview);
            result["previewSha256"] = json!(file_sha256(&preview)?);
            for field in ["document", "layers", "editableTexts", "groups", "render", "cleanup"] {
                result[field] = native[field].clone();
            }
            result["message"] = json!("Photoshop 已回读实际图层，结构核验通过；与原设计的视觉相似度仍需比较。核验没有保存或更新源 PSD。");
        }
        Ok(_) => {
            result["reasonCode"] = json!("source_changed");
            result["message"] = json!("核验期间 PSD 文件发生变化或无法读取；本次结果无效，请使用当前导出文件重新核验。");
        }
        Err((code, message)) => {
            result["reasonCode"] = json!(code);
            result["message"] = json!(message);
        }
    }
    result["elapsedMs"] = json!(started.elapsed().as_millis());
    result["completedAtUnixMs"] = json!(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());
    // No unverified preview is exposed. Keep any nonempty failed output for diagnosis;
    // a late Photoshop call has a unique path and can never replace a later result.
    if result["structureVerified"] != true && fs::metadata(&preview).map(|metadata| metadata.len() == 0).unwrap_or(false) {
        let _ = fs::remove_file(&preview);
    }
    fs::OpenOptions::new().write(true).create_new(true).open(&report)
        .map_err(|error| format!("无法保存本次核验记录：{error}"))?;
    atomic_write_json(&report, &result)?;
    studio_evidence_file(&root, &report)?;
    Ok(result)
}

/// Optional native verification. A failure never revokes an already exported PSD.
#[tauri::command]
pub async fn studio_verify_psd(app: AppHandle, path: String, expected: StudioVerifyExpected) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || studio_verify_psd_inner(&app, &path, expected))
        .await.map_err(|error| format!("Photoshop 核验线程异常：{error}"))?
}

#[cfg(test)]
mod studio_verify_tests {
    use super::*;

    #[test]
    fn flattened_native_structure_does_not_satisfy_export_expectation() {
        let expected = StudioVerifyExpected {
            sha256: "a".repeat(64), width: 640, height: 480, art_layer_count: 3,
            group_count: 1, editable_text_layer_count: 1, hidden_text_layer_count: 1,
        };
        let source = Path::new("/exports/source.psd");
        let flattened = json!({
            "schema":"banjiang-studio-psd-native.v1", "runId":"run", "sourcePsd":source,
            "sourceSha256":expected.sha256, "status":"rendered", "layers":[{"kind":"pixel"}],
            "groups":[], "editableTexts":[],
            "document":{"width":640,"height":480,"layerCount":1,"artLayerCount":1,"groupCount":0,"editableTextLayerCount":0},
            "render":{"fromActualLayers":true},
            "cleanup":{"ownedDocumentsRemaining":0,"userDocumentsUnchanged":true,"preferencesRestored":true,"activeDocumentRestored":true}
        });
        // The old self-consistency check accepts a flattened native document.
        assert!(studio_native_receipt_valid(&flattened, "run", source, &expected.sha256, 640, 480).is_ok());
        let mismatch = studio_expected_structure_valid(&flattened, &expected).unwrap_err();
        assert!(mismatch.contains("普通图层数预期 3，实际 1"));
        assert!(mismatch.contains("隐藏文字层数预期 1，实际 0"));
        let correct = json!({
            "document":{"width":640,"height":480,"artLayerCount":3,"groupCount":1,"editableTextLayerCount":1},
            "editableTexts":[{"visible":false}]
        });
        assert!(studio_expected_structure_valid(&correct, &expected).is_ok());
    }

    #[test]
    fn mismatched_sha_never_invokes_the_native_callback() {
        let mut expected: StudioVerifyExpected = serde_json::from_value(json!({
            "sha256":"a".repeat(64), "width":640, "height":480, "artLayerCount":3,
            "groupCount":1, "editableTextLayerCount":1, "hiddenTextLayerCount":1,
        })).unwrap();
        let native_calls = std::cell::Cell::new(0);
        let mismatch = studio_with_expected_source(&expected, &"b".repeat(64), 640, 480, || {
            native_calls.set(native_calls.get() + 1); Ok(())
        });
        assert_eq!(mismatch.unwrap_err().0, "source_sha256_mismatch");
        assert_eq!(native_calls.get(), 0);
        assert!(studio_with_expected_source(&expected, &expected.sha256, 640, 480, || {
            native_calls.set(native_calls.get() + 1); Ok(())
        }).is_ok());
        assert_eq!(native_calls.get(), 1);
        expected.hidden_text_layer_count = 2;
        assert_eq!(studio_with_expected_source(&expected, &expected.sha256, 640, 480, || {
            native_calls.set(native_calls.get() + 1); Ok(())
        }).unwrap_err().0, "invalid_expected");
        assert_eq!(native_calls.get(), 1);
    }

    #[test]
    fn exported_psd_boundary_rejects_symlink_escape_and_false_extension() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let base = std::env::temp_dir().join(format!("studio-verify-{stamp}"));
        let root = base.join("exports");
        fs::create_dir_all(&root).unwrap();
        let mut header = [0u8; 26];
        header[..6].copy_from_slice(b"8BPS\0\x01");
        header[14..18].copy_from_slice(&480u32.to_be_bytes());
        header[18..22].copy_from_slice(&640u32.to_be_bytes());
        fs::write(root.join("source.psd"), header).unwrap();
        fs::write(base.join("outside.psd"), header).unwrap();
        fs::write(root.join("fake.psd"), b"not a PSD").unwrap();
        assert_eq!(studio_psd_source(&root, &root.join("source.psd")).unwrap().1, 640);
        assert!(studio_psd_source(&root, &base.join("outside.psd")).is_err());
        assert!(studio_psd_source(&root, &root.join("fake.psd")).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("outside.psd"), root.join("escape.psd")).unwrap();
            assert!(studio_psd_source(&root, &root.join("escape.psd")).is_err());
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn native_receipt_requires_matching_source_complete_layers_and_cleanup() {
        let source = Path::new("/exports/source.psd");
        let good = json!({
            "schema":"banjiang-studio-psd-native.v1", "runId":"run", "sourcePsd":source,
            "sourceSha256":"hash", "status":"rendered", "layers":[{"kind":"text"}], "groups":[],
            "editableTexts":[{"contents":"纸"}],
            "document":{"width":640,"height":480,"layerCount":1,"groupCount":0,"editableTextLayerCount":1},
            "render":{"fromActualLayers":true},
            "cleanup":{"ownedDocumentsRemaining":0,"userDocumentsUnchanged":true,"preferencesRestored":true,"activeDocumentRestored":true}
        });
        assert!(studio_native_receipt_valid(&good, "run", source, "hash", 640, 480).is_ok());
        assert!(studio_native_receipt_valid(&good, "other-run", source, "hash", 640, 480).is_err());
        assert!(studio_native_receipt_valid(&good, "run", source, "changed-hash", 640, 480).is_err());
        let mut incomplete = good.clone();
        incomplete["cleanup"]["ownedDocumentsRemaining"] = json!(1);
        assert!(studio_native_receipt_valid(&incomplete, "run", source, "hash", 640, 480).is_err());
        incomplete = good;
        incomplete["document"]["layerCount"] = json!(2);
        assert!(studio_native_receipt_valid(&incomplete, "run", source, "hash", 640, 480).is_err());
    }
}

/// 在访达/资源管理器中显示，或直接用默认程序打开（例如用 Photoshop 打开 PSD）
#[tauri::command]
pub fn studio_reveal(app: AppHandle, path: String, open: bool) -> Result<(), String> {
    let path = exported_path(&app, &path)?;
    #[cfg(target_os = "macos")]
    let status = if open {
        Command::new("/usr/bin/open").arg(&path).status()
    } else {
        Command::new("/usr/bin/open").arg("-R").arg(&path).status()
    };
    #[cfg(target_os = "windows")]
    let status = if open {
        Command::new("cmd").args(["/C", "start", ""]).arg(&path).status()
    } else {
        Command::new("explorer").arg(format!("/select,{}", path.to_string_lossy())).status()
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let status = Command::new("xdg-open").arg(if open { path.clone() } else { path.parent().map(Path::to_path_buf).unwrap_or(path.clone()) }).status();
    status.map_err(|error| format!("无法打开：{error}"))?;
    Ok(())
}

#[cfg(test)]
mod output_recovery_tests {
    use super::*;
    fn png(path: &Path) {
        let file = File::create(path).unwrap();
        let mut encoder = png::Encoder::new(file, 512, 512);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header().unwrap().write_image_data(&vec![1; 512 * 512 * 3]).unwrap();
    }
    #[test]
    fn scoped_recovery_rejects_cross_thread_and_symlink_escape() {
        let root = env::temp_dir().join(format!("studio-recovery-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let job = root.join("job with spaces"); let generated = root.join("generated images");
        let id = "00000000-0000-4000-8000-000000000079"; let other = "00000000-0000-4000-8000-000000000080";
        fs::create_dir_all(&job).unwrap(); fs::create_dir_all(generated.join(id)).unwrap(); fs::create_dir_all(generated.join(other)).unwrap();
        let good = generated.join(id).join("output one.png"); let bad = generated.join(other).join("other.png"); png(&good); png(&bad);
        let events = format!("{{\"type\":\"thread.started\",\"thread_id\":\"{id}\"}}\n");
        let message = format!("生成成功：`{}`", good.display());
        assert_eq!(find_studio_output(&job, Some(&generated), &events, &message), Some(good.canonicalize().unwrap()));
        let quoted = format!("{{\"path\":\"'{}'\"}}", good.display());
        assert_eq!(find_studio_output(&job, Some(&generated), &(events.clone() + &quoted), ""), Some(good.canonicalize().unwrap()));
        assert!(find_studio_output(&job, Some(&generated), &events, &format!("{}", bad.display())).is_none());
        assert!(find_studio_output(&job, Some(&generated), "", &message).is_none());
        assert!(find_studio_output(&job, Some(&generated), &(events.clone()+&format!("{{\"type\":\"thread.started\",\"thread_id\":\"{other}\"}}")), &message).is_none());
        #[cfg(unix)] {
            std::os::unix::fs::symlink(&bad, job.join("escape.png")).unwrap();
            assert!(find_studio_output(&job, Some(&generated), &events, "escape.png").is_none());
        }
        fs::write(job.join("broken.png"), b"not png").unwrap();
        assert!(find_studio_output(&job, Some(&generated), &events, "broken.png").is_none());
        png(&job.join("file with spaces.png"));
        assert!(find_studio_output(&job, Some(&generated), &events, "'file with spaces.png'").is_some());
        fs::remove_dir_all(root).unwrap();
    }
}
