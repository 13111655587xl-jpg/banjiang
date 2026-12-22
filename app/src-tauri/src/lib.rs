mod element_candidates;
mod psd_integrity;
mod matrix_ipc;
mod graphics_risk;
mod native_stop;
mod studio_v2;
mod pilot_output;
mod gemini_studio;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use url::Url;

const MAX_REFERENCE_BYTES: usize = 20 * 1024 * 1024;
const PSD_BRIDGE_JSX: &str = include_str!("../resources/build_from_manifest.jsx");
const CODEX_IMAGE_WORKER_FLAG: &str = "--codex-image-worker";
const CODEX_START_TIMEOUT_SECONDS: u64 = 120;
const CODEX_TASK_TIMEOUT_SECONDS: u64 = 8 * 60;
// A two-image comparison regularly takes longer than three minutes on the
// bundled Codex runtime. Keep the same bounded timeout as asset generation so
// a healthy visual audit is not killed while the model is still working.
const CODEX_AUDIT_TIMEOUT_SECONDS: u64 = 8 * 60;
const PHOTOSHOP_BUILD_TIMEOUT_SECONDS: u64 = 65;

struct AppState {
    active_processing_jobs: Mutex<HashSet<String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CodexImageWorkerRequest {
    binary_path: String,
    work_dir: String,
    prompt_path: String,
    last_message_path: String,
    stdout_path: String,
    stderr_path: String,
    reference_path: Option<String>,
    #[serde(default)]
    cancellation_path: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct NormalizedBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProcessingItemRequest {
    id: String,
    name: String,
    role: Option<String>,
    source_route: Option<String>,
    region: Option<NormalizedBounds>,
    #[serde(default)]
    completion_required: bool,
    #[serde(default)]
    contains_readable_text: bool,
    #[serde(default)]
    semantic_role: Option<String>,
    #[serde(default)]
    unicode_text: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum InputKind {
    FlatFrontArtwork,
    #[default]
    MockupReference,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProcessingJobRequest {
    job_id: String,
    selected_image_path: String,
    width_mm: f64,
    height_mm: f64,
    items: Vec<ProcessingItemRequest>,
    #[serde(default)]
    input_kind: InputKind,
    #[serde(default)]
    layout_source_approved: bool,
    #[serde(default)]
    brand_unicode: Option<String>,
    #[serde(default)]
    source_provenance: Option<String>,
}

fn is_text_item(item: &ProcessingItemRequest) -> bool {
    item.contains_readable_text
        || item.source_route.as_deref() == Some("editable-text")
        || item.role.as_deref() == Some("text")
}

fn is_simple_geometry_item(item: &ProcessingItemRequest) -> bool {
    item.source_route.as_deref() == Some("simple-geometry")
}

fn is_brand_item(item: &ProcessingItemRequest) -> bool {
    let semantic_brand = item
        .semantic_role
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case("brand"));
    let routed_brand = item
        .source_route
        .as_deref()
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("brand-placeholder"));
    let role_brand = item
        .role
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case("brand"));
    let normalized_name = item.name.to_lowercase();
    let named_brand = normalized_name.contains("品牌")
        || normalized_name.contains("商标")
        || normalized_name.contains("logo");
    semantic_brand || routed_brand || role_brand || named_brand
}

fn layout_source_is_approved(request: &ProcessingJobRequest) -> bool {
    request.input_kind == InputKind::FlatFrontArtwork && request.layout_source_approved
}

fn item_requires_codex(item: &ProcessingItemRequest) -> bool {
    !is_text_item(item) && !is_simple_geometry_item(item) && !is_brand_item(item)
}

fn item_state(status: &Value, index: usize) -> Option<&str> {
    status
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.get(index))
        .and_then(|item| item.get("status"))
        .and_then(Value::as_str)
}

fn finished_item_count(status: &Value) -> usize {
    status
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    matches!(
                        item.get("status").and_then(Value::as_str),
                        Some("ready" | "review")
                    )
                })
                .count()
        })
        .unwrap_or(0)
}

fn unique_processing_additions(
    existing: &[ProcessingItemRequest],
    requested: Vec<ProcessingItemRequest>,
) -> Vec<ProcessingItemRequest> {
    let mut existing_ids: HashSet<String> = existing.iter().map(|item| item.id.clone()).collect();
    requested
        .into_iter()
        .filter(|item| existing_ids.insert(item.id.clone()))
        .collect()
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[allow(dead_code)]
enum DeliveryState {
    AssetsReady,
    PsdBuiltUnvalidated,
    NeedsConfirmation,
    NeedsLayoutSource,
    FailedRecoverable,
    FailedTerminal,
    LayoutValidated,
    PrintPreflightValidated,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PsdBuildResult {
    psd_path: String,
    log_path: String,
    preview_path: Option<String>,
    job_folder: String,
    audit_path: String,
    quality_status: String,
    quality_issues: Vec<String>,
    ppi_checks: Vec<Value>,
    automation_status: String,
    automation_message: String,
    repair_rounds: u8,
    delivery_state: DeliveryState,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct DeliveryRepairAction {
    id: String,
    kind: String,
    repairable: bool,
    reason: String,
    bounds_normalized: Option<NormalizedBounds>,
    role: Option<String>,
    z_index: Option<i64>,
    unicode_text: Option<String>,
    font_size_pt: Option<f64>,
    color: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct DeliveryRepairPlan {
    version: String,
    round: u8,
    verdict: String,
    visual_match: bool,
    summary: String,
    #[serde(default)]
    actions: Vec<DeliveryRepairAction>,
    #[serde(default)]
    blockers: Vec<String>,
}

fn safe_segment(value: &str) -> Result<String, String> {
    let safe: String = value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
        .take(96)
        .collect();
    if safe.is_empty() {
        return Err("任务编号无效".to_string());
    }
    Ok(safe)
}

fn app_jobs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录：{error}"))?
        .join("jobs");
    fs::create_dir_all(&path).map_err(|error| format!("无法创建任务目录：{error}"))?;
    Ok(path)
}

fn codex_binary() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(value) = env::var("CODEX_BIN") {
        if !value.trim().is_empty() {
            candidates.push(PathBuf::from(value));
        }
    }
    #[cfg(target_os = "macos")]
    {
        // Codex 桌面版、ChatGPT 桌面版、Homebrew / npm 全局安装
        for app_name in ["Codex.app", "ChatGPT.app", "Codex Beta.app"] {
            for relative in [
                "Contents/Resources/codex",
                "Contents/Resources/bin/codex",
                "Contents/Resources/codex-cli/bin/codex",
                "Contents/Resources/app/bin/codex",
                "Contents/MacOS/codex",
            ] {
                candidates.push(PathBuf::from("/Applications").join(app_name).join(relative));
                if let Ok(home) = env::var("HOME") {
                    candidates.push(PathBuf::from(&home).join("Applications").join(app_name).join(relative));
                }
            }
        }
        candidates.push(PathBuf::from("/opt/homebrew/bin/codex"));
        candidates.push(PathBuf::from("/usr/local/bin/codex"));
        if let Ok(home) = env::var("HOME") {
            for relative in [".npm-global/bin/codex", ".local/bin/codex", ".bun/bin/codex", ".volta/bin/codex"] {
                candidates.push(PathBuf::from(&home).join(relative));
            }
        }
    }
    #[cfg(target_os = "macos")]
    candidates.extend([
        PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
        PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
        PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex"),
    ]);
    #[cfg(target_os = "windows")]
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        candidates
            .push(PathBuf::from(&local_app_data).join("Programs/ChatGPT/resources/codex.exe"));
        candidates.push(PathBuf::from(local_app_data).join("ChatGPT/resources/codex.exe"));
    }
    if let Ok(executable) = env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join(if cfg!(target_os = "windows") {
                "codex.exe"
            } else {
                "codex"
            }));
        }
    }
    candidates.push(PathBuf::from(if cfg!(target_os = "windows") {
        "codex.exe"
    } else {
        "codex"
    }));
    candidates.into_iter().find(|candidate| {
        Command::new(candidate)
            .arg("--version")
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    })
}

fn codex_login_status(binary: &Path) -> bool {
    Command::new(binary)
        .args(["login", "status"])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn is_image_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "webp")
    )
}

fn newest_image_in(directory: &Path) -> Option<PathBuf> {
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    fn visit(directory: &Path, depth: usize, found: &mut Vec<(std::time::SystemTime, PathBuf)>) {
        if depth > 4 {
            return;
        }
        let entries = match fs::read_dir(directory) {
            Ok(value) => value,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                visit(&path, depth + 1, found);
            } else if is_image_path(&path) {
                let modified = entry
                    .metadata()
                    .and_then(|metadata| metadata.modified())
                    .unwrap_or(std::time::UNIX_EPOCH);
                found.push((modified, path));
            }
        }
    }
    visit(directory, 0, &mut found);
    found.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    found.into_iter().next().map(|entry| entry.1)
}

fn image_path_from_json(value: &Value, job_dir: &Path) -> Option<PathBuf> {
    match value {
        Value::String(text) => {
            let cleaned = text.trim_matches(|character: char| {
                matches!(character, '`' | '"' | '\'' | ',' | ')' | '(')
            });
            let candidate = PathBuf::from(cleaned);
            let resolved = if candidate.is_absolute() {
                candidate
            } else {
                job_dir.join(candidate)
            };
            if resolved.is_file() && is_image_path(&resolved) {
                Some(resolved)
            } else {
                None
            }
        }
        Value::Array(items) => items
            .iter()
            .find_map(|item| image_path_from_json(item, job_dir)),
        Value::Object(items) => items
            .values()
            .find_map(|item| image_path_from_json(item, job_dir)),
        _ => None,
    }
}

fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "输出目录无效".to_string())?;
    fs::create_dir_all(parent).map_err(|error| format!("无法创建输出目录：{error}"))?;
    let temporary = path.with_extension("json.tmp");
    let bytes =
        serde_json::to_vec_pretty(value).map_err(|error| format!("无法整理任务数据：{error}"))?;
    fs::write(&temporary, bytes).map_err(|error| format!("无法写入任务记录：{error}"))?;
    fs::rename(&temporary, path).map_err(|error| format!("无法保存任务记录：{error}"))?;
    Ok(())
}

fn file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|error| format!("无法读取源图以计算指纹：{error}"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("无法计算源图指纹：{error}"))?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn normalized_brand_unicode(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.chars().count() > 32 || value.chars().any(char::is_control) {
        return Err("品牌真值过长或包含无效字符".to_string());
    }
    Ok(Some(value.to_string()))
}

fn create_input_contract(
    job_dir: &Path,
    request: &ProcessingJobRequest,
    source: &Path,
) -> Result<Value, String> {
    let source_sha256 = file_sha256(source)?;
    let source_metadata =
        fs::metadata(source).map_err(|error| format!("无法读取源图信息：{error}"))?;
    let brand_unicode = normalized_brand_unicode(request.brand_unicode.as_deref())?;
    let contract = json!({
        "schemaVersion": "prepress-input-contract.v2",
        "inputKind": request.input_kind,
        "layoutSourceApproved": request.layout_source_approved,
        "layoutSourceApprovalSource": if request.layout_source_approved {
            "explicit-user-confirmation"
        } else {
            "not-provided"
        },
        "sourcePath": source.to_string_lossy().to_string(),
        "sourceSha256": source_sha256,
        "sourceBytes": source_metadata.len(),
        "sourceProvenance": request.source_provenance.as_deref().unwrap_or("unknown"),
        "brandUnicode": brand_unicode,
        "modelAuthority": {
            "mayChangeBrand": false,
            "mayChangeApprovedCopy": false,
            "mayChangeCoordinates": false,
            "maySignDelivery": false
        },
        "initialDisposition": if layout_source_is_approved(request) {
            "ELIGIBLE_FOR_LAYOUT_DRAFT"
        } else {
            "NEEDS_LAYOUT_SOURCE"
        }
    });
    atomic_write_json(&job_dir.join("input-contract.json"), &contract)?;
    Ok(contract)
}

fn verify_input_contract(
    job_dir: &Path,
    request: &ProcessingJobRequest,
    source: &Path,
) -> Result<Value, String> {
    let contract = read_json_value(&job_dir.join("input-contract.json"), "输入事实锁")?;
    let expected_hash = contract
        .get("sourceSha256")
        .and_then(Value::as_str)
        .ok_or_else(|| "输入事实锁缺少源图指纹".to_string())?;
    let actual_hash = file_sha256(source)?;
    if actual_hash != expected_hash {
        return Err("源图内容已变化；为避免把旧坐标或旧素材套到新图，任务已停止".to_string());
    }
    let stored_kind: InputKind = serde_json::from_value(
        contract
            .get("inputKind")
            .cloned()
            .ok_or_else(|| "输入事实锁缺少图片类型".to_string())?,
    )
    .map_err(|_| "输入事实锁中的图片类型无效".to_string())?;
    if stored_kind != request.input_kind {
        return Err("图片类型与任务事实锁不一致".to_string());
    }
    let stored_approval = contract
        .get("layoutSourceApproved")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if stored_approval != request.layout_source_approved {
        return Err("平面正稿确认与任务事实锁不一致".to_string());
    }
    let approval_source = contract
        .get("layoutSourceApprovalSource")
        .and_then(Value::as_str)
        .unwrap_or("not-provided");
    if stored_approval && approval_source != "explicit-user-confirmation" {
        return Err("平面正稿缺少用户明确确认证据".to_string());
    }
    let stored_brand = contract
        .get("brandUnicode")
        .and_then(Value::as_str)
        .map(str::to_string);
    let request_brand = normalized_brand_unicode(request.brand_unicode.as_deref())?;
    if stored_brand != request_brand {
        return Err("品牌真值与任务事实锁不一致".to_string());
    }
    Ok(contract)
}

fn ensure_input_contract(
    job_dir: &Path,
    request: &ProcessingJobRequest,
    source: &Path,
) -> Result<Value, String> {
    if job_dir.join("input-contract.json").is_file() {
        verify_input_contract(job_dir, request, source)
    } else {
        create_input_contract(job_dir, request, source)
    }
}

fn mark_needs_layout_source(status: &mut Value) {
    status["status"] = json!("completed");
    status["percent"] = json!(100);
    status["psdReady"] = json!(false);
    status["currentItemId"] = Value::Null;
    status["currentPhase"] = json!("等待平面正稿");
    status["currentLabel"] = json!("缺少已确认的平面正稿");
    status["message"] =
        json!("当前图片未同时满足“平面正稿”与“用户明确确认”；软件已停止加工并保留源图与任务");
    set_delivery_state(status, DeliveryState::NeedsLayoutSource);
}

fn reconcile_persisted_input_gate(job_dir: &Path, status: &mut Value) -> bool {
    let request_path = job_dir.join("processing-request.json");
    let request: ProcessingJobRequest = match fs::read(&request_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    {
        Some(value) => value,
        None => {
            mark_needs_layout_source(status);
            status["message"] =
                json!("旧任务缺少可验证的输入事实，已按效果图安全停止；请重新提供并确认平面正稿");
            return true;
        }
    };
    let source = match PathBuf::from(&request.selected_image_path).canonicalize() {
        Ok(value) => value,
        Err(_) => {
            mark_needs_layout_source(status);
            status["message"] = json!("旧任务的源图已不存在；请重新提供并确认平面正稿");
            return true;
        }
    };
    match ensure_input_contract(job_dir, &request, &source) {
        Ok(_) if layout_source_is_approved(&request) => false,
        Ok(_) => {
            mark_needs_layout_source(status);
            true
        }
        Err(error) => {
            status["status"] = json!("failed");
            status["percent"] = json!(100);
            status["psdReady"] = json!(false);
            status["currentPhase"] = json!("输入事实校验失败");
            status["currentLabel"] = json!("源图或事实锁已变化");
            status["message"] = json!(error);
            set_delivery_state(status, DeliveryState::FailedTerminal);
            true
        }
    }
}

fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("jpg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

fn processing_job_dir(app: &AppHandle, job_id: &str) -> Result<PathBuf, String> {
    if let Some(jobs)=app.try_state::<matrix_ipc::PsdJobRoot>() {
        if safe_segment(job_id)? != job_id {return Err("任务ID不合法".into());}
        return Ok(jobs.root.join(job_id));
    }
    Ok(app_jobs_dir(app)?
        .join("processing")
        .join(safe_segment(job_id)?))
}

fn set_processing_item(
    status: &mut Value,
    index: usize,
    state: &str,
    message: &str,
    asset_path: Option<&Path>,
) {
    if let Some(items) = status.get_mut("items").and_then(Value::as_array_mut) {
        if let Some(item) = items.get_mut(index) {
            item["status"] = json!(state);
            item["message"] = json!(message);
            if let Some(path) = asset_path {
                item["previewPath"] = json!(path.to_string_lossy().to_string());
                item["assetRelativePath"] = json!(format!(
                    "assets/{}",
                    path.file_name()
                        .and_then(|v| v.to_str())
                        .unwrap_or("asset.png")
                ));
            }
        }
    }
}

fn write_processing_status(path: &Path, status: &Value) -> Result<(), String> {
    atomic_write_json(path, status)
}

fn asset_prompt(item: &ProcessingItemRequest, target: &Path) -> String {
    let role = item.role.as_deref().unwrap_or("decoration");
    let region = item
        .region
        .as_ref()
        .map(|b| {
            format!(
                "参考图归一化区域 x={:.4}, y={:.4}, width={:.4}, height={:.4}",
                b.x, b.y, b.width, b.height
            )
        })
        .unwrap_or_else(|| "参考整张画面定位".to_string());
    let instruction = match role {
        "background" => "生成同尺寸的干净背景底板：移除所有文字、标志、主体、图标和前景装饰，并自然补齐全部遮挡区域。画布必须铺满，不要透明背景。",
        "subject" => "只重建这个主视觉主体，保持参考图中的造型、表情、颜色、笔触和光影。必须补全被其他元素遮挡或被画面边界截掉的身体部分，输出完整主体，背景必须是真透明通道。",
        "background-shape" => "只重建圈定的背景色块或纹样。先移除压在上面的主体、文字和徽章，再补齐它们遮挡的色块与点状/纹理图案；色块之外必须是真透明通道。",
        "icon" => "只重建指定图标，不包含后面的色块、附近文字或其他装饰，输出真透明背景。",
        _ => "只重建指定装饰元素，不包含后面的背景色块、附近文字或其他视觉元素，输出真透明背景。",
    };
    format!(
        "请使用已安装的 imagegen skill 和 Image Gen 工具编辑随任务提供的参考图。不得调用 TOAPIS 或其他外部付费接口。\n\n拆分对象：{}（{}）\n{}\n{}\n\n硬性验收：只输出 1 张 PNG；保持原设计风格与对象身份，不重新设计整张包装；除干净背景底板外都必须是真透明通道，不允许白底、棋盘格或整张原图副本。如果 Image Gen 首次返回 RGB 白底或烘焙棋盘格，不要再次调用 Image Gen；仅在不损伤主体的前提下用本机工具清理与画布边界相连的背景并生成真实 alpha，无法安全清理就明确失败。把最终文件保存或复制到这个绝对路径：{}。完成前确认文件真实存在；最终回复只写绝对路径。",
        item.name,
        item.id,
        region,
        instruction,
        target.to_string_lossy()
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PngInfo {
    width: u32,
    height: u32,
    has_alpha: bool,
    bytes: u64,
}

fn inspect_complete_png_with_alpha(path: &Path, expected_alpha: Option<bool>) -> Option<PngInfo> {
    let bytes = fs::read(path).ok()?;
    if bytes.len() < 33 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    if width < 512 || height < 512 {
        return None;
    }
    let color_type = bytes[25];
    let mut has_alpha = matches!(color_type, 4 | 6);
    let mut offset = 8usize;
    let mut complete = false;
    while offset.checked_add(12)? <= bytes.len() {
        let length = u32::from_be_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
        let chunk_end = offset.checked_add(12)?.checked_add(length)?;
        if chunk_end > bytes.len() {
            return None;
        }
        let chunk_type = &bytes[offset + 4..offset + 8];
        if chunk_type == b"tRNS" {
            has_alpha = true;
        }
        if chunk_type == b"IEND" {
            complete = true;
            break;
        }
        offset = chunk_end;
    }
    if !complete || expected_alpha.is_some_and(|required| has_alpha != required) {
        return None;
    }
    Some(PngInfo {
        width,
        height,
        has_alpha,
        bytes: bytes.len() as u64,
    })
}

fn inspect_complete_png(path: &Path, require_alpha: bool) -> Option<PngInfo> {
    inspect_complete_png_with_alpha(path, Some(require_alpha))
}

fn png_has_transparent_pixels(path: &Path) -> bool {
    let file = match File::open(path) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = match decoder.read_info() {
        Ok(value) => value,
        Err(_) => return false,
    };
    let buffer_size = match reader.output_buffer_size() {
        Some(value) => value,
        None => return false,
    };
    let mut buffer = vec![0; buffer_size];
    let info = match reader.next_frame(&mut buffer) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let pixels = &buffer[..info.buffer_size()];
    match info.color_type {
        png::ColorType::Rgba => pixels.chunks_exact(4).any(|pixel| pixel[3] < 250),
        png::ColorType::GrayscaleAlpha => pixels.chunks_exact(2).any(|pixel| pixel[1] < 250),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug)]
struct AlphaStats {
    transparent_fraction: f64,
    partial_fraction: f64,
}

fn png_alpha_stats(path: &Path) -> Option<AlphaStats> {
    let file = File::open(path).ok()?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let pixels = &buffer[..info.buffer_size()];
    let (stride, alpha_index) = match info.color_type {
        png::ColorType::Rgba => (4, 3),
        png::ColorType::GrayscaleAlpha => (2, 1),
        _ => {
            return Some(AlphaStats {
                transparent_fraction: 0.0,
                partial_fraction: 0.0,
            });
        }
    };
    let mut transparent = 0usize;
    let mut partial = 0usize;
    let mut total = 0usize;
    for pixel in pixels.chunks_exact(stride) {
        let alpha = pixel[alpha_index];
        total += 1;
        if alpha < 8 {
            transparent += 1;
        } else if alpha < 247 {
            partial += 1;
        }
    }
    (total > 0).then_some(AlphaStats {
        transparent_fraction: transparent as f64 / total as f64,
        partial_fraction: partial as f64 / total as f64,
    })
}

fn png_visible_content_bounds(path: &Path) -> Option<(u32, u32, u32, u32)> {
    let file = File::open(path).ok()?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let pixels = &buffer[..info.buffer_size()];
    if !matches!(
        info.color_type,
        png::ColorType::Rgba | png::ColorType::GrayscaleAlpha
    ) {
        return Some((0, 0, info.width, info.height));
    }
    let stride = if info.color_type == png::ColorType::Rgba {
        4
    } else {
        2
    };
    let mut min_x = info.width;
    let mut min_y = info.height;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut found = false;
    for (index, pixel) in pixels.chunks_exact(stride).enumerate() {
        if pixel[stride - 1] < 8 {
            continue;
        }
        let x = index as u32 % info.width;
        let y = index as u32 / info.width;
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
        found = true;
    }
    found.then_some((min_x, min_y, max_x + 1, max_y + 1))
}

fn png_visible_content_size(path: &Path) -> Option<(u32, u32)> {
    png_visible_content_bounds(path).map(|(left, top, right, bottom)| (right - left, bottom - top))
}

fn inspect_asset_png(path: &Path, require_alpha: bool) -> Option<PngInfo> {
    let info = inspect_complete_png(path, require_alpha)?;
    if require_alpha && !png_has_transparent_pixels(path) {
        return None;
    }
    Some(info)
}

fn sample_region_color(path: &Path, bounds: &NormalizedBounds) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let pixels = &buffer[..info.buffer_size()];
    let stride = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        _ => return None,
    };
    let x0 = (bounds.x.clamp(0.0, 1.0) * info.width as f64).floor() as u32;
    let y0 = (bounds.y.clamp(0.0, 1.0) * info.height as f64).floor() as u32;
    let x1 = ((bounds.x + bounds.width).clamp(0.0, 1.0) * info.width as f64).ceil() as u32;
    let y1 = ((bounds.y + bounds.height).clamp(0.0, 1.0) * info.height as f64).ceil() as u32;
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let mut buckets: HashMap<u32, (u32, u64, u64, u64)> = HashMap::new();
    for gy in 0..9u32 {
        for gx in 0..9u32 {
            let x = x0 + ((x1 - x0 - 1) * (gx * 2 + 1)) / 18;
            let y = y0 + ((y1 - y0 - 1) * (gy * 2 + 1)) / 18;
            let offset = ((y * info.width + x) as usize).checked_mul(stride)?;
            let pixel = pixels.get(offset..offset + stride)?;
            let (red, green, blue, alpha) = match info.color_type {
                png::ColorType::Rgb => (pixel[0], pixel[1], pixel[2], 255),
                png::ColorType::Rgba => (pixel[0], pixel[1], pixel[2], pixel[3]),
                png::ColorType::Grayscale => (pixel[0], pixel[0], pixel[0], 255),
                png::ColorType::GrayscaleAlpha => (pixel[0], pixel[0], pixel[0], pixel[1]),
                _ => return None,
            };
            if alpha < 192 {
                continue;
            }
            let key = ((red as u32 / 24) << 16) | ((green as u32 / 24) << 8) | (blue as u32 / 24);
            let bucket = buckets.entry(key).or_insert((0, 0, 0, 0));
            bucket.0 += 1;
            bucket.1 += red as u64;
            bucket.2 += green as u64;
            bucket.3 += blue as u64;
        }
    }
    let (_, (count, red, green, blue)) = buckets.into_iter().max_by_key(|(_, bucket)| bucket.0)?;
    if count < 3 {
        return None;
    }
    Some(format!(
        "#{:02X}{:02X}{:02X}",
        red / count as u64,
        green / count as u64,
        blue / count as u64
    ))
}

fn region_is_exact_solid_color(path: &Path, bounds: &NormalizedBounds, fill: &str) -> Option<bool> {
    let expected = [u8::from_str_radix(&fill[1..3],16).ok()?, u8::from_str_radix(&fill[3..5],16).ok()?, u8::from_str_radix(&fill[5..7],16).ok()?];
    let mut decoder = png::Decoder::new(BufReader::new(File::open(path).ok()?));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0;reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let stride = match info.color_type { png::ColorType::Rgb => 3, png::ColorType::Rgba => 4, _ => return None };
    let x0 = (bounds.x.clamp(0.,1.) * info.width as f64).floor() as u32;
    let y0 = (bounds.y.clamp(0.,1.) * info.height as f64).floor() as u32;
    let x1 = ((bounds.x+bounds.width).clamp(0.,1.) * info.width as f64).ceil() as u32;
    let y1 = ((bounds.y+bounds.height).clamp(0.,1.) * info.height as f64).ceil() as u32;
    if x0 >= x1 || y0 >= y1 { return None; }
    for y in y0..y1 { for x in x0..x1 {
        let offset = ((y*info.width+x) as usize)*stride;
        let pixel = buffer.get(offset..offset+stride)?;
        if pixel[..3] != expected || (stride == 4 && pixel[3] != 255) { return Some(false); }
    }}
    Some(true)
}

fn create_simple_geometry_asset(
    source: &Path,
    job_dir: &Path,
    item: &ProcessingItemRequest,
) -> Result<(PathBuf, String, &'static str), String> {
    let bounds = item
        .region
        .as_ref()
        .ok_or_else(|| "SIMPLE_GEOMETRY_SPEC_REQUIRED:本地几何项缺少明确范围".to_string())?;
    let fill = sample_region_color(source, bounds).ok_or_else(|| {
        "SIMPLE_GEOMETRY_SPEC_REQUIRED:无法从平面 PNG 稳定读取底板颜色，已停止而不是调用 ImageGen"
            .to_string()
    })?;
    if region_is_exact_solid_color(source, bounds, &fill) != Some(true) {
        return Err("SIMPLE_GEOMETRY_SPEC_REQUIRED:范围含纹理、线纹或前景，必须保留原像素或提供核准矢量，禁止静默压成纯色".to_string());
    }
    let is_background = item.role.as_deref() == Some("background");
    let shape = if is_background {
        "rectangle"
    } else if item.name.contains("徽章") || item.name.contains('圆') {
        "ellipse"
    } else {
        "rounded-rectangle"
    };
    let id = safe_segment(&item.id)?;
    let assets_dir = job_dir.join("assets");
    fs::create_dir_all(&assets_dir).map_err(|error| format!("无法创建本地几何目录：{error}"))?;
    let suffix = if is_background { ".background-v2.svg" } else { ".svg" };
    let path = assets_dir.join(format!("{}{suffix}", id.to_ascii_lowercase()));
    let body = if is_background {
        format!("<rect x=\"0\" y=\"0\" width=\"1000\" height=\"1000\" fill=\"{fill}\"/>")
    } else if shape == "ellipse" {
        format!("<ellipse cx=\"500\" cy=\"500\" rx=\"480\" ry=\"480\" fill=\"{fill}\"/>")
    } else {
        format!("<rect x=\"20\" y=\"20\" width=\"960\" height=\"960\" rx=\"90\" fill=\"{fill}\"/>")
    };
    let svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1000 1000\"><g id=\"geometry-{id}\" data-bbox=\"0 0 1000 1000\">{body}</g></svg>"
    );
    fs::write(&path, svg.as_bytes()).map_err(|error| format!("无法保存本地 SVG 底板：{error}"))?;
    Ok((path, fill, shape))
}

fn stop_child_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        let parent_id = child.id().to_string();
        let process_group = format!("-{}", child.id());
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &process_group])
            .status();
        let _ = Command::new("/usr/bin/pkill")
            .args(["-TERM", "-P", &parent_id])
            .status();
        let _ = child.kill();
        for _ in 0..10 {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &process_group])
            .status();
        let _ = Command::new("/usr/bin/pkill")
            .args(["-KILL", "-P", &parent_id])
            .status();
        let _ = child.kill();
        let _ = child.wait();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .status();
        let _ = child.wait();
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn configure_codex_image_worker(command: &mut Command) {
    command.arg("--ignore-user-config").arg("--ignore-rules");
    for feature in [
        "plugins",
        "apps",
        "browser_use",
        "browser_use_external",
        "computer_use",
        "multi_agent",
        "goals",
        "hooks",
        "in_app_browser",
        "in_app_chat",
        "workspace_dependencies",
        "skill_mcp_dependency_install",
        "tool_suggest",
    ] {
        command.arg("--disable").arg(feature);
    }
}

fn run_codex_image_worker_request(request_path: &Path) -> Result<(), String> {
    let request: CodexImageWorkerRequest = serde_json::from_slice(
        &fs::read(request_path).map_err(|error| format!("无法读取助手任务：{error}"))?,
    )
    .map_err(|error| format!("助手任务格式错误：{error}"))?;
    let prompt = fs::read_to_string(&request.prompt_path)
        .map_err(|error| format!("无法读取图像要求：{error}"))?;
    let work_dir = PathBuf::from(&request.work_dir);
    if !work_dir.is_dir() {
        return Err("助手工作目录不存在".to_string());
    }
    let stdout_file = File::create(&request.stdout_path)
        .map_err(|error| format!("无法创建图像任务日志：{error}"))?;
    let stderr_file = File::create(&request.stderr_path)
        .map_err(|error| format!("无法创建图像错误日志：{error}"))?;
    let mut command = Command::new(&request.binary_path);
    command.args(["-a", "never", "exec"]);
    configure_codex_image_worker(&mut command);
    command
        .args([
            "--skip-git-repo-check",
            "--ephemeral",
            "-s",
            "workspace-write",
            "-C",
        ])
        .arg(&work_dir)
        .arg("--json")
        .arg("-o")
        .arg(&request.last_message_path);
    if let Some(reference) = &request.reference_path {
        command.arg("-i").arg(reference);
    }
    command
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动 Codex 图像任务：{error}"))?;
    let mut child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法向 Codex 发送图像要求".to_string())?;
    child_stdin
        .write_all(prompt.as_bytes())
        .map_err(|error| format!("无法发送图像要求：{error}"))?;
    child_stdin
        .flush()
        .map_err(|error| format!("无法提交图像要求：{error}"))?;
    drop(child_stdin);
    let status = child
        .wait()
        .map_err(|error| format!("等待 Codex 图像任务失败：{error}"))?;
    if status.success() {
        return Ok(());
    }
    let detail = fs::read_to_string(&request.stderr_path).unwrap_or_default();
    let concise = detail
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("图像任务被中断或没有返回错误说明");
    Err(concise.to_string())
}

pub fn maybe_run_codex_image_worker() -> Option<i32> {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(CODEX_IMAGE_WORKER_FLAG)) {
        return None;
    }
    let request_path = match args.next() {
        Some(value) => PathBuf::from(value),
        None => {
            eprintln!("缺少助手任务文件");
            return Some(2);
        }
    };
    Some(match run_codex_image_worker_request(&request_path) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("{error}");
            1
        }
    })
}

fn codex_thread_started(path: &Path) -> bool {
    fs::read_to_string(path)
        .map(|content| content.contains("thread.started"))
        .unwrap_or(false)
}

fn last_log_line(paths: &[&Path]) -> String {
    paths
        .iter()
        .find_map(|path| {
            fs::read_to_string(path).ok().and_then(|content| {
                content
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .map(str::to_string)
            })
        })
        .unwrap_or_else(|| "本地助手没有返回错误说明".to_string())
}

fn run_codex_via_helper<F>(
    request: &CodexImageWorkerRequest,
    request_path: &Path,
    expected_output: &Path,
    expected_alpha: Option<bool>,
    label: &str,
    mut heartbeat: F,
) -> Result<(), String>
where
    F: FnMut(u64, &str),
{
    atomic_write_json(
        request_path,
        &serde_json::to_value(request).map_err(|error| format!("无法整理助手任务：{error}"))?,
    )?;
    let helper_stdout_path = request_path.with_file_name("helper-stdout.log");
    let helper_stderr_path = request_path.with_file_name("helper-stderr.log");
    let helper_stdout =
        File::create(&helper_stdout_path).map_err(|error| format!("无法创建助手日志：{error}"))?;
    let helper_stderr = File::create(&helper_stderr_path)
        .map_err(|error| format!("无法创建助手错误日志：{error}"))?;
    let executable = env::current_exe().map_err(|error| format!("无法定位版匠助手：{error}"))?;
    let mut command = Command::new(executable);
    command
        .arg(CODEX_IMAGE_WORKER_FLAG)
        .arg(request_path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(helper_stdout))
        .stderr(Stdio::from(helper_stderr));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动本地图像助手：{error}"))?;
    let started = Instant::now();
    let mut last_heartbeat = u64::MAX;
    let mut observed_output = None;
    let mut stable_output_polls = 0u8;
    loop {
        if request.cancellation_path.as_ref().is_some_and(|path| Path::new(path).exists()) {
            stop_child_tree(&mut child);
            return Err("本元素候选已取消；旧素材未改变".to_string());
        }
        let elapsed = started.elapsed().as_secs();
        let thread_started = codex_thread_started(Path::new(&request.stdout_path));
        let output_info =
            inspect_complete_png_with_alpha(expected_output, expected_alpha).filter(|_| {
                expected_alpha != Some(true) || png_has_transparent_pixels(expected_output)
            });
        if let Some(info) = output_info {
            if observed_output == Some(info) {
                stable_output_polls = stable_output_polls.saturating_add(1);
            } else {
                observed_output = Some(info);
                stable_output_polls = 1;
            }
            if stable_output_polls >= 4 {
                heartbeat(elapsed, "素材已保存");
                stop_child_tree(&mut child);
                return Ok(());
            }
        } else {
            observed_output = None;
            stable_output_polls = 0;
        }
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("检查本地助手失败：{error}"))?
        {
            if status.success() {
                return Ok(());
            }
            let detail = last_log_line(&[&helper_stderr_path, Path::new(&request.stderr_path)]);
            return Err(format!("{label}未完成：{detail}"));
        }
        if !thread_started && elapsed >= CODEX_START_TIMEOUT_SECONDS {
            stop_child_tree(&mut child);
            return Err(format!(
                "{label}在 2 分钟内没有真正开始，已自动停止；请点“重试失败项”继续"
            ));
        }
        if elapsed >= CODEX_TASK_TIMEOUT_SECONDS {
            stop_child_tree(&mut child);
            return Err(format!(
                "{label}处理超过 8 分钟，已自动停止；可以返回拆分页重新尝试"
            ));
        }
        if last_heartbeat == u64::MAX || elapsed >= last_heartbeat + 5 {
            last_heartbeat = elapsed;
            let phase = if !thread_started {
                "正在启动本地助手"
            } else if elapsed < 20 {
                "正在分析参考图"
            } else if output_info.is_some() {
                "正在检查图片"
            } else {
                "正在生成独立素材"
            };
            heartbeat(elapsed, phase);
        }
        thread::sleep(Duration::from_millis(500));
    }
}

fn run_codex_asset<F>(
    binary: &Path,
    source: &Path,
    job_dir: &Path,
    item: &ProcessingItemRequest,
    mut heartbeat: F,
) -> Result<PathBuf, String>
where
    F: FnMut(u64, &str),
{
    let item_id = safe_segment(&item.id)?;
    let work_dir = job_dir.join("work").join(&item_id);
    let assets_dir = job_dir.join("assets");
    fs::create_dir_all(&work_dir).map_err(|error| format!("无法创建素材工作目录：{error}"))?;
    fs::create_dir_all(&assets_dir).map_err(|error| format!("无法创建素材目录：{error}"))?;
    let desired = assets_dir.join(format!("{}.png", item_id.to_ascii_lowercase()));
    let local_output = work_dir.join("final-output.png");
    let require_alpha = item.role.as_deref() != Some("background");
    if inspect_asset_png(&desired, require_alpha).is_some() {
        return Ok(desired);
    }
    if inspect_asset_png(&local_output, require_alpha).is_some() {
        fs::copy(&local_output, &desired)
            .map_err(|error| format!("无法恢复已生成的拆分素材：{error}"))?;
        return Ok(desired);
    }
    let prompt = asset_prompt(item, &local_output);
    let prompt_path = work_dir.join("worker-prompt.txt");
    fs::write(&prompt_path, prompt).map_err(|error| format!("无法保存拆分要求：{error}"))?;
    let last_message = work_dir.join("last-message.txt");
    let stdout_path = work_dir.join("codex-events.jsonl");
    let stderr_path = work_dir.join("codex-stderr.log");
    let worker_request = CodexImageWorkerRequest {
        binary_path: binary.to_string_lossy().to_string(),
        work_dir: work_dir.to_string_lossy().to_string(),
        prompt_path: prompt_path.to_string_lossy().to_string(),
        last_message_path: last_message.to_string_lossy().to_string(),
        stdout_path: stdout_path.to_string_lossy().to_string(),
        stderr_path: stderr_path.to_string_lossy().to_string(),
        reference_path: Some(source.to_string_lossy().to_string()),
        cancellation_path: None,
    };
    run_codex_via_helper(
        &worker_request,
        &work_dir.join("worker-request.json"),
        &local_output,
        Some(require_alpha),
        &item.name,
        |elapsed, phase| heartbeat(elapsed, phase),
    )?;
    if inspect_asset_png(&local_output, require_alpha).is_some() {
        fs::copy(&local_output, &desired).map_err(|error| format!("无法归档拆分素材：{error}"))?;
        return Ok(desired);
    }
    if inspect_asset_png(&desired, require_alpha).is_some() {
        return Ok(desired);
    }
    if let Some(found) = newest_image_in(&work_dir) {
        if inspect_asset_png(&found, require_alpha).is_some() {
            fs::copy(&found, &desired).map_err(|error| format!("无法归档拆分素材：{error}"))?;
            return Ok(desired);
        }
    }
    Err(format!(
        "{} 已结束，但没有找到符合尺寸和透明通道要求的完整 PNG",
        item.name
    ))
}

fn manifest_role(item: &ProcessingItemRequest) -> &'static str {
    match item.role.as_deref() {
        Some("background") => "background",
        Some("subject") => "visual",
        Some("text") => "text",
        Some("icon") => "decoration",
        Some("background-shape") | Some("decoration") => "decoration",
        _ => "decoration",
    }
}

fn run_processing_job(app: AppHandle, request: ProcessingJobRequest) -> Result<(), String> {
    let job_dir = processing_job_dir(&app, &request.job_id)?;
    let status_path = job_dir.join("processing-status.json");
    let mut status: Value = serde_json::from_slice(
        &fs::read(&status_path).map_err(|error| format!("无法读取加工状态：{error}"))?,
    )
    .map_err(|error| format!("加工状态损坏：{error}"))?;
    let source = PathBuf::from(&request.selected_image_path)
        .canonicalize()
        .map_err(|_| "选中的设计图已不存在".to_string())?;
    let input_contract = ensure_input_contract(&job_dir, &request, &source)?;
    if !layout_source_is_approved(&request) {
        mark_needs_layout_source(&mut status);
        write_processing_status(&status_path, &status)?;
        return Ok(());
    }
    let manifest_path = job_dir.join("reconstruction_manifest.json");
    let previous_manifest: Value = fs::read(&manifest_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!({}));
    let mut previous_items: HashMap<String, Value> = previous_manifest
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            item.get("id")
                .and_then(Value::as_str)
                .map(|id| (id.to_string(), item.clone()))
        })
        .collect();
    let needs_codex = request.items.iter().enumerate().any(|(index, item)| {
        !matches!(item_state(&status, index), Some("ready" | "review")) && item_requires_codex(item)
    });
    let binary = if needs_codex {
        match codex_binary() {
            Some(value) if codex_login_status(&value) => Some(value),
            _ => {
                status["status"] = json!("failed");
                status["message"] = json!("Codex 未连接或未登录，无法生成拆分素材");
                write_processing_status(&status_path, &status)?;
                return Ok(());
            }
        }
    } else {
        None
    };
    let mut manifest_items = Vec::with_capacity(request.items.len());
    let count = request.items.len().max(1);
    let mut completed = finished_item_count(&status);
    for (index, item) in request.items.iter().enumerate() {
        if matches!(item_state(&status, index), Some("ready" | "review")) {
            if let Some(previous) = previous_items.remove(&item.id) {
                manifest_items.push(previous);
                continue;
            }
        }
        let item_progress_start = (completed as f64 / count as f64) * 100.0;
        let item_progress_end = ((completed + 1) as f64 / count as f64) * 100.0;
        status["status"] = json!("working");
        status["currentItemId"] = json!(item.id);
        status["currentLabel"] = json!(item.name);
        status["currentElapsedSeconds"] = json!(0);
        status["message"] = json!(format!(
            "正在处理 {}（{}/{})",
            item.name,
            index + 1,
            request.items.len()
        ));
        status["percent"] = json!(item_progress_start.round() as u64);
        set_processing_item(&mut status, index, "working", "正在生成独立素材", None);
        write_processing_status(&status_path, &status)?;

        let bounds = item.region.clone().unwrap_or(NormalizedBounds {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
        });
        let bounds_mm = json!({
            "x": bounds.x * request.width_mm,
            "y": bounds.y * request.height_mm,
            "width": bounds.width * request.width_mm,
            "height": bounds.height * request.height_mm
        });
        let z_index = (index + 1) * 10;
        if is_brand_item(item) {
            let brand = request
                .brand_unicode
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let display_text = brand.unwrap_or("[待提供正式品牌标志]");
            set_processing_item(
                &mut status,
                index,
                "review",
                if brand.is_some() {
                    "品牌字样已按事实锁建立；正式 Logo 仍需替换"
                } else {
                    "未提供品牌真值或正式 Logo，已保留明确占位"
                },
                None,
            );
            manifest_items.push(json!({
                "id": item.id, "layer_name": format!("{}（待正式Logo）", item.name),
                "role": "text", "semantic_role": "brand", "source_route": "brand-placeholder-editable-text",
                "unicode_text": display_text, "brand_lock": true, "bounds_mm": bounds_mm, "z_index": z_index,
                "font": null, "typography_status": "source_pixels_or_verified_style_required",
                "status": if brand.is_some() {"official_brand_asset_required"} else {"brand_truth_required"}
            }));
        } else if is_text_item(item) {
            let approved_copy = item
                .unicode_text
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            set_processing_item(
                &mut status,
                index,
                "review",
                if approved_copy.is_some() {
                    "已按核准文字建立可编辑文字层"
                } else {
                    "缺少核准文案，已放入明显占位而不是猜字"
                },
                None,
            );
            manifest_items.push(json!({
                "id": item.id, "layer_name": item.name, "role": "text", "source_route": "editable-text",
                "unicode_text": approved_copy.unwrap_or("[待核准文案]"), "bounds_mm": bounds_mm, "z_index": z_index,
                "font": null, "typography_status": "source_pixels_or_verified_style_required",
                "status": if approved_copy.is_some() {"typography_spec_required"} else {"approved_copy_required"}
            }));
        } else if is_simple_geometry_item(item) {
            match create_simple_geometry_asset(&source, &job_dir, item) {
                Ok((asset, fill_color, shape)) => {
                    set_processing_item(
                        &mut status,
                        index,
                        "review",
                        "本机已建立矢量底板；没有调用 ImageGen",
                        Some(&asset),
                    );
                    let relative = format!(
                        "assets/{}",
                        asset
                            .file_name()
                            .and_then(|value| value.to_str())
                            .unwrap_or("geometry.svg")
                    );
                    manifest_items.push(json!({
                        "id": item.id, "layer_name": item.name, "role": if item.role.as_deref() == Some("background") { "background" } else { "decoration" },
                        "placement": if item.role.as_deref() == Some("background") { "stretch" } else { "contain" },
                        "source_route": "simple-geometry", "asset_path": relative,
                        "asset_sha256": file_sha256(&asset).unwrap_or_default(),
                        "bounds_mm": bounds_mm, "z_index": z_index, "alpha_required": false,
                        "background_exclusion": true,
                        "geometry": {"shape": shape, "fill_color": fill_color, "fill_source": "dominant-region-sample"},
                        "status": "geometry_draft"
                    }));
                }
                Err(error) => {
                    set_processing_item(&mut status, index, "failed", &error, None);
                    manifest_items.push(json!({
                        "id": item.id, "layer_name": item.name, "role": if item.role.as_deref() == Some("background") { "background" } else { "decoration" },
                        "placement": if item.role.as_deref() == Some("background") { "stretch" } else { "contain" },
                        "source_route": "simple-geometry", "bounds_mm": bounds_mm,
                        "z_index": z_index, "status": "failed", "error": error
                    }));
                }
            }
        } else {
            let item_name = item.name.clone();
            match run_codex_asset(
                binary.as_ref().expect("Codex binary checked above"),
                &source,
                &job_dir,
                item,
                |elapsed, phase| {
                    status["currentElapsedSeconds"] = json!(elapsed);
                    status["currentPhase"] = json!(phase);
                    let within_item = (elapsed as f64 / CODEX_TASK_TIMEOUT_SECONDS as f64).min(0.9);
                    status["percent"] = json!((item_progress_start
                        + (item_progress_end - item_progress_start) * within_item)
                        .round() as u64);
                    let minutes = elapsed / 60;
                    let seconds = elapsed % 60;
                    status["message"] = json!(format!(
                        "{}：{}（{}/{}），已用时 {}分{:02}秒",
                        phase,
                        item_name,
                        index + 1,
                        request.items.len(),
                        minutes,
                        seconds
                    ));
                    let item_message = format!(
                        "{} · 已用时 {}分{:02}秒 · 单项最长 8 分钟",
                        phase, minutes, seconds
                    );
                    set_processing_item(&mut status, index, "working", &item_message, None);
                    let _ = write_processing_status(&status_path, &status);
                },
            ) {
                Ok(asset) => {
                    set_processing_item(
                        &mut status,
                        index,
                        "ready",
                        "独立素材已生成，等待画质质检",
                        Some(&asset),
                    );
                    let relative = format!(
                        "assets/{}",
                        asset
                            .file_name()
                            .and_then(|value| value.to_str())
                            .unwrap_or("asset.png")
                    );
                    manifest_items.push(json!({
                        "id": item.id, "layer_name": item.name, "role": manifest_role(item),
                        "semantic_role": item.semantic_role,
                        "source_route": item.source_route.as_deref().unwrap_or("raster-artwork"), "asset_path": relative,
                        "asset_sha256": file_sha256(&asset).unwrap_or_default(), "generation_route": "codex-imagegen",
                        "bounds_mm": bounds_mm, "z_index": z_index, "alpha_required": item.role.as_deref() != Some("background"),
                        "background_exclusion": item.role.as_deref() != Some("background"),
                        "completion_required": item.completion_required, "status": "visual_source_ready"
                    }));
                }
                Err(error) => {
                    set_processing_item(&mut status, index, "failed", &error, None);
                    manifest_items.push(json!({
                        "id": item.id, "layer_name": item.name, "role": manifest_role(item),
                        "source_route": item.source_route.as_deref().unwrap_or("raster-artwork"),
                        "bounds_mm": bounds_mm, "z_index": z_index, "status": "failed", "error": error
                    }));
                }
            }
        }
        completed += usize::from(matches!(
            item_state(&status, index),
            Some("ready" | "review")
        ));
        status["percent"] = json!(item_progress_end.round() as u64);
        status["currentElapsedSeconds"] = json!(0);
        write_processing_status(&status_path, &status)?;
    }

    let width_px = (request.width_mm / 25.4 * 300.0).round() as u64;
    let height_px = (request.height_mm / 25.4 * 300.0).round() as u64;
    let manifest = json!({
        "schema_version": "prepress-reconstruction.v1.6.1",
        "claim": "LAYOUT_DRAFT / NOT_PRODUCTION_APPROVED",
        "coordinate_authority": "layout.json",
        "canvas": {"width_px": width_px, "height_px": height_px, "ppi": 300, "width_mm": request.width_mm, "height_mm": request.height_mm},
        "coordinate_space": "mm",
        "source_reference": request.selected_image_path,
        "source_reference_sha256": input_contract.get("sourceSha256").cloned().unwrap_or(Value::Null),
        "input_kind": request.input_kind,
        "truth_lock": {
            "brand_unicode": request.brand_unicode,
            "model_may_change_brand": false,
            "model_may_change_approved_copy": false,
            "model_may_change_coordinates": false,
            "model_may_sign_delivery": false
        },
        "items": manifest_items
    });
    atomic_write_json(&job_dir.join("layout.json"), &manifest)?;
    atomic_write_json(&manifest_path, &manifest)?;
    status["manifestPath"] = json!(manifest_path.to_string_lossy().to_string());
    status["currentItemId"] = Value::Null;
    status["currentElapsedSeconds"] = json!(0);
    let failed = status
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .any(|item| item.get("status").and_then(Value::as_str) == Some("failed"))
        })
        .unwrap_or(true);
    status["currentPhase"] = json!(if failed {
        "部分素材需要重试"
    } else {
        "素材已保存"
    });
    status["currentLabel"] = json!(if failed {
        "部分素材生成失败"
    } else {
        "拆分素材已准备"
    });
    status["percent"] = json!(100);
    status["psdReady"] = json!(!failed);
    status["status"] = json!(if failed { "failed" } else { "completed" });
    if !failed {
        set_delivery_state(&mut status, DeliveryState::AssetsReady);
    }
    status["message"] = json!(if failed {
        "部分素材失败，请查看卡片后重试"
    } else {
        "拆分完成，可以在 Photoshop 中生成分层布局 PSD"
    });
    write_processing_status(&status_path, &status)
}

// Photoshop evalFile may use a system code page. Keep JSX source ASCII,
// preserving supplementary Unicode as UTF-16 surrogate escapes.
fn photoshop_ascii_source(source: &str) -> String {
    let mut out=String::with_capacity(source.len());
    for unit in source.encode_utf16() {
        if unit<=0x7f {out.push(char::from_u32(unit as u32).unwrap());}
        else {out.push_str(&format!("\\u{unit:04x}"));}
    }
    out
}

#[cfg(test)]
mod photoshop_source_encoding_tests {
    #[test]
    fn jsx_source_preserves_chinese_and_surrogate_pairs_without_system_codepage() {
        let encoded=super::photoshop_ascii_source("var text='新版抽纸 🧵';\n");
        assert!(encoded.is_ascii());
        assert_eq!(encoded,"var text='\\u65b0\\u7248\\u62bd\\u7eb8 \\ud83e\\uddf5';\n");
        assert_eq!(super::photoshop_ascii_source("$.evalFile('test')"),"$.evalFile('test')");
    }
}

fn javascript_string_literal(value: &str) -> String {
    let mut out = String::from("\"");
    for unit in value.encode_utf16() {
        match unit {
            0x22 => out.push_str("\\\""),
            0x5c => out.push_str("\\\\"),
            0x20..=0x7e => out.push(char::from_u32(unit as u32).unwrap_or('?')),
            _ => out.push_str(&format!("\\u{:04x}", unit)),
        }
    }
    out.push('"');
    out
}

fn read_json_value(path: &Path, label: &str) -> Result<Value, String> {
    serde_json::from_slice(&fs::read(path).map_err(|error| format!("无法读取{label}：{error}"))?)
        .map_err(|error| format!("{label}已损坏：{error}"))
}

fn set_delivery_progress(
    status_path: &Path,
    status: &mut Value,
    percent: u64,
    phase: &str,
    label: &str,
    message: &str,
) -> Result<(), String> {
    status["status"] = json!("delivery_working");
    status["percent"] = json!(percent);
    status["currentPhase"] = json!(phase);
    status["currentLabel"] = json!(label);
    status["message"] = json!(message);
    write_processing_status(status_path, status)
}

fn set_delivery_state(status: &mut Value, state: DeliveryState) {
    status["deliveryState"] = json!(state);
}

fn mark_psd_built_unvalidated(status: &mut Value, psd_path: &Path) {
    status["status"] = json!("completed");
    status["percent"] = json!(100);
    status["currentPhase"] = json!("等待验收");
    status["currentLabel"] = json!("PSD 已建立，尚未验收");
    status["message"] = json!("已生成分层 PSD，确定性门禁未全部通过前不会标记为交付完成");
    status["psdPath"] = json!(psd_path.to_string_lossy().to_string());
    set_delivery_state(status, DeliveryState::PsdBuiltUnvalidated);
}

fn mark_psd_build_failed_recoverable(status: &mut Value, error: &str) {
    status["status"] = json!("completed");
    status["psdReady"] = json!(true);
    status["automationStatus"] = json!("not_run");
    status["automationMessage"] = json!("自由自动修改已停用");
    status["currentPhase"] = json!("建立未完成");
    status["currentLabel"] = json!("后台已安全停止");
    status["message"] = json!(format!(
        "分层 PSD 建立失败，已保留素材，可以继续重试：{error}"
    ));
    set_delivery_state(status, DeliveryState::FailedRecoverable);
}

fn migrate_legacy_delivery_state(status: &mut Value, psd_exists: bool) -> bool {
    let mut changed = false;
    if status.get("status").and_then(Value::as_str) == Some("psd_completed") {
        status["status"] = json!("completed");
        changed = true;
    }
    if psd_exists && status.get("deliveryState").is_none() {
        set_delivery_state(status, DeliveryState::PsdBuiltUnvalidated);
        status["currentLabel"] = json!("历史 PSD 已建立，尚未验收");
        status["message"] = json!("历史任务已按新规则降级为未验收稿，不会继承旧的“完成”标记");
        changed = true;
    }
    changed
}

#[cfg(test)]
fn try_sign_layout(status: &mut Value, _receipt: &Value) -> Result<(), String> {
    let before = status.clone();
    *status = before;
    Err("布局签署器尚未发布；强制门禁缺少时必须 fail closed".to_string())
}

fn run_timed_command(
    mut command: Command,
    timeout_seconds: u64,
    label: &str,
    stdin_text: Option<&str>,
) -> Result<(), String> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_text.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动{label}：{error}"))?;
    if let Some(text) = stdin_text {
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| format!("无法向{label}发送任务"))?;
        input
            .write_all(text.as_bytes())
            .map_err(|error| format!("无法向{label}发送任务：{error}"))?;
        drop(input);
    }
    let started = Instant::now();
    loop {
        if let Some(exit) = child
            .try_wait()
            .map_err(|error| format!("无法检查{label}状态：{error}"))?
        {
            let output = child
                .wait_with_output()
                .map_err(|error| format!("无法读取{label}结果：{error}"))?;
            if exit.success() {
                return Ok(());
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = stderr
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .or_else(|| stdout.lines().rev().find(|line| !line.trim().is_empty()))
                .unwrap_or("没有返回错误说明");
            return Err(format!("{label}失败：{detail}"));
        }
        if started.elapsed().as_secs() >= timeout_seconds {
            stop_child_tree(&mut child);
            return Err(format!(
                "{label}超过 {} 分钟没有完成，已安全停止",
                timeout_seconds / 60
            ));
        }
        thread::sleep(Duration::from_millis(300));
    }
}

fn run_timed_command_to_files<F>(
    mut command: Command,
    timeout_seconds: u64,
    label: &str,
    stdin_text: &str,
    stdout_path: &Path,
    stderr_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64),
{
    let stdout_file =
        File::create(stdout_path).map_err(|error| format!("无法创建{label}日志：{error}"))?;
    let stderr_file =
        File::create(stderr_path).map_err(|error| format!("无法创建{label}错误日志：{error}"))?;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动{label}：{error}"))?;
    let mut input = child
        .stdin
        .take()
        .ok_or_else(|| format!("无法向{label}发送任务"))?;
    input
        .write_all(stdin_text.as_bytes())
        .map_err(|error| format!("无法向{label}发送任务：{error}"))?;
    drop(input);
    let started = Instant::now();
    let mut last_reported_second = 0;
    loop {
        if let Some(exit) = child
            .try_wait()
            .map_err(|error| format!("无法检查{label}状态：{error}"))?
        {
            if exit.success() {
                return Ok(());
            }
            let detail = last_log_line(&[stderr_path, stdout_path]);
            return Err(format!("{label}失败：{detail}"));
        }
        let elapsed_seconds = started.elapsed().as_secs();
        if elapsed_seconds > last_reported_second {
            last_reported_second = elapsed_seconds;
            on_progress(elapsed_seconds);
        }
        if elapsed_seconds >= timeout_seconds {
            stop_child_tree(&mut child);
            return Err(format!(
                "{label}超过 {} 分钟没有完成，已安全停止",
                timeout_seconds / 60
            ));
        }
        thread::sleep(Duration::from_millis(300));
    }
}

fn execute_photoshop_build(
    job_dir: &Path,
    manifest_path: &Path,
) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    native_stop::ensure_ready(job_dir)?;
    let manifest = read_json_value(manifest_path, "PSD 重建清单")?;
    if manifest["execution_enabled"] == false { return Err("PREPARATION_ONLY_NATIVE_BUILD_DISABLED".into()); }
    let original_manifest_path=manifest_path.to_path_buf();
    let bridge = format!("{}\n{}\n{}\n{}", include_str!("../resources/native_document_guard_start.jsx"), include_str!("../resources/dual_text_edit.jsx"), PSD_BRIDGE_JSX, include_str!("../resources/native_document_guard_end.jsx"));
    let prepared = psd_integrity::prepare(job_dir, &manifest, &bridge)?;
    if prepared.cache_hit { return Ok((job_dir.join("reconstruction_bridge_build.psd"), job_dir.join("delivery-preview.png"), job_dir.join("photoshop-build.log"))); }
    let token = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let run_dir = job_dir.join("work").join("photoshop").join(format!("build-{token}"));
    let run_manifest = psd_integrity::stage_manifest(job_dir, &run_dir, &prepared)?;
    let manifest_path = run_manifest.as_path();
    let jsx_path = run_dir.join("build-layered-psd.jsx");
    let script = bridge.replace("__NATIVE_ROOT_INPUT__", &javascript_string_literal(&manifest_path.to_string_lossy())).replace(
        "__MANIFEST_LITERAL__",
        &javascript_string_literal(&manifest_path.to_string_lossy()),
    );

    fs::write(&jsx_path, photoshop_ascii_source(&script).as_bytes())
        .map_err(|error| format!("无法写入 Photoshop 构建脚本：{error}"))?;
    let psd_path = job_dir.join("reconstruction_bridge_build.psd");
    let next_psd_path = run_dir.join("reconstruction_bridge_build.next.psd");

    let preview_path = run_dir.join("delivery-preview.png");
    let log_path = run_dir.join("photoshop-build.log");
    let build_started = std::time::SystemTime::now();

    #[cfg(target_os = "macos")]
    {
        let file_url = Url::from_file_path(&jsx_path)
            .map_err(|_| "无法编码 Photoshop 脚本路径".to_string())?;
        let runner_path = run_dir.join("run-photoshop.applescript");
        let runner = format!("with timeout of 60 seconds\n\ttell application id \"com.adobe.Photoshop\"\n\t\tdo javascript \"$.evalFile(decodeURI('{}'))\"\n\tend tell\nend timeout\n", file_url.path().replace('\'', "%27"));
        fs::write(&runner_path, runner.as_bytes())
            .map_err(|error| format!("无法写入 Photoshop 启动脚本：{error}"))?;
        let command = native_stop::photoshop_command(&runner_path, 58)?;
        run_timed_command(
            command,
            PHOTOSHOP_BUILD_TIMEOUT_SECONDS,
            "Photoshop 构建",
            None,
        )?;
    }
    #[cfg(target_os = "windows")]
    {
        let runner_path = run_dir.join("run-photoshop.ps1");
        let escaped = jsx_path.to_string_lossy().replace('\'', "''");
        let runner = format!("$ps = New-Object -ComObject Photoshop.Application\n$ps.Visible = $true\n$ps.DoJavaScriptFile('{}')\n", escaped);
        fs::write(&runner_path, runner.as_bytes())
            .map_err(|error| format!("无法写入 Photoshop 启动脚本：{error}"))?;
        let mut command = Command::new("powershell.exe");
        command
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&runner_path);
        run_timed_command(
            command,
            PHOTOSHOP_BUILD_TIMEOUT_SECONDS,
            "Photoshop 构建",
            None,
        )?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return Err("当前系统暂不支持自动启动 Photoshop".to_string());

    let log_is_fresh = log_path
        .metadata()
        .and_then(|metadata| metadata.modified())
        .map(|modified| modified >= build_started)
        .unwrap_or(false);
    if !log_is_fresh || !next_psd_path.is_file() || !preview_path.is_file() {
        return Err(format!(
            "Photoshop 没有完成本轮真实构建，请查看 {}",
            log_path.to_string_lossy()
        ));
    }
    let log = fs::read_to_string(&log_path).unwrap_or_default();
    if log.contains("ERROR=") {
        return Err(format!(
            "Photoshop 构建失败：{}",
            log.lines().next().unwrap_or("未知错误")
        ));
    }
    let current_manifest=read_json_value(&original_manifest_path,"重新核实PSD清单")?;
    if psd_integrity::prepare(job_dir,&current_manifest,&bridge)?.key!=prepared.key {
        return Err("构建期间源、资产或字体布局发生变化，旧交付保留，新结果仅供诊断".into());
    }
    psd_integrity::publish(job_dir, &run_dir, &prepared.key)?;
    fs::copy(&log_path, job_dir.join("photoshop-build.log")).map_err(|error| format!("无法保留构建日志：{error}"))?;
    Ok((psd_path, job_dir.join("delivery-preview.png"), job_dir.join("photoshop-build.log")))
}

fn delivery_audit_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["version", "round", "verdict", "visualMatch", "summary", "actions", "blockers"],
        "properties": {
            "version": {"type": "string"},
            "round": {"type": "integer", "minimum": 1, "maximum": 3},
            "verdict": {"type": "string", "enum": ["pass", "repair", "blocked"]},
            "visualMatch": {"type": "boolean"},
            "summary": {"type": "string"},
            "actions": {"type": "array", "items": {
                "type": "object", "additionalProperties": false,
                "required": ["id", "kind", "repairable", "reason", "boundsNormalized", "role", "zIndex", "unicodeText", "fontSizePt", "color"],
                "properties": {
                    "id": {"type": "string"},
                    "kind": {"type": "string", "enum": ["placement", "classification", "z_order", "text_transcription", "ppi", "alpha", "missing_input"]},
                    "repairable": {"type": "boolean"},
                    "reason": {"type": "string"},
                    "boundsNormalized": {"anyOf": [{"type": "null"}, {"type": "object", "additionalProperties": false, "required": ["x", "y", "width", "height"], "properties": {"x": {"type": "number"}, "y": {"type": "number"}, "width": {"type": "number"}, "height": {"type": "number"}}}]},
                    "role": {"anyOf": [{"type": "null"}, {"type": "string", "enum": ["background", "decoration", "visual", "text"]}]},
                    "zIndex": {"anyOf": [{"type": "null"}, {"type": "integer"}]},
                    "unicodeText": {"anyOf": [{"type": "null"}, {"type": "string"}]},
                    "fontSizePt": {"anyOf": [{"type": "null"}, {"type": "number"}]},
                    "color": {"anyOf": [{"type": "null"}, {"type": "string"}]}
                }
            }},
            "blockers": {"type": "array", "items": {"type": "string"}}
        }
    })
}

#[allow(dead_code)]
fn run_codex_delivery_audit(
    binary: &Path,
    job_dir: &Path,
    manifest: &Value,
    reference: &Path,
    preview: &Path,
    round: u8,
) -> Result<DeliveryRepairPlan, String> {
    let work_dir = job_dir
        .join("work")
        .join("delivery-audit")
        .join(format!("round-{round}"));
    fs::create_dir_all(&work_dir).map_err(|error| format!("无法创建自动质检目录：{error}"))?;
    let schema_path = work_dir.join("repair-plan.schema.json");
    atomic_write_json(&schema_path, &delivery_audit_schema())?;
    let manifest_text = serde_json::to_string_pretty(manifest)
        .map_err(|error| format!("无法整理布局清单：{error}"))?;
    let prompt = format!(
        r#"你是包装正面布局稿的后台质检员。第一张图是客户选中的原设计/参考图，第二张图是 Photoshop 从当前分层 PSD 导出的真实合成预览。请逐项比较可见内容、位置、比例、裁切、拉伸、层级、文字和透明棋盘格污染，只输出符合 schema 的 JSON 修正计划。

当前是第 {round} 轮，坐标清单如下：
{manifest_text}

规则：
1. 只针对清单中已有 id；boundsNormalized 使用相对整张画布 0..1 坐标。
2. 可自动修复 placement、classification、z_order，以及从参考图逐字可见的 text_transcription。不要猜测看不清的字，不要发明客户正式文案。
3. M01 这类圈选项要按实际像素判断，不能因名称写着“主体”就归为主体。
4. 不允许建议拉伸视觉元素；以保持原始宽高比为前提。
5. 正式 Logo、核准文案、正式刀线、印刷参数属于 blocker，不能伪造，也不影响你继续修正可见布局。
6. PPI 或透明棋盘格问题要列出，但本轮不调用任何付费接口；repairable 必须为 false。
7. 只有位置、比例、裁切、层级、可见转录和明显污染均已达到可接受的高还原布局稿时 visualMatch 才为 true。"#
    );
    fs::write(work_dir.join("audit-prompt.txt"), &prompt)
        .map_err(|error| format!("无法保存自动质检要求：{error}"))?;
    let last_message = work_dir.join("repair-plan.json");
    let mut command = Command::new(binary);
    command.args(["-a", "never", "exec"]);
    configure_codex_image_worker(&mut command);
    command
        .args([
            "--skip-git-repo-check",
            "--ephemeral",
            "-s",
            "read-only",
            "-C",
        ])
        .arg(job_dir)
        .arg("--output-schema")
        .arg(&schema_path)
        .arg("-o")
        .arg(&last_message)
        .arg("-i")
        .arg(reference)
        .arg("-i")
        .arg(preview)
        .arg("-");
    run_timed_command_to_files(
        command,
        CODEX_AUDIT_TIMEOUT_SECONDS,
        "Codex 自动质检",
        &prompt,
        &work_dir.join("codex-stdout.log"),
        &work_dir.join("codex-stderr.log"),
        |elapsed| {
            if elapsed % 2 != 0 {
                return;
            }
            let status_path = job_dir.join("processing-status.json");
            let Ok(mut status) = read_json_value(&status_path, "加工状态") else {
                return;
            };
            let minutes = elapsed / 60;
            let seconds = elapsed % 60;
            status["currentElapsedSeconds"] = json!(elapsed);
            status["message"] = json!(format!(
                "Codex 正在比较两张图，第 {round} 轮已检查 {minutes}分{seconds:02}秒（最长 8 分钟）"
            ));
            status["automationMessage"] = json!(format!(
                "第 {round} 轮视觉检查进行中，已用时 {minutes}分{seconds:02}秒"
            ));
            let _ = write_processing_status(&status_path, &status);
        },
    )?;
    let mut plan: DeliveryRepairPlan = serde_json::from_slice(
        &fs::read(&last_message).map_err(|error| format!("Codex 未写出修正计划：{error}"))?,
    )
    .map_err(|error| format!("Codex 修正计划格式错误：{error}"))?;
    plan.round = round;
    if !matches!(plan.verdict.as_str(), "pass" | "repair" | "blocked") {
        return Err("Codex 修正计划包含未知结论".to_string());
    }
    atomic_write_json(
        &job_dir.join(format!("repair-plan.round-{round}.json")),
        &serde_json::to_value(&plan).map_err(|error| format!("无法归档修正计划：{error}"))?,
    )?;
    Ok(plan)
}

#[cfg(test)]
fn valid_normalized_bounds(bounds: &NormalizedBounds) -> bool {
    bounds.x.is_finite()
        && bounds.y.is_finite()
        && bounds.width.is_finite()
        && bounds.height.is_finite()
        && bounds.x >= 0.0
        && bounds.y >= 0.0
        && bounds.width >= 0.01
        && bounds.height >= 0.01
        && bounds.x + bounds.width <= 1.001
        && bounds.y + bounds.height <= 1.001
}

#[cfg(test)]
fn apply_delivery_repair_plan(manifest: &mut Value, plan: &DeliveryRepairPlan) -> usize {
    let width_mm = manifest
        .pointer("/canvas/width_mm")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let height_mm = manifest
        .pointer("/canvas/height_mm")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let Some(items) = manifest.get_mut("items").and_then(Value::as_array_mut) else {
        return 0;
    };
    let mut changes = 0;
    for action in plan.actions.iter().filter(|action| action.repairable) {
        let Some(item) = items
            .iter_mut()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(action.id.as_str()))
        else {
            continue;
        };
        match action.kind.as_str() {
            "placement" => {
                if let Some(bounds) = &action.bounds_normalized {
                    if valid_normalized_bounds(bounds) && width_mm > 0.0 && height_mm > 0.0 {
                        let next_bounds = json!({"x": bounds.x * width_mm, "y": bounds.y * height_mm, "width": bounds.width * width_mm, "height": bounds.height * height_mm});
                        let next_placement =
                            if item.get("role").and_then(Value::as_str) == Some("background") {
                                "cover"
                            } else {
                                "contain"
                            };
                        if item.get("bounds_mm") != Some(&next_bounds)
                            || item.get("placement").and_then(Value::as_str) != Some(next_placement)
                        {
                            item["bounds_mm"] = next_bounds;
                            item["placement"] = json!(next_placement);
                            changes += 1;
                        }
                    }
                }
            }
            "classification" => {
                if let Some(role) = action.role.as_deref() {
                    if matches!(role, "background" | "decoration" | "visual" | "text")
                        && item.get("role").and_then(Value::as_str) != Some(role)
                    {
                        item["role"] = json!(role);
                        changes += 1;
                    }
                }
            }
            "z_order" => {
                if let Some(z_index) = action.z_index {
                    if (-1000..=10000).contains(&z_index)
                        && item.get("z_index").and_then(Value::as_i64) != Some(z_index)
                    {
                        item["z_index"] = json!(z_index);
                        changes += 1;
                    }
                }
            }
            "text_transcription" if item.get("role").and_then(Value::as_str) == Some("text") => {
                if let Some(text) = action
                    .unicode_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty() && text.chars().count() <= 240)
                {
                    let mut changed = item.get("unicode_text").and_then(Value::as_str)
                        != Some(text)
                        || item.get("status").and_then(Value::as_str)
                            != Some("reference_text_pending_approval");
                    item["unicode_text"] = json!(text);
                    item["status"] = json!("reference_text_pending_approval");
                    if let Some(size) = action
                        .font_size_pt
                        .filter(|size| (5.0..=160.0).contains(size))
                    {
                        changed |=
                            item.pointer("/font/size_pt").and_then(Value::as_f64) != Some(size);
                        item["font"]["size_pt"] = json!(size);
                    }
                    if let Some(color) = action
                        .color
                        .as_deref()
                        .filter(|color| color.len() == 7 && color.starts_with('#'))
                    {
                        changed |=
                            item.pointer("/font/color").and_then(Value::as_str) != Some(color);
                        item["font"]["color"] = json!(color);
                    }
                    changes += usize::from(changed);
                }
            }
            _ => {}
        }
    }
    changes
}

fn write_coordinate_authority(job_dir: &Path, manifest: &Value) -> Result<(), String> {
    let mut layout = manifest.clone();
    layout["schema_version"] = json!("prepress-layout.v1.6.1");
    layout["authority"] = json!("coordinate");
    atomic_write_json(&job_dir.join("layout.json"), &layout)?;
    atomic_write_json(&job_dir.join("reconstruction_manifest.json"), manifest)
}

fn delivery_quality(job_dir: &Path, manifest: &Value) -> (String, Vec<String>, Vec<Value>) {
    let mut issues = Vec::new();
    let mut ppi_checks = Vec::new();
    if manifest.get("input_kind").and_then(Value::as_str) == Some("MOCKUP_REFERENCE") {
        issues.push("输入是包装效果图，不是核准平面正稿；必须补充平面母版后才能验收".to_string());
    }
    if let (Some(reference), Some(expected_hash)) = (
        manifest.get("source_reference").and_then(Value::as_str),
        manifest
            .get("source_reference_sha256")
            .and_then(Value::as_str),
    ) {
        match file_sha256(Path::new(reference)) {
            Ok(actual_hash) if actual_hash == expected_hash => {}
            Ok(_) => issues.push("源图指纹已变化，当前素材和坐标收据全部失效".to_string()),
            Err(_) => issues.push("无法重新读取源图，不能验证输入事实锁".to_string()),
        }
    } else {
        issues.push("缺少源图 SHA-256 事实锁".to_string());
    }
    let expected_brand = manifest
        .pointer("/truth_lock/brand_unicode")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let items = manifest
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut has_pending_text = false;
    for item in &items {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("未命名");
        let name = item.get("layer_name").and_then(Value::as_str).unwrap_or(id);
        if item.get("semantic_role").and_then(Value::as_str) == Some("brand") {
            let actual_brand = item.get("unicode_text").and_then(Value::as_str);
            match expected_brand {
                Some(expected) if actual_brand != Some(expected) => issues.push(format!(
                    "品牌事实锁不一致：要求“{expected}”，当前品牌层不是完全相同的 Unicode"
                )),
                None => issues.push("尚未提供品牌 Unicode 真值".to_string()),
                _ => {}
            }
            if item.get("source_route").and_then(Value::as_str)
                == Some("brand-placeholder-editable-text")
            {
                issues.push(format!(
                    "{name}（{id}）仍是锁字占位，正式 Logo 图形资产尚未提供"
                ));
            }
            if item.get("generation_route").and_then(Value::as_str) == Some("codex-imagegen") {
                issues.push(format!("{name}（{id}）品牌项错误进入了 ImageGen 路线"));
            }
        }
        if matches!(
            item.get("status").and_then(Value::as_str),
            Some(
                "text_pending_review"
                    | "reference_text_pending_approval"
                    | "approved_copy_required"
                    | "official_brand_asset_required"
                    | "brand_truth_required"
                    | "typography_spec_required"
            )
        ) {
            has_pending_text = true;
        }
        let Some(bounds) = item.get("bounds_mm") else {
            issues.push(format!("{name}（{id}）缺少有效布局坐标"));
            continue;
        };
        let width_mm = bounds.get("width").and_then(Value::as_f64).unwrap_or(0.0);
        let height_mm = bounds.get("height").and_then(Value::as_f64).unwrap_or(0.0);
        if width_mm <= 0.0 || height_mm <= 0.0 {
            issues.push(format!("{name}（{id}）布局尺寸无效"));
            continue;
        }
        if item.get("role").and_then(Value::as_str) == Some("text") {
            continue;
        }
        if item.get("source_route").and_then(Value::as_str) == Some("simple-geometry") {
            let Some(asset_relative) = item.get("asset_path").and_then(Value::as_str) else {
                issues.push(format!("{name}（{id}）本地几何项缺少 SVG 资产"));
                continue;
            };
            let asset = job_dir.join(asset_relative);
            let valid_svg = fs::read_to_string(&asset)
                .map(|svg| {
                    svg.contains("<svg")
                        && (svg.contains("<rect") || svg.contains("<ellipse"))
                        && svg.contains("data-bbox")
                })
                .unwrap_or(false);
            if !valid_svg {
                issues.push(format!("{name}（{id}）本地几何 SVG 缺失或结构无效"));
            }
            if let Some(expected_hash) = item.get("asset_sha256").and_then(Value::as_str) {
                if file_sha256(&asset).ok().as_deref() != Some(expected_hash) {
                    issues.push(format!("{name}（{id}）SVG 指纹与生成收据不一致"));
                }
            } else {
                issues.push(format!("{name}（{id}）缺少 SVG 指纹收据"));
            }
            continue;
        }
        let Some(asset_relative) = item.get("asset_path").and_then(Value::as_str) else {
            issues.push(format!("{name}（{id}）缺少可追溯视觉素材"));
            continue;
        };
        let asset = job_dir.join(asset_relative);
        let Some(info) = inspect_complete_png_with_alpha(&asset, None) else {
            issues.push(format!("{name}（{id}）素材缺失、损坏或格式不合格"));
            continue;
        };
        if let Some(expected_hash) = item.get("asset_sha256").and_then(Value::as_str) {
            if file_sha256(&asset).ok().as_deref() != Some(expected_hash) {
                issues.push(format!(
                    "{name}（{id}）素材内容与生成时的 SHA-256 收据不一致"
                ));
            }
        } else {
            issues.push(format!("{name}（{id}）缺少素材 SHA-256 收据"));
        }
        let placement = item.get("placement").and_then(Value::as_str).unwrap_or(
            if item.get("role").and_then(Value::as_str) == Some("background") {
                "cover"
            } else {
                "contain"
            },
        );
        let (content_width_px, content_height_px) =
            png_visible_content_size(&asset).unwrap_or((info.width, info.height));
        let asset_ratio = content_width_px as f64 / content_height_px as f64;
        let box_ratio = width_mm / height_mm;
        let (placed_width_mm, placed_height_mm) = if placement == "contain" {
            if asset_ratio >= box_ratio {
                (width_mm, width_mm / asset_ratio)
            } else {
                (height_mm * asset_ratio, height_mm)
            }
        } else if placement == "cover" {
            if asset_ratio >= box_ratio {
                (height_mm * asset_ratio, height_mm)
            } else {
                (width_mm, width_mm / asset_ratio)
            }
        } else {
            (width_mm, height_mm)
        };
        let horizontal_ppi = content_width_px as f64 / (placed_width_mm / 25.4);
        let vertical_ppi = content_height_px as f64 / (placed_height_mm / 25.4);
        let effective_ppi = horizontal_ppi.min(vertical_ppi);
        let passed = effective_ppi + 0.05 >= 300.0;
        ppi_checks.push(json!({
            "id": id,
            "name": name,
            "widthPx": info.width,
            "heightPx": info.height,
            "visibleWidthPx": content_width_px,
            "visibleHeightPx": content_height_px,
            "effectivePpi": (effective_ppi * 10.0).round() / 10.0,
            "placedWidthMm": (placed_width_mm * 10.0).round() / 10.0,
            "placedHeightMm": (placed_height_mm * 10.0).round() / 10.0,
            "passed": passed
        }));
        if !passed {
            issues.push(format!(
                "{}（{}）有效清晰度约 {:.0} PPI，低于 300 PPI",
                name, id, effective_ppi
            ));
        }
        if item.get("alpha_required").and_then(Value::as_bool) == Some(true)
            && !png_has_transparent_pixels(&asset)
        {
            issues.push(format!(
                "{}（{}）没有可用的真实透明区域，需要重新生成或清理 alpha",
                name, id
            ));
        }
        if item.get("alpha_required").and_then(Value::as_bool) == Some(true) {
            if let Some(alpha) = png_alpha_stats(&asset) {
                if alpha.partial_fraction > 0.35 {
                    issues.push(format!(
                        "{}（{}）有 {:.1}% 像素为半透明，容易被底色透染",
                        name,
                        id,
                        alpha.partial_fraction * 100.0
                    ));
                }
                if alpha.transparent_fraction < 0.01 {
                    issues.push(format!("{}（{}）透明画布不足，可能携带整块背景", name, id));
                }
            }
        }
    }
    if has_pending_text {
        issues.push("可编辑文字来自占位或参考图转录，仍需客户核准并逐字校对".to_string());
    }
    let has_dieline = manifest.get("dieline").is_some()
        || job_dir.join("formal-dieline.ai").is_file()
        || job_dir.join("formal-dieline.pdf").is_file();
    if !has_dieline {
        issues.push("尚未导入正式刀线，当前文件不能作为生产稿放行".to_string());
    }
    issues.push("视觉比对只能作诊断；当前版本尚无已发布的独立布局签署收据".to_string());
    let status = if issues.is_empty() {
        "ready"
    } else {
        "needs_correction"
    };
    (status.to_string(), issues, ppi_checks)
}

fn attach_delivery_report(job_dir: &Path, status: &mut Value) -> Result<(), String> {
    let manifest_path = job_dir.join("reconstruction_manifest.json");
    let manifest: Value = serde_json::from_slice(
        &fs::read(&manifest_path).map_err(|error| format!("无法读取交付清单：{error}"))?,
    )
    .map_err(|error| format!("交付清单已损坏：{error}"))?;
    let (quality_status, quality_issues, ppi_checks) = delivery_quality(job_dir, &manifest);
    let preview_path = job_dir.join("delivery-preview.png");
    let audit_path = job_dir.join("delivery-audit.txt");
    let mut audit_lines = vec![
        "版匠交付检查".to_string(),
        "交付状态=PSD_BUILT_UNVALIDATED".to_string(),
        format!("确定性诊断={quality_status}"),
        "声明=LAYOUT_DRAFT / NOT_PRODUCTION_APPROVED".to_string(),
        String::new(),
        "有效 PPI：".to_string(),
    ];
    for check in &ppi_checks {
        audit_lines.push(format!(
            "{} {} = {:.1} PPI [{}]",
            check.get("id").and_then(Value::as_str).unwrap_or(""),
            check.get("name").and_then(Value::as_str).unwrap_or(""),
            check
                .get("effectivePpi")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            if check.get("passed").and_then(Value::as_bool) == Some(true) {
                "PASS"
            } else {
                "FAIL"
            }
        ));
    }
    audit_lines.push(String::new());
    audit_lines.push("待处理问题：".to_string());
    for issue in &quality_issues {
        audit_lines.push(format!("- {issue}"));
    }
    fs::write(&audit_path, audit_lines.join("\n"))
        .map_err(|error| format!("无法保存交付检查：{error}"))?;
    status["deliveryPreviewPath"] = if preview_path.is_file() {
        json!(preview_path.to_string_lossy().to_string())
    } else {
        Value::Null
    };
    status["jobFolder"] = json!(job_dir.to_string_lossy().to_string());
    status["deliveryAuditPath"] = json!(audit_path.to_string_lossy().to_string());
    status["qualityStatus"] = json!(quality_status);
    status["qualityIssues"] = json!(quality_issues);
    status["ppiChecks"] = json!(ppi_checks);
    Ok(())
}

// Registration is provisional until a worker owns it. Every early error releases it.
struct PendingProcessingRegistration<'a> {
    active: &'a Mutex<HashSet<String>>,
    id: String,
    armed: bool,
}
impl<'a> PendingProcessingRegistration<'a> {
    fn acquire(active: &'a Mutex<HashSet<String>>, id: &str) -> Result<Option<Self>, String> {
        let mut jobs = active.lock().map_err(|_| "加工任务状态暂不可用".to_string())?;
        if !jobs.insert(id.to_string()) { return Ok(None); }
        Ok(Some(Self { active, id: id.to_string(), armed: true }))
    }
    fn handoff(mut self) { self.armed = false; }
}
impl Drop for PendingProcessingRegistration<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut jobs) = self.active.lock() { jobs.remove(&self.id); }
        }
    }
}

fn reserve_new_processing_directory(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建加工目录：{error}"))?;
    }
    fs::create_dir(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            "加工任务已经存在，旧素材与 PSD 已保留；请继续原任务".to_string()
        } else { format!("无法创建加工目录：{error}") }
    })
}

fn restore_metadata_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension("rollback.tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("无法写入恢复文件：{error}"))?;
    fs::rename(&temporary, path).map_err(|error| format!("无法恢复原文件：{error}"))
}

fn spawn_processing_job(app: AppHandle, request: ProcessingJobRequest) {
    let app_for_job = app.clone();
    let job_id_for_job = request.job_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _registration = element_candidates::JobLease::from_registered(&app_for_job, &job_id_for_job);
        if let Err(error) = run_processing_job(app_for_job.clone(), request) {
            if let Ok(job_dir) = processing_job_dir(&app_for_job, &job_id_for_job) {
                let path = job_dir.join("processing-status.json");
                let mut status = fs::read(&path)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .unwrap_or_else(|| json!({}));
                status["status"] = json!("failed");
                status["message"] = json!(error);
                let _ = atomic_write_json(&path, &status);
            }
        }
    });
}

#[tauri::command]
fn start_processing_job(
    app: AppHandle,
    state: State<'_, AppState>,
    mut request: ProcessingJobRequest,
) -> Result<String, String> {
    if request.items.is_empty() || request.items.len() > 40 {
        return Err("拆分项目数量无效".to_string());
    }
    if !(10.0..=2000.0).contains(&request.width_mm) || !(10.0..=2000.0).contains(&request.height_mm)
    {
        return Err("设计尺寸无效".to_string());
    }
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用目录：{error}"))?;
    let source = PathBuf::from(&request.selected_image_path)
        .canonicalize()
        .map_err(|_| "选中的设计图不存在".to_string())?;
    let allowed = app_data.canonicalize().unwrap_or(app_data);
    if !source.starts_with(&allowed) || !source.is_file() || !is_image_path(&source) {
        return Err("设计图不在版匠的本地安全目录中".to_string());
    }
    let job_id = safe_segment(&request.job_id)?;
    request.job_id = job_id.clone();
    request.selected_image_path = source.to_string_lossy().to_string();
    request.brand_unicode = normalized_brand_unicode(request.brand_unicode.as_deref())?;
    let job_dir = processing_job_dir(&app, &job_id)?;
    let pending = PendingProcessingRegistration::acquire(&state.active_processing_jobs, &job_id)?
        .ok_or_else(|| "这个加工任务已经在运行，旧成果未改变".to_string())?;
    reserve_new_processing_directory(&job_dir)?;
    create_input_contract(&job_dir, &request, &source)?;
    atomic_write_json(
        &job_dir.join("processing-request.json"),
        &serde_json::to_value(&request).map_err(|error| format!("无法保存加工要求：{error}"))?,
    )?;
    let item_status: Vec<Value> = request.items.iter().map(|item| json!({
        "id": item.id, "name": item.name, "role": item.role, "status": "waiting", "message": "等待处理",
        "previewPath": null, "assetRelativePath": null
    })).collect();
    atomic_write_json(
        &job_dir.join("processing-status.json"),
        &json!({
            "schemaVersion": "prepress-processing-job.v1", "jobId": job_id, "status": "queued", "percent": 0,
            "currentItemId": null, "currentLabel": "正在准备拆分任务", "currentElapsedSeconds": 0, "currentPhase": "正在启动本地助手", "message": "任务已进入本机队列",
            "items": item_status, "manifestPath": null, "psdReady": false, "psdPath": null,
            "deliveryState": if layout_source_is_approved(&request) {Value::Null} else {json!("NEEDS_LAYOUT_SOURCE")}
        }),
    )?;
    if !layout_source_is_approved(&request) {
        let status_path = job_dir.join("processing-status.json");
        let mut status = read_json_value(&status_path, "加工状态")?;
        mark_needs_layout_source(&mut status);
        write_processing_status(&status_path, &status)?;
        return Ok(job_id);
    }
    let request_for_job = ProcessingJobRequest {
        job_id: job_id.clone(),
        ..request
    };
    spawn_processing_job(app, request_for_job);
    pending.handoff();
    Ok(job_id)
}

#[tauri::command]
fn append_processing_items(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ProcessingJobRequest,
) -> Result<String, String> {
    if request.items.is_empty() || request.items.len() > 40 {
        return Err("没有可追加的拆分元素".to_string());
    }
    let job_id = safe_segment(&request.job_id)?;
    let pending = PendingProcessingRegistration::acquire(&state.active_processing_jobs, &job_id)?
        .ok_or_else(|| "当前任务正在操作，请完成后再补充".to_string())?;
    let job_dir = processing_job_dir(&app, &job_id)?;
    let request_path = job_dir.join("processing-request.json");
    let status_path = job_dir.join("processing-status.json");
    let original_request = fs::read(&request_path).map_err(|error| format!("无法读取原加工要求：{error}"))?;
    let original_status = fs::read(&status_path).map_err(|error| format!("无法读取原加工状态：{error}"))?;
    let mut saved_request: ProcessingJobRequest = serde_json::from_slice(&original_request)
    .map_err(|error| format!("原加工要求已损坏：{error}"))?;
    let saved_source = PathBuf::from(&saved_request.selected_image_path)
        .canonicalize()
        .map_err(|_| "原设计图已不存在".to_string())?;
    let requested_source = PathBuf::from(&request.selected_image_path)
        .canonicalize()
        .map_err(|_| "当前设计图已不存在".to_string())?;
    ensure_input_contract(&job_dir, &saved_request, &saved_source)?;
    if !layout_source_is_approved(&saved_request) {
        let mut status = read_json_value(&status_path, "原加工状态")?;
        mark_needs_layout_source(&mut status);
        write_processing_status(&status_path, &status)?;
        return Ok(job_id);
    }
    if saved_source != requested_source
        || (saved_request.width_mm - request.width_mm).abs() > 0.01
        || (saved_request.height_mm - request.height_mm).abs() > 0.01
        || saved_request.input_kind != request.input_kind
        || saved_request.layout_source_approved != request.layout_source_approved
        || normalized_brand_unicode(saved_request.brand_unicode.as_deref())?
            != normalized_brand_unicode(request.brand_unicode.as_deref())?
    {
        return Err("APPEND_REQUIRES_NEW_JOB:设计图或尺寸已经变化，需要开始一个新任务".to_string());
    }
    let additions = unique_processing_additions(&saved_request.items, request.items);
    if additions.is_empty() {
        return Err("没有新增元素；旧素材仍然完整，不需要重新加工".to_string());
    }
    if saved_request.items.len() + additions.len() > 40 {
        return Err("拆分项目总数不能超过 40 项".to_string());
    }

    let mut status: Value = serde_json::from_slice(&original_status)
    .map_err(|error| format!("原加工状态已损坏：{error}"))?;
    if matches!(
        status.get("status").and_then(Value::as_str),
        Some("queued" | "working")
    ) {
        return Err("当前仍有元素正在加工，请完成后再补充".to_string());
    }
    let addition_count = additions.len();
    saved_request.items.extend(additions.iter().cloned());
    if let Some(items) = status.get_mut("items").and_then(Value::as_array_mut) {
        items.extend(additions.iter().map(|item| json!({
            "id": item.id, "name": item.name, "role": item.role, "status": "waiting", "message": "新增元素，等待处理",
            "previewPath": null, "assetRelativePath": null
        })));
    } else {
        return Err("原加工状态缺少元素清单".to_string());
    }
    status["status"] = json!("queued");
    status["percent"] = json!(((finished_item_count(&status) as f64
        / saved_request.items.len() as f64)
        * 100.0)
        .round() as u64);
    status["currentItemId"] = Value::Null;
    status["currentLabel"] = json!(format!("新增 {addition_count} 个元素待加工"));
    status["currentElapsedSeconds"] = json!(0);
    status["currentPhase"] = json!("正在启动本地助手");
    status["message"] = json!(format!(
        "旧素材已保留，只加工新增的 {addition_count} 个元素"
    ));
    status["psdReady"] = json!(false);
    status["psdPath"] = Value::Null;
    status["psdNeedsRebuild"] = json!(true);
    status["deliveryPreviewPath"] = Value::Null;
    status["deliveryAuditPath"] = Value::Null;
    status["visualMatch"] = Value::Null;
    status["qualityStatus"] = json!("needs_correction");
    status["deliveryState"] = json!("ASSETS_READY");
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default().as_nanos();
    let backup = job_dir.join("work").join("append-backups").join(stamp.to_string());
    fs::create_dir_all(&backup).map_err(|error| format!("无法保存追加前快照：{error}"))?;
    fs::write(backup.join("processing-request.json"), &original_request)
        .map_err(|error| format!("无法保存原要求：{error}"))?;
    fs::write(backup.join("processing-status.json"), &original_status)
        .map_err(|error| format!("无法保存原状态：{error}"))?;
    let save_result = atomic_write_json(
        &request_path,
        &serde_json::to_value(&saved_request)
            .map_err(|error| format!("无法整理追加要求：{error}"))?,
    )
    .and_then(|_| write_processing_status(&status_path, &status));
    if let Err(error) = save_result {
        let restores = [restore_metadata_bytes(&request_path, &original_request),
            restore_metadata_bytes(&status_path, &original_status)];
        let failures: Vec<String> = restores.into_iter().filter_map(Result::err).collect();
        if !failures.is_empty() {
            return Err(format!("{error}；恢复失败：{}；原文件快照 {}", failures.join("；"), backup.display()));
        }
        return Err(format!("{error}；已恢复追加前的要求与状态"));
    }
    spawn_processing_job(app, saved_request);
    pending.handoff();
    Ok(job_id)
}

#[tauri::command]
fn find_better_processing_job(app: AppHandle, job_id: String) -> Result<Option<String>, String> {
    let job_id = safe_segment(&job_id)?;
    let current_dir = processing_job_dir(&app, &job_id)?;
    let current_request: ProcessingJobRequest = serde_json::from_slice(
        &fs::read(current_dir.join("processing-request.json"))
            .map_err(|error| format!("无法读取当前加工要求：{error}"))?,
    )
    .map_err(|error| format!("当前加工要求已损坏：{error}"))?;
    let current_source = PathBuf::from(&current_request.selected_image_path)
        .canonicalize()
        .map_err(|_| "当前设计图已不存在".to_string())?;
    ensure_input_contract(&current_dir, &current_request, &current_source)?;
    if !layout_source_is_approved(&current_request) {
        return Ok(None);
    }
    let processing_root = app_jobs_dir(&app)?.join("processing");
    let mut best: Option<(usize, std::time::SystemTime, String)> = None;
    for entry in fs::read_dir(processing_root)
        .map_err(|error| format!("无法查找历史加工任务：{error}"))?
        .flatten()
    {
        let candidate_id = entry.file_name().to_string_lossy().to_string();
        if candidate_id == job_id || !entry.path().is_dir() {
            continue;
        }
        let candidate_request: ProcessingJobRequest =
            match fs::read(entry.path().join("processing-request.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            {
                Some(value) => value,
                None => continue,
            };
        if candidate_request.items.len() <= current_request.items.len()
            || (candidate_request.width_mm - current_request.width_mm).abs() > 0.01
            || (candidate_request.height_mm - current_request.height_mm).abs() > 0.01
            || candidate_request.input_kind != current_request.input_kind
            || candidate_request.layout_source_approved != current_request.layout_source_approved
            || normalized_brand_unicode(candidate_request.brand_unicode.as_deref()).ok()
                != normalized_brand_unicode(current_request.brand_unicode.as_deref()).ok()
        {
            continue;
        }
        let candidate_source =
            match PathBuf::from(&candidate_request.selected_image_path).canonicalize() {
                Ok(value) => value,
                Err(_) => continue,
            };
        if candidate_source != current_source {
            continue;
        }
        if !layout_source_is_approved(&candidate_request)
            || ensure_input_contract(&entry.path(), &candidate_request, &candidate_source).is_err()
        {
            continue;
        }
        let mut status: Value = match fs::read(entry.path().join("processing-status.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        {
            Some(value) => value,
            None => continue,
        };
        migrate_legacy_delivery_state(
            &mut status,
            entry
                .path()
                .join("reconstruction_bridge_build.psd")
                .is_file(),
        );
        if status.get("status").and_then(Value::as_str) != Some("completed") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        let rank = (candidate_request.items.len(), modified, candidate_id);
        if best
            .as_ref()
            .map(|current| rank.0 > current.0 || (rank.0 == current.0 && rank.1 > current.1))
            .unwrap_or(true)
        {
            best = Some(rank);
        }
    }
    Ok(best.map(|(_, _, id)| id))
}

#[tauri::command]
fn resume_processing_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<String, String> {
    let job_id = safe_segment(&job_id)?;
    let pending = match PendingProcessingRegistration::acquire(&state.active_processing_jobs, &job_id)? {
        Some(pending) => pending,
        None => return Ok(job_id),
    };
    let job_dir = processing_job_dir(&app, &job_id)?;
    let request_path = job_dir.join("processing-request.json");
    let request: ProcessingJobRequest = match fs::read(&request_path)
        .map_err(|error| format!("无法读取上次加工要求：{error}"))
        .and_then(|bytes| {
            serde_json::from_slice(&bytes).map_err(|error| format!("上次加工要求已损坏：{error}"))
        }) {
        Ok(value) => value,
        Err(error) => {
            return Err(error);
        }
    };
    let source = match PathBuf::from(&request.selected_image_path).canonicalize() {
        Ok(value) => value,
        Err(_) => {
            return Err("选中的设计图已不存在".to_string());
        }
    };
    if let Err(error) = ensure_input_contract(&job_dir, &request, &source) {
        return Err(error);
    }
    let status_path = job_dir.join("processing-status.json");
    let mut status: Value = serde_json::from_slice(
        &fs::read(&status_path).map_err(|error| format!("无法读取上次加工状态：{error}"))?,
    )
    .map_err(|error| format!("上次加工状态已损坏：{error}"))?;
    let migrated = migrate_legacy_delivery_state(
        &mut status,
        job_dir.join("reconstruction_bridge_build.psd").is_file(),
    );
    if !layout_source_is_approved(&request) {
        mark_needs_layout_source(&mut status);
        write_processing_status(&status_path, &status)?;
        return Ok(job_id);
    }
    if status.get("status").and_then(Value::as_str) == Some("completed") {
        if migrated {
            let _ = write_processing_status(&status_path, &status);
        }
        return Ok(job_id);
    }
    status["status"] = json!("working");
    status["message"] = json!("正在从已保存的素材继续加工，不会重复生成已完成项目");
    write_processing_status(&status_path, &status)?;
    spawn_processing_job(
        app,
        ProcessingJobRequest {
            job_id: job_id.clone(),
            ..request
        },
    );
    pending.handoff();
    Ok(job_id)
}

#[tauri::command]
fn get_processing_job(app: AppHandle, job_id: String) -> Result<Value, String> {
    let job_dir = processing_job_dir(&app, &job_id)?;
    let path = job_dir.join("processing-status.json");
    let mut status: Value = serde_json::from_slice(
        &fs::read(&path).map_err(|error| format!("无法读取加工进度：{error}"))?,
    )
    .map_err(|error| format!("加工进度数据损坏：{error}"))?;
    let state = app.state::<AppState>();
    if state.active_processing_jobs.lock().map_err(|_| "任务锁不可用".to_string())?.contains(&job_id) { return Ok(status); }
    let psd_exists = job_dir.join("reconstruction_bridge_build.psd").is_file() && status.get("psdNeedsRebuild").and_then(Value::as_bool) != Some(true);
    let mut changed = migrate_legacy_delivery_state(&mut status, psd_exists);
    changed |= reconcile_persisted_input_gate(&job_dir, &mut status);
    if psd_exists && attach_delivery_report(&job_dir, &mut status).is_ok() {
        changed = true;
    }
    if changed {
        let _ = write_processing_status(&path, &status);
    }
    Ok(status)
}

fn build_layered_psd_pipeline(app: AppHandle, job_id: String) -> Result<PsdBuildResult, String> {
    let job_dir = processing_job_dir(&app, &job_id)?;
    let status_path = job_dir.join("processing-status.json");
    let mut status = read_json_value(&status_path, "加工状态")?;
    let request: ProcessingJobRequest = serde_json::from_value(read_json_value(
        &job_dir.join("processing-request.json"),
        "加工要求",
    )?)
    .map_err(|error| format!("加工要求已损坏：{error}"))?;
    let source = PathBuf::from(&request.selected_image_path)
        .canonicalize()
        .map_err(|_| "选中的设计图已不存在".to_string())?;
    ensure_input_contract(&job_dir, &request, &source)?;
    if !layout_source_is_approved(&request) {
        mark_needs_layout_source(&mut status);
        write_processing_status(&status_path, &status)?;
        return Err("NEEDS_LAYOUT_SOURCE:效果图不能直接生成生产分层 PSD".to_string());
    }
    if status.get("psdReady").and_then(Value::as_bool) != Some(true) {
        return Err("拆分素材尚未全部准备，暂不能生成 PSD".to_string());
    }
    let manifest_path = job_dir.join("reconstruction_manifest.json");
    if !manifest_path.is_file() {
        return Err("缺少 PSD 重建清单".to_string());
    }
    let mut manifest = read_json_value(&manifest_path, "PSD 重建清单")?;
    let previous_visual_approval = job_dir.join("visual-approved.json");
    if previous_visual_approval.is_file() {
        let archive_dir = job_dir.join("work").join("delivery-audit");
        fs::create_dir_all(&archive_dir).map_err(|error| format!("无法归档旧视觉检查：{error}"))?;
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        fs::rename(
            &previous_visual_approval,
            archive_dir.join(format!("visual-approved.stale-{timestamp}.json")),
        )
        .map_err(|error| format!("无法使旧视觉检查失效：{error}"))?;
    }
    for item in manifest
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        // Rebuild deterministic backgrounds from the approved request, never guess from a layer label.
        if item.get("source_route").and_then(Value::as_str) == Some("simple-geometry") && item.get("role").and_then(Value::as_str) != Some("background") {
            if let Some(spec) = request.items.iter().find(|spec| item.get("id").and_then(Value::as_str) == Some(spec.id.as_str()) && spec.role.as_deref() == Some("background")) {
                let (asset, fill, shape) = create_simple_geometry_asset(&source, &job_dir, spec)?;
                item["role"] = json!("background");
                item["placement"] = json!("stretch");
                item["asset_path"] = json!(format!("assets/{}", asset.file_name().unwrap().to_string_lossy()));
                item["asset_sha256"] = json!(file_sha256(&asset)?);
                item["geometry"] = json!({"shape": shape, "fill_color": fill, "fill_source": "dominant-region-sample"});
            }
        }
        if item.get("placement").is_none() {
            item["placement"] = json!(if item.get("role").and_then(Value::as_str) == Some("background") { "cover" } else { "contain" });
        }
        // The bridge and PPI audit must use the same alpha>=8 content boundary.
        item.as_object_mut().unwrap().remove("visible_content_px");
        if let Some(relative) = item.get("asset_path").and_then(Value::as_str) {
            let asset = job_dir.join(relative);
            if let (Some(info), Some((left, top, right, bottom))) = (inspect_complete_png_with_alpha(&asset, None), png_visible_content_bounds(&asset)) {
                item["visible_content_px"] = json!({"canvas_width": info.width, "canvas_height": info.height, "left": left, "top": top, "width": right-left, "height": bottom-top, "alpha_threshold": 8});
            }
        }
    }
    write_coordinate_authority(&job_dir, &manifest)?;
    status["automationStatus"] = json!("working");
    status["automationMessage"] = json!("正在建立 PSD");
    status["repairRounds"] = json!(0);
    set_delivery_progress(
        &status_path,
        &mut status,
        8,
        "建立 PSD",
        "正在组合分层文件",
        "Photoshop 正在按布局清单建立真实分层文件",
    )?;

    let (psd_path, _preview_path, log_path) = execute_photoshop_build(&job_dir, &manifest_path)?;
    status["psdNeedsRebuild"] = json!(false);
    atomic_write_json(
        &job_dir.join("repair-history.json"),
        &json!({
            "schemaVersion": "prepress-auto-repair-history.v2", "mode": "DISABLED_BY_GATE_ZERO",
            "maxRounds": 0, "completedRounds": 0, "plans": [],
            "claim": "LAYOUT_DRAFT / NOT_PRODUCTION_APPROVED",
            "reason": "自由模型审核不得修改品牌、文案、坐标或交付状态"
        }),
    )?;
    status["automationStatus"] = json!("disabled_by_gate_zero");
    status["automationMessage"] = json!("已关闭模型自由改稿；仅保留真实 PSD 和确定性检查结果");
    status["repairRounds"] = json!(0);
    status["visualMatch"] = Value::Null;
    set_delivery_progress(
        &status_path,
        &mut status,
        82,
        "确定性检查",
        "正在核对文件与素材",
        "正在检查真实预览、有效 PPI、透明素材和缺失资料",
    )?;
    attach_delivery_report(&job_dir, &mut status)?;
    mark_psd_built_unvalidated(&mut status, &psd_path);
    write_processing_status(&status_path, &status)?;
    Ok(PsdBuildResult {
        psd_path: psd_path.to_string_lossy().to_string(),
        log_path: log_path.to_string_lossy().to_string(),
        preview_path: status
            .get("deliveryPreviewPath")
            .and_then(Value::as_str)
            .map(str::to_string),
        job_folder: job_dir.to_string_lossy().to_string(),
        audit_path: status
            .get("deliveryAuditPath")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        quality_status: status
            .get("qualityStatus")
            .and_then(Value::as_str)
            .unwrap_or("needs_correction")
            .to_string(),
        quality_issues: status
            .get("qualityIssues")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        ppi_checks: status
            .get("ppiChecks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        automation_status: status
            .get("automationStatus")
            .and_then(Value::as_str)
            .unwrap_or("completed")
            .to_string(),
        automation_message: status
            .get("automationMessage")
            .and_then(Value::as_str)
            .unwrap_or("后台检查已完成")
            .to_string(),
        repair_rounds: status
            .get("repairRounds")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u8,
        delivery_state: DeliveryState::PsdBuiltUnvalidated,
    })
}

#[tauri::command]
async fn build_layered_psd(app: AppHandle, job_id: String) -> Result<PsdBuildResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = element_candidates::JobLease::acquire(&app, &job_id)?;
        let app_for_error = app.clone();
        let job_id_for_error = job_id.clone();
        match build_layered_psd_pipeline(app, job_id) {
            Ok(result) => Ok(result),
            Err(error) => {
                if let Ok(job_dir) = processing_job_dir(&app_for_error, &job_id_for_error) {
                    let status_path = job_dir.join("processing-status.json");
                    if let Ok(mut status) = read_json_value(&status_path, "加工状态") {
                        if error.starts_with("NEEDS_LAYOUT_SOURCE:") {
                            mark_needs_layout_source(&mut status);
                        } else {
                            mark_psd_build_failed_recoverable(&mut status, &error);
                        }
                        let _ = write_processing_status(&status_path, &status);
                    }
                }
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| format!("后台 PSD 任务异常结束：{error}"))?
}

fn checked_delivery_target(app: &AppHandle, job_id: &str, target: &str) -> Result<PathBuf, String> {
    let jobs_root = app_jobs_dir(app)?
        .canonicalize()
        .map_err(|error| format!("无法读取任务目录：{error}"))?;
    let job_dir = processing_job_dir(app, job_id)?
        .canonicalize()
        .map_err(|_| "交付任务不存在".to_string())?;
    if !job_dir.starts_with(&jobs_root) {
        return Err("交付路径不在版匠安全目录内".to_string());
    }
    let path = match target {
        "psd" | "reveal" => job_dir.join("reconstruction_bridge_build.psd"),
        "preview" => job_dir.join("delivery-preview.png"),
        "audit" => job_dir.join("delivery-audit.txt"),
        "folder" => job_dir,
        _ => return Err("未知的打开方式".to_string()),
    };
    let canonical = path
        .canonicalize()
        .map_err(|_| "本地交付文件尚未生成".to_string())?;
    if !canonical.starts_with(&jobs_root) {
        return Err("交付文件不在版匠安全目录内".to_string());
    }
    Ok(canonical)
}

#[tauri::command]
fn open_delivery_item(app: AppHandle, job_id: String, target: String) -> Result<String, String> {
    let job_id = safe_segment(&job_id)?;
    let path = checked_delivery_target(&app, &job_id, &target)?;
    #[cfg(target_os = "macos")]
    let output = if target == "psd" {
        Command::new("/usr/bin/open")
            .args(["-b", "com.adobe.Photoshop"])
            .arg(&path)
            .output()
            .or_else(|_| Command::new("/usr/bin/open").arg(&path).output())
    } else if target == "reveal" {
        Command::new("/usr/bin/open").arg("-R").arg(&path).output()
    } else {
        Command::new("/usr/bin/open").arg(&path).output()
    };
    #[cfg(target_os = "windows")]
    let output = if target == "reveal" {
        Command::new("explorer.exe")
            .arg(format!("/select,{}", path.to_string_lossy()))
            .output()
    } else if target == "folder" {
        Command::new("explorer.exe").arg(&path).output()
    } else {
        Command::new("cmd.exe")
            .args(["/C", "start", ""])
            .arg(&path)
            .output()
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let output: std::io::Result<std::process::Output> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "unsupported platform",
    ));
    let output = output.map_err(|error| format!("无法打开本地交付文件：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "无法打开本地交付文件：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(path.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_page_load(|webview,payload| {
            if payload.event()==tauri::webview::PageLoadEvent::Finished && pilot_output::smoke_on(webview.app_handle()) {
                let _=webview.eval(include_str!("../resources/pilot_smoke.js"));
            }
        })
        // Expose only commands used by the 2.3 workbench. Legacy processing,
        // keychain-backed uploads and matrix diagnostics remain unregistered.
        .invoke_handler(tauri::generate_handler![
            studio_v2::studio_engine_status,
            studio_v2::studio_generate_image,
            studio_v2::studio_split_layers,
            studio_v2::studio_ask,
            studio_v2::studio_cancel_image,
            studio_v2::studio_read_image,
            studio_v2::studio_save_temp_image,
            studio_v2::studio_export_file,
            pilot_output::studio_pilot_output,
            pilot_output::studio_pilot_smoke_done,
            studio_v2::studio_verify_psd,
            studio_v2::studio_reveal,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Prepress Studio");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_png(color_type: u8, complete: bool) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&1024u32.to_be_bytes());
        bytes.extend_from_slice(&1024u32.to_be_bytes());
        bytes.extend_from_slice(&[8, color_type, 0, 0, 0]);
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        if complete {
            bytes.extend_from_slice(&0u32.to_be_bytes());
            bytes.extend_from_slice(b"IEND");
            bytes.extend_from_slice(&[0, 0, 0, 0]);
        }
        bytes
    }

    #[test]
    fn png_receipt_requires_complete_file_and_expected_alpha() {
        let directory =
            std::env::temp_dir().join(format!("prepress-png-check-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let opaque = directory.join("opaque.png");
        let alpha = directory.join("alpha.png");
        let partial = directory.join("partial.png");
        fs::write(&opaque, minimal_png(2, true)).unwrap();
        fs::write(&alpha, minimal_png(6, true)).unwrap();
        fs::write(&partial, minimal_png(6, false)).unwrap();

        assert!(inspect_complete_png(&opaque, false).is_some());
        assert!(inspect_complete_png(&opaque, true).is_none());
        assert!(inspect_complete_png(&alpha, true).is_some());
        assert!(inspect_complete_png(&alpha, false).is_none());
        assert!(inspect_complete_png_with_alpha(&opaque, None).is_some());
        assert!(inspect_complete_png_with_alpha(&alpha, None).is_some());
        assert!(inspect_complete_png(&partial, true).is_none());

        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn append_keeps_existing_items_and_selects_only_new_ids() {
        let item = |id: &str, name: &str| ProcessingItemRequest {
            id: id.to_string(),
            name: name.to_string(),
            role: Some("decoration".to_string()),
            source_route: Some("raster-artwork".to_string()),
            region: None,
            completion_required: false,
            contains_readable_text: false,
            semantic_role: None,
            unicode_text: None,
        };
        let existing = vec![
            item("L01", "背景"),
            item("L02", "品牌"),
            item("L09", "装饰"),
        ];
        let requested = vec![
            item("L01", "完整背景底板"),
            item("L02", "全部文字"),
            item("M01", "右上角徽章"),
        ];
        let additions = unique_processing_additions(&existing, requested);

        assert_eq!(additions.len(), 1);
        assert_eq!(additions[0].id, "M01");
        assert_eq!(existing.len() + additions.len(), 4);

        let status = json!({"items": [
            {"id": "L01", "status": "ready"},
            {"id": "L02", "status": "review"},
            {"id": "L09", "status": "ready"},
            {"id": "M01", "status": "waiting"}
        ]});
        assert_eq!(finished_item_count(&status), 3);
    }

    #[test]
    fn unknown_legacy_input_defaults_to_mockup_and_fails_closed() {
        let request: ProcessingJobRequest = serde_json::from_value(json!({
            "jobId": "legacy",
            "selectedImagePath": "/tmp/legacy.png",
            "widthMm": 180.0,
            "heightMm": 110.0,
            "items": []
        }))
        .unwrap();
        assert_eq!(request.input_kind, InputKind::MockupReference);
        assert!(!request.layout_source_approved);
        assert!(!layout_source_is_approved(&request));

        let mut status = json!({"status": "queued", "psdReady": true});
        mark_needs_layout_source(&mut status);
        assert_eq!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("NEEDS_LAYOUT_SOURCE")
        );
        assert_eq!(status.get("psdReady").and_then(Value::as_bool), Some(false));
    }

    #[test]
    fn input_contract_rejects_source_or_brand_mutation() {
        let directory =
            std::env::temp_dir().join(format!("prepress-input-lock-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let source = directory.join("source.png");
        fs::write(&source, minimal_png(2, true)).unwrap();
        let request = ProcessingJobRequest {
            job_id: "locked".to_string(),
            selected_image_path: source.to_string_lossy().to_string(),
            width_mm: 180.0,
            height_mm: 110.0,
            items: vec![],
            input_kind: InputKind::FlatFrontArtwork,
            layout_source_approved: true,
            brand_unicode: Some("示例".to_string()),
            source_provenance: Some("codex-imagegen".to_string()),
        };
        create_input_contract(&directory, &request, &source).unwrap();
        assert!(verify_input_contract(&directory, &request, &source).is_ok());

        let mut wrong_approval = request.clone();
        wrong_approval.layout_source_approved = false;
        assert!(verify_input_contract(&directory, &wrong_approval, &source).is_err());

        let mut wrong_brand = request.clone();
        wrong_brand.brand_unicode = Some("示列".to_string());
        assert!(verify_input_contract(&directory, &wrong_brand, &source).is_err());

        fs::write(&source, b"changed").unwrap();
        assert!(verify_input_contract(&directory, &request, &source).is_err());
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn brand_and_simple_geometry_never_require_imagegen() {
        let item = |name: &str, source_route: &str, role: &str, semantic_role: Option<&str>| {
            ProcessingItemRequest {
                id: "L02".to_string(),
                name: name.to_string(),
                role: Some(role.to_string()),
                source_route: Some(source_route.to_string()),
                region: Some(NormalizedBounds {
                    x: 0.0,
                    y: 0.0,
                    width: 0.2,
                    height: 0.2,
                }),
                completion_required: false,
                contains_readable_text: false,
                semantic_role: semantic_role.map(str::to_string),
                unicode_text: None,
            }
        };
        assert!(!item_requires_codex(&item(
            "品牌标志",
            "brand-placeholder",
            "icon",
            Some("brand")
        )));
        assert!(!item_requires_codex(&item(
            "旧版标志",
            "brand-placeholder-editable-text",
            "icon",
            None
        )));
        assert!(!item_requires_codex(&item(
            "右上角 LOGO",
            "raster-artwork",
            "icon",
            None
        )));
        assert!(!item_requires_codex(&item(
            "规格底板",
            "simple-geometry",
            "background-shape",
            None
        )));
        assert!(item_requires_codex(&item(
            "兔子装饰",
            "raster-artwork",
            "decoration",
            None
        )));
    }

    #[test]
    fn legacy_job_backfills_contract_and_finishes_needs_layout_source() {
        let directory =
            std::env::temp_dir().join(format!("prepress-legacy-gate-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let source = directory.join("source.png");
        fs::write(&source, minimal_png(2, true)).unwrap();
        atomic_write_json(
            &directory.join("processing-request.json"),
            &json!({
                "jobId": "legacy",
                "selectedImagePath": source,
                "widthMm": 180.0,
                "heightMm": 110.0,
                "items": []
            }),
        )
        .unwrap();
        let mut status = json!({
            "status": "psd_completed",
            "percent": 100,
            "psdReady": true,
            "deliveryState": "LAYOUT_VALIDATED"
        });
        assert!(reconcile_persisted_input_gate(&directory, &mut status));
        assert!(directory.join("input-contract.json").is_file());
        assert_eq!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("NEEDS_LAYOUT_SOURCE")
        );
        assert_eq!(status.get("psdReady").and_then(Value::as_bool), Some(false));
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn delivery_quality_detects_wrong_brand_truth() {
        let directory =
            std::env::temp_dir().join(format!("prepress-brand-lock-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let source = directory.join("source.png");
        fs::write(&source, minimal_png(2, true)).unwrap();
        let source_hash = file_sha256(&source).unwrap();
        let manifest = json!({
            "input_kind": "FLAT_FRONT_ARTWORK",
            "source_reference": source,
            "source_reference_sha256": source_hash,
            "truth_lock": {"brand_unicode": "示例"},
            "items": [{
                "id": "L02", "layer_name": "品牌", "role": "text",
                "semantic_role": "brand", "source_route": "brand-placeholder-editable-text",
                "unicode_text": "示列", "status": "official_brand_asset_required",
                "bounds_mm": {"x": 2, "y": 2, "width": 20, "height": 10}
            }]
        });
        let (_, issues, _) = delivery_quality(&directory, &manifest);
        assert!(issues.iter().any(|issue| issue.contains("要求“示例”")));
        assert!(issues.iter().any(|issue| issue.contains("正式 Logo")));
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn automatic_repair_changes_only_valid_manifest_fields() {
        let mut manifest = json!({
            "canvas": {"width_mm": 180.0, "height_mm": 110.0},
            "items": [
                {"id": "M01", "role": "visual", "bounds_mm": {"x": 0, "y": 0, "width": 10, "height": 10}, "z_index": 10},
                {"id": "L03", "role": "text", "unicode_text": "主标题", "font": {"size_pt": 12, "color": "#000000"}, "status": "text_pending_review"}
            ]
        });
        let plan = DeliveryRepairPlan {
            version: "prepress-auto-repair.v1".to_string(),
            round: 1,
            verdict: "repair".to_string(),
            visual_match: false,
            summary: "修正徽章分类并转录可见标题".to_string(),
            actions: vec![
                DeliveryRepairAction {
                    id: "M01".to_string(),
                    kind: "classification".to_string(),
                    repairable: true,
                    reason: "右上角圆形徽章".to_string(),
                    bounds_normalized: None,
                    role: Some("decoration".to_string()),
                    z_index: None,
                    unicode_text: None,
                    font_size_pt: None,
                    color: None,
                },
                DeliveryRepairAction {
                    id: "L03".to_string(),
                    kind: "text_transcription".to_string(),
                    repairable: true,
                    reason: "参考图中文字清晰可见".to_string(),
                    bounds_normalized: None,
                    role: None,
                    z_index: None,
                    unicode_text: Some("柔韧亲肤抽纸".to_string()),
                    font_size_pt: Some(28.0),
                    color: Some("#082C6C".to_string()),
                },
            ],
            blockers: vec!["缺正式刀线".to_string()],
        };

        assert_eq!(apply_delivery_repair_plan(&mut manifest, &plan), 2);
        assert_eq!(
            manifest.pointer("/items/0/role").and_then(Value::as_str),
            Some("decoration")
        );
        assert_eq!(
            manifest
                .pointer("/items/1/unicode_text")
                .and_then(Value::as_str),
            Some("柔韧亲肤抽纸")
        );
        assert_eq!(
            manifest.pointer("/items/1/status").and_then(Value::as_str),
            Some("reference_text_pending_approval")
        );
    }

    #[test]
    fn automatic_repair_rejects_out_of_canvas_bounds() {
        let mut manifest = json!({
            "canvas": {"width_mm": 180.0, "height_mm": 110.0},
            "items": [{"id": "L05", "role": "visual", "bounds_mm": {"x": 1, "y": 1, "width": 20, "height": 20}}]
        });
        let plan = DeliveryRepairPlan {
            version: "prepress-auto-repair.v1".to_string(),
            round: 1,
            verdict: "repair".to_string(),
            visual_match: false,
            summary: "非法坐标".to_string(),
            actions: vec![DeliveryRepairAction {
                id: "L05".to_string(),
                kind: "placement".to_string(),
                repairable: true,
                reason: "越界".to_string(),
                bounds_normalized: Some(NormalizedBounds {
                    x: 0.9,
                    y: 0.9,
                    width: 0.3,
                    height: 0.3,
                }),
                role: None,
                z_index: None,
                unicode_text: None,
                font_size_pt: None,
                color: None,
            }],
            blockers: vec![],
        };

        assert_eq!(apply_delivery_repair_plan(&mut manifest, &plan), 0);
        assert_eq!(
            manifest
                .pointer("/items/0/bounds_mm/x")
                .and_then(Value::as_i64),
            Some(1)
        );
    }

    #[test]
    fn successful_psd_build_finishes_unvalidated() {
        let mut status = json!({"status": "delivery_working", "percent": 82});
        let psd = Path::new("/tmp/example.psd");

        mark_psd_built_unvalidated(&mut status, psd);

        assert_eq!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("PSD_BUILT_UNVALIDATED")
        );
        assert_eq!(
            status.get("status").and_then(Value::as_str),
            Some("completed")
        );
        assert_ne!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("LAYOUT_VALIDATED")
        );
    }

    #[test]
    fn layout_signer_fails_closed_without_released_receipts() {
        let mut status = json!({"deliveryState": "PSD_BUILT_UNVALIDATED"});
        let before = status.clone();

        assert!(try_sign_layout(&mut status, &json!({"result": "PASS"})).is_err());
        assert_eq!(status, before);
    }

    #[test]
    fn legacy_psd_completed_migrates_to_unvalidated() {
        let mut status = json!({"status": "psd_completed", "percent": 100});

        assert!(migrate_legacy_delivery_state(&mut status, true));
        assert_eq!(
            status.get("status").and_then(Value::as_str),
            Some("completed")
        );
        assert_eq!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("PSD_BUILT_UNVALIDATED")
        );
    }

    #[test]
    fn psd_build_failure_is_recoverable_not_completed_delivery() {
        let mut status = json!({"status": "delivery_working", "psdReady": true});

        mark_psd_build_failed_recoverable(&mut status, "Photoshop timeout");

        assert_eq!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("FAILED_RECOVERABLE")
        );
        assert_ne!(
            status.get("deliveryState").and_then(Value::as_str),
            Some("LAYOUT_VALIDATED")
        );
    }

    #[test]
    fn delivery_quality_fails_closed_on_missing_asset_and_bounds() {
        let directory =
            std::env::temp_dir().join(format!("prepress-delivery-quality-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let manifest = json!({"items": [
            {"id": "A", "layer_name": "缺素材", "role": "visual", "bounds_mm": {"x": 0, "y": 0, "width": 10, "height": 10}},
            {"id": "B", "layer_name": "缺坐标", "role": "visual", "asset_path": "assets/missing.png"}
        ]});

        let (quality, issues, _) = delivery_quality(&directory, &manifest);

        assert_eq!(quality, "needs_correction");
        assert!(issues
            .iter()
            .any(|issue| issue.contains("缺少可追溯视觉素材")));
        assert!(issues
            .iter()
            .any(|issue| issue.contains("缺少有效布局坐标")));
        assert!(issues
            .iter()
            .any(|issue| issue.contains("独立布局签署收据")));
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn timed_command_accepts_a_real_completed_process() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf done"]);
        assert!(run_timed_command(command, 2, "测试命令", None).is_ok());
    }
}

#[cfg(test)]
mod visible_placement_regression_tests {
    use super::*;
    fn write_rgba(path: &Path, w: u32, h: u32, pixels: &[u8]) {
        let mut encoder = png::Encoder::new(File::create(path).unwrap(), w, h);
        encoder.set_color(png::ColorType::Rgba); encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header().unwrap().write_image_data(pixels).unwrap();
    }
    #[test]
    fn alpha_content_ignores_faint_halo_and_padding_without_losing_pixel_origin() {
        let dir=std::env::temp_dir().join(format!("visible-bounds-{}",std::process::id()));fs::create_dir_all(&dir).unwrap();
        let mut pixels=vec![0u8;16*16*4];
        for y in 5..12 {for x in 4..10 {let i=(y*16+x)*4;pixels[i..i+4].copy_from_slice(&[25,90,50,255]);}}
        pixels[3]=1;pixels[(15*16+15)*4+3]=7;
        let original=dir.join("original.png");write_rgba(&original,16,16,&pixels);
        assert_eq!(png_visible_content_bounds(&original),Some((4,5,10,12)));
        assert_eq!(png_visible_content_size(&original),Some((6,7)));
        let mut padded=vec![0u8;32*32*4];
        for y in 0..16 {for x in 0..16 {let a=(y*16+x)*4;let b=((y+7)*32+x+6)*4;padded[b..b+4].copy_from_slice(&pixels[a..a+4]);}}
        let path=dir.join("padded.png");write_rgba(&path,32,32,&padded);
        assert_eq!(png_visible_content_bounds(&path),Some((10,12,16,19)));
        assert_eq!(png_visible_content_size(&path),Some((6,7)));fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn all_transparent_image_has_no_content_mapping() {
        let path=std::env::temp_dir().join(format!("empty-alpha-{}.png",std::process::id()));write_rgba(&path,8,8,&[0u8;8*8*4]);assert_eq!(png_visible_content_bounds(&path),None);fs::remove_file(path).unwrap();
    }
    #[test]
    fn explicit_background_is_full_rect_and_keeps_old_vector_asset() {
        let dir=std::env::temp_dir().join(format!("background-geometry-{}",std::process::id()));fs::create_dir_all(dir.join("assets")).unwrap();
        let source=dir.join("source.png");write_rgba(&source,16,16,&[250u8,250,240,255].repeat(256));
        let old=dir.join("assets/bg.svg");fs::write(&old,b"immutable old vector").unwrap();
        let item:ProcessingItemRequest=serde_json::from_value(json!({"id":"BG","name":"背景底板","role":"background","sourceRoute":"simple-geometry","region":{"x":0,"y":0,"width":1,"height":1}})).unwrap();
        let (path,_,shape)=create_simple_geometry_asset(&source,&dir,&item).unwrap();let svg=fs::read_to_string(&path).unwrap();
        assert_eq!(shape,"rectangle");assert!(path.ends_with("bg.background-v2.svg"));assert!(svg.contains("<rect x=\"0\" y=\"0\" width=\"1000\" height=\"1000\""));assert!(!svg.contains("rx="));assert_eq!(fs::read(&old).unwrap(),b"immutable old vector");fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn thin_decoration_between_color_samples_cannot_be_flattened_to_a_solid_background() {
        let dir=std::env::temp_dir().join(format!("source-texture-{}",std::process::id()));fs::create_dir_all(&dir).unwrap();
        let source=dir.join("source.png");let mut pixels=[250u8,250,240,255].repeat(256);
        pixels[..4].copy_from_slice(&[180,205,160,255]);write_rgba(&source,16,16,&pixels);
        let item:ProcessingItemRequest=serde_json::from_value(json!({"id":"BG","name":"山形底纹","role":"background","sourceRoute":"simple-geometry","region":{"x":0,"y":0,"width":1,"height":1}})).unwrap();
        assert_eq!(sample_region_color(&source,item.region.as_ref().unwrap()),Some("#FAFAF0".to_string()));
        assert!(create_simple_geometry_asset(&source,&dir,&item).unwrap_err().contains("禁止静默压成纯色"));
        assert!(!dir.join("assets/bg.background-v2.svg").exists());fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn a_transparent_pixel_does_not_prove_an_opaque_geometry_fill() {
        let path=std::env::temp_dir().join(format!("transparent-fill-{}.png",std::process::id()));let mut pixels=[250u8,250,240,255].repeat(256);pixels[3]=0;write_rgba(&path,16,16,&pixels);
        let b=NormalizedBounds{x:0.,y:0.,width:1.,height:1.};assert_eq!(region_is_exact_solid_color(&path,&b,"#FAFAF0"),Some(false));fs::remove_file(path).unwrap();
    }
}
