//! Opt-in Vertex provider for the studio commands. Codex keeps its existing worker.
use super::*;
use serde::de::DeserializeOwned;
use std::sync::OnceLock;

const WORKER: &str = include_str!("../resources/gemini_worker.py");
const MAX_LAYERS: usize = 8;
const WORKER_TIMEOUT: Duration = Duration::from_secs(370);
const LARGE_JOINT_TIMEOUT: Duration = Duration::from_secs(620);
const ASPECT_TOLERANCE_PCT: u128 = 3;
const RATIOS: &[&str] = &[
    "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9",
    "21:9",
];
const CANCELLED: &str = "AI 任务已取消";
static ACTIVE_JOBS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
static ACTIVE_REQUESTS: Mutex<usize> = Mutex::new(0);
const RUNTIME_TTL: Duration = Duration::from_secs(30);
static RUNTIME_CACHE: Mutex<Option<RuntimeCheck>> = Mutex::new(None);

struct RuntimeCheck {
    python: PathBuf,
    checked_at: Instant,
    ready: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Engine {
    #[default]
    Codex,
    Gemini,
}

// Read a single snapshot per command. No credential fields and no writes to app data.
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Settings {
    pub(crate) engine: Engine,
    project: String,
    location: Option<String>,
    python_path: Option<PathBuf>,
    planning_model: Option<String>,
    image_model: Option<String>,
    #[serde(skip)]
    local_adc: Option<PathBuf>,
}

impl Settings {
    pub(crate) fn read(app: &AppHandle) -> Result<Self, String> {
        Self::resolve(app.path().app_data_dir().ok().as_deref(), |key| {
            env::var_os(key)
        })
    }

    // A pilot selection belongs to one request. Never mutate the process environment
    // or the Finder file. A forced Codex rollback always wins, even with a broken file.
    pub(crate) fn selected(app: &AppHandle, selection: Option<Engine>) -> Result<Self, String> {
        if !Self::pilot(app) {
            if selection.is_some() {
                return Err("请使用独立包装工作台".into());
            }
            return Self::read(app);
        }
        Self::pilot_settings(
            app.path().app_data_dir().ok().as_deref(),
            selection,
            |key| env::var_os(key),
        )
    }

    pub(crate) fn pilot(app: &AppHandle) -> bool {
        app.config().identifier == "org.banjiang.studio"
    }

    fn pilot_settings(
        dir: Option<&Path>,
        selection: Option<Engine>,
        lookup: impl Fn(&str) -> Option<std::ffi::OsString>,
    ) -> Result<Self, String> {
        let forced = lookup("BANJIANG_STUDIO_ENGINE");
        if forced.as_deref() == Some(std::ffi::OsStr::new("codex"))
            && selection == Some(Engine::Gemini)
        {
            return Err("已强制回滚到 Codex，不能发起 Nano Banana 请求".into());
        }
        let mut settings = Self::resolve(dir, |key| {
            if key == "BANJIANG_STUDIO_ENGINE" {
                selection
                    .map(|mode| match mode {
                        Engine::Codex => "codex".into(),
                        Engine::Gemini => "gemini".into(),
                    })
                    .or_else(|| forced.clone())
            } else {
                lookup(key)
            }
        })?;
        if settings.engine == Engine::Gemini {
            settings.planning_model = Some("codex".into());
            let id = settings.project.as_bytes();
            if !(6..=30).contains(&id.len())
                || !id[0].is_ascii_lowercase()
                || id.ends_with(b"-")
                || !id.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
                || settings.location.as_deref().unwrap_or("global") != "global"
            {
                return Err("请配置自己的 Vertex 项目 ID 与 global 区域".into());
            }
            let link = dir.map(|d| d.join("vertex-adc")).filter(|p| p.is_symlink());
            let explicit = lookup("GOOGLE_APPLICATION_CREDENTIALS").map(PathBuf::from);
            if let Some(path) = explicit.or(link) {
                if !path.is_absolute()
                    || !fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 128 * 1024)
                {
                    return Err("本机 ADC 无效或引用已失效".into());
                }
                let identity: Value =
                    serde_json::from_slice(&fs::read(&path).map_err(|_| "无法读取本机 ADC")?)
                        .map_err(|_| "本机 ADC 格式错误")?;
                if identity["type"] != "authorized_user"
                    && (identity["type"] != "service_account"
                        || identity["project_id"] != settings.project)
                {
                    return Err("认证身份与试用项目不匹配".into());
                }
                settings.local_adc = Some(path);
            }
            if settings
                .image_model
                .as_deref()
                .is_some_and(|s| s != "gemini-nano-banana-3")
            {
                return Err("试用版仅允许 Nano Banana 3 作为 Vertex 图像模型".into());
            }
        }
        Ok(settings)
    }

    pub(crate) fn print_python(app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app.path().app_data_dir().ok();
        let settings = Self::resolve(dir.as_deref(), |k| {
            if k == "BANJIANG_STUDIO_ENGINE" {
                Some("gemini".into())
            } else {
                env::var_os(k)
            }
        })?;
        settings
            .python_path
            .filter(|p| p.is_absolute() && p.is_file())
            .ok_or_else(|| "本地印前模块需要配置 Python 解释器路径".into())
    }

    fn resolve(
        data_dir: Option<&Path>,
        lookup: impl Fn(&str) -> Option<std::ffi::OsString>,
    ) -> Result<Self, String> {
        let get = |key: &str| {
            lookup(key)
                .map(|value| value.into_string().map_err(|_| format!("{key} 编码无效")))
                .transpose()
        };
        let explicit = match get("BANJIANG_STUDIO_ENGINE")?.as_deref() {
            // A broken or unreadable file must never prevent forced rollback.
            Some("codex") => return Ok(Self::default()),
            Some("gemini") => Some(Engine::Gemini),
            None => None,
            _ => return Err("BANJIANG_STUDIO_ENGINE 必须是 codex 或 gemini".into()),
        };
        let mut settings = match data_dir.map(|dir| fs::read(dir.join("studio-engine.json"))) {
            None => Self::default(),
            Some(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => Self::default(),
            Some(Err(_)) => return Err("无法读取 studio-engine.json，请检查权限".into()),
            Some(Ok(bytes)) => serde_json::from_slice::<Self>(&bytes)
                .map_err(|_| "studio-engine.json 格式或字段无效，只允许非敏感配置")?,
        };
        if let Some(engine) = explicit {
            settings.engine = engine;
        }
        if settings.engine == Engine::Gemini {
            settings.project = get("GOOGLE_CLOUD_PROJECT")?.unwrap_or(settings.project);
            settings.location = get("GOOGLE_CLOUD_LOCATION")?.or(settings.location);
            settings.python_path = lookup("BANJIANG_GEMINI_PYTHON")
                .map(PathBuf::from)
                .or(settings.python_path);
            settings.planning_model =
                get("BANJIANG_GEMINI_PLAN_MODEL")?.or(settings.planning_model);
            settings.image_model = get("BANJIANG_GEMINI_IMAGE_MODEL")?.or(settings.image_model);
        }
        Ok(settings)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EngineStatus {
    engine: Engine,
    configured: bool,
    detail: String,
    planning_model: Option<String>,
    image_model: Option<String>,
}

pub(crate) fn status(settings: Settings) -> Result<EngineStatus, String> {
    let engine = settings.engine;
    let mut result = EngineStatus {
        engine,
        configured: false,
        detail: String::new(),
        planning_model: None,
        image_model: None,
    };
    match engine {
        Engine::Codex => {
            result.configured = codex_binary().as_deref().is_some_and(codex_login_status);
            result.detail = if result.configured {
                "Codex 已登录"
            } else {
                "请安装并登录 Codex"
            }
            .into();
        }
        Engine::Gemini => match Config::from_settings(settings) {
            Ok(config) => {
                result.configured = config.check_runtime();
                result.detail = if result.configured {
                    "Vertex 配置与本地 SDK 可用，ADC 和模型权限由实际任务核验"
                } else {
                    "Gemini Python 环境不可用，请检查解释器路径、Google Gen AI SDK 和 Pillow"
                }
                .into();
                result.planning_model = Some(config.planning_model);
                result.image_model = Some(config.image_model);
            }
            Err(error) => result.detail = error,
        },
    }
    Ok(result)
}

pub(crate) struct Config {
    project: String,
    location: String,
    python: PathBuf,
    local_adc: Option<PathBuf>,
    planning_model: String,
    image_model: String,
}

impl Config {
    pub(crate) fn from_settings(settings: Settings) -> Result<Self, String> {
        let project = settings.project;
        let location = settings.location.unwrap_or_else(|| "global".into());
        let planning_model = settings
            .planning_model
            .unwrap_or_else(|| "gemini-4-neon".into());
        let image_model = settings
            .image_model
            .unwrap_or_else(|| "gemini-nano-banana-3".into());
        for (name, value) in [
            ("GOOGLE_CLOUD_PROJECT", &project),
            ("GOOGLE_CLOUD_LOCATION", &location),
            ("BANJIANG_GEMINI_PLAN_MODEL", &planning_model),
            ("BANJIANG_GEMINI_IMAGE_MODEL", &image_model),
        ] {
            if value.is_empty()
                || value.len() > 128
                || !value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            {
                return Err(format!("请配置有效的 {name}"));
            }
        }
        let python = match settings.python_path {
            Some(path) => {
                if !path.is_absolute() || !path.is_file() {
                    return Err(
                        "BANJIANG_GEMINI_PYTHON 或 pythonPath 必须指向 Python 解释器的绝对路径"
                            .into(),
                    );
                }
                path
            }
            None => PathBuf::from("python3"),
        };
        Ok(Self {
            project,
            location,
            python,
            local_adc: settings.local_adc,
            planning_model,
            image_model,
        })
    }

    fn python_command(&self) -> Command {
        let mut command = Command::new(&self.python);
        if let Some(link) = &self.local_adc {
            if env::var_os("GOOGLE_APPLICATION_CREDENTIALS").is_none() {
                command.env("GOOGLE_APPLICATION_CREDENTIALS", link);
            }
        }
        command
            .args(["-E", "-P", "-B"])
            .env_remove("GEMINI_API_KEY")
            .env_remove("GOOGLE_API_KEY")
            .env_remove("GOOGLE_VERTEX_BASE_URL");
        command
    }

    fn wait_worker(
        worker: &mut Child,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let started = Instant::now();
        loop {
            match worker.try_wait() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => {
                    return Err("Gemini worker 提前退出，请检查 Python SDK 和 Pillow 安装".into())
                }
                Ok(None) if !cancelled() && started.elapsed() < timeout => {
                    thread::sleep(Duration::from_millis(100));
                }
                _ => {
                    let _ = worker.kill();
                    let _ = worker.wait();
                    check_cancel(cancelled)?;
                    return Err("Gemini worker 超时或状态无法读取，服务端任务状态未知".into());
                }
            }
        }
        check_cancel(cancelled)?;
        Ok(())
    }

    fn probe_runtime(&self) -> Result<bool, String> {
        let mut worker = self
            .python_command()
            .args(["-c", WORKER, "--check"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| "无法启动 Gemini 环境检测")?;
        Self::wait_worker(&mut worker, Duration::from_secs(8), &|| false)?;
        let mut output = String::new();
        worker
            .stdout
            .take()
            .ok_or("无法读取环境检测结果")?
            .take(128)
            .read_to_string(&mut output)
            .map_err(|_| "环境检测结果异常")?;
        Ok(output.trim() == "gemini-worker-ready")
    }

    fn check_runtime(&self) -> bool {
        // The SDK import is the expensive part. Coalesce simultaneous probes only,
        // never cache ADC, engine selection, project or model permissions.
        let mut cache = RUNTIME_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(check) = cache.as_ref() {
            if check.python == self.python && check.checked_at.elapsed() < RUNTIME_TTL {
                return check.ready;
            }
        }
        let ready = self.probe_runtime().unwrap_or(false);
        *cache = Some(RuntimeCheck {
            python: self.python.clone(),
            checked_at: Instant::now(),
            ready,
        });
        ready
    }

    fn request<T: DeserializeOwned>(
        &self,
        dir: &Path,
        request: Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<T, String> {
        check_cancel(cancelled)?;
        let timeout = if request["outputs"]
            .as_array()
            .is_some_and(|roles| roles.len() >= 4)
        {
            LARGE_JOINT_TIMEOUT
        } else {
            WORKER_TIMEOUT
        };
        fs::create_dir(dir).map_err(|_| "无法创建 Gemini 子任务目录")?;
        fs::write(dir.join("worker.py"), WORKER).map_err(|_| "无法写入 Gemini worker")?;
        atomic_write_json(
            &dir.join("request.json"),
            &json!({
                "config": { "project": self.project, "location": self.location },
                "request": request,
            }),
        )?;

        let _permit = RequestPermit::acquire(cancelled)?;
        check_cancel(cancelled)?;
        let mut worker = self
            .python_command()
            .arg("worker.py")
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动 Gemini Python，请检查 BANJIANG_GEMINI_PYTHON")?;
        Self::wait_worker(&mut worker, timeout, cancelled)?;
        let response =
            fs::read(dir.join("response.json")).map_err(|_| "Gemini worker 没有写入结果")?;
        let value: Value =
            serde_json::from_slice(&response).map_err(|_| "Gemini worker 的结果无法解析")?;
        if let Some(error) = value["error"].as_str() {
            return Err(error.into());
        }
        serde_json::from_value(value)
            .map_err(|_| "Gemini worker 的结果不符合接口")
            .map_err(str::to_string)
    }

    pub(crate) fn ask(
        &self,
        dir: &Path,
        prompt: &str,
        reference: Option<&Path>,
        as_json: bool,
    ) -> Result<String, String> {
        validate_prompt(prompt, 1)?;
        let job = Stage::new(dir, "gemini-plan", false)?;
        let response: TextResponse = self.request(
            &job.path.join("text"),
            json!({
                "kind": "text", "model": self.planning_model, "prompt": prompt,
                "reference": reference, "json": as_json,
            }),
            &|| false,
        )?;
        if as_json
            && !serde_json::from_str::<Value>(&response.text).is_ok_and(|value| value.is_object())
        {
            return Err("Gemini 规划结果必须是有效的 JSON 对象".into());
        }
        Ok(response.text)
    }

    fn render(
        &self,
        dir: &Path,
        request: &ImageCall<'_>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ImageResponse, String> {
        self.request(
            dir,
            json!({
                "kind": "image", "model": self.image_model, "prompt": request.prompt,
                "reference": request.reference, "size": request.size,
                "aspectRatio": request.aspect_ratio, "outputs": request.roles,
            }),
            cancelled,
        )
    }

    pub(crate) fn image(&self, dir: &Path, request: &ImageCall<'_>) -> Result<PathBuf, String> {
        validate_prompt(request.prompt, 4)?;
        validate_aspect(request.aspect_ratio, request.reference.is_some())?;
        let cancelled = || dir.join("cancel").exists();
        check_cancel(&cancelled)?;
        let job = Stage::new(dir, "gemini-image", true)?;
        let call = job.path.join("image");
        let response = self.render(&call, request, &cancelled)?;
        if response.images.len() != 1 {
            return Err("生图结果必须恰好一张".into());
        }
        let output = job.path.join("publish");
        fs::create_dir(&output).map_err(|_| "无法创建 Gemini 发布目录")?;
        move_png(&call.join("0.png"), &output.join("result.png"))?;
        atomic_write_json(
            &output.join("receipt.json"),
            &json!({
                "schemaVersion": 1, "engine": "gemini", "model": self.image_model,
                "image": response.images[0],
            }),
        )?;
        Ok(job.publish(output)?.join("result.png"))
    }

    pub(crate) fn split(
        &self,
        dir: &Path,
        reference: &Path,
        mode: SplitMode,
        size: ImageSize,
        layers: &[LayerSpec],
    ) -> Result<SplitResult, String> {
        validate_layers(layers)?;
        let cancelled = || dir.join("cancel").exists();
        check_cancel(&cancelled)?;
        let started = Instant::now();
        let job = Stage::new(dir, "gemini-layers", true)?;
        let roles: Vec<Role> = layers.iter().map(|layer| layer.role).collect();
        let mut files = Vec::with_capacity(layers.len());
        let mut metadata = Vec::with_capacity(layers.len());
        let reference_size;
        match mode {
            SplitMode::Joint => {
                let rpc = job.path.join("joint");
                let numbered_layers = layers
                    .iter()
                    .enumerate()
                    .map(|(i, layer)| format!("Image {}: {}", i + 1, layer.description()))
                    .collect::<Vec<_>>()
                    .join("\n");
                let prompt = format!(
                    "Decompose the provided approved packaging artwork into exactly {} separate PNG images, in the order listed. Preserve the full canvas, aspect ratio, original position, scale and visible edges. No cropping, repositioning, lettering, simulated checkerboards or newly invented hidden artwork. Output each layer as a separate image.\n{}",
                    layers.len(), numbered_layers,
                );
                let result = self.render(
                    &rpc,
                    &ImageCall {
                        prompt: &prompt,
                        reference: Some(reference),
                        size,
                        aspect_ratio: None,
                        roles: &roles,
                    },
                    &cancelled,
                )?;
                reference_size = result.reference_size;
                files.extend((0..result.images.len()).map(|i| rpc.join(format!("{i}.png"))));
                metadata.extend(result.images);
            }
            SplitMode::Parallel => {
                // Preserve the original diagnostic even if the sibling is joined first.
                let failure = OnceLock::<String>::new();
                let cancelled = || cancelled() || failure.get().is_some();
                let measured_reference = thread::scope(|scope| -> Result<_, String> {
                    let mut measured_reference = None;
                    for (chunk, pair) in layers.chunks(2).enumerate() {
                        let workers = pair.iter().enumerate().map(|(offset, layer)| {
                            let rpc = job.path.join(format!("layer-{}", chunk * 2 + offset));
                            let cancelled = &cancelled;
                            let first_error = &failure;
                            scope.spawn(move || {
                                let prompt = format!(
                                    "Return exactly one full-canvas PNG from the approved artwork. Preserve the aspect ratio, original absolute position, scale and edges. No cropping, repositioning, lettering, simulated checkerboards or newly invented hidden artwork. {}",
                                    layer.description(),
                                );
                                let result = self.render(&rpc, &ImageCall {
                                    prompt: &prompt, reference: Some(reference), size,
                                    aspect_ratio: None, roles: &[layer.role],
                                }, cancelled).and_then(|response| {
                                    validate_canvas(&response.images, response.reference_size, 1)?;
                                    let file = rpc.join("0.png");
                                    if !file.is_file() {
                                        return Err("Gemini 并行拆层缺少 PNG".into());
                                    }
                                    Ok((file, response))
                                });
                                if let Err(error) = &result {
                                    let _ = first_error.set(error.clone());
                                }
                                result
                            })
                        }).collect::<Vec<_>>();
                        // Join all active workers even if one of this pair fails.
                        let results = workers
                            .into_iter()
                            .map(|worker| {
                                worker
                                    .join()
                                    .map_err(|_| "Gemini 拆层线程异常".to_string())?
                            })
                            .collect::<Vec<_>>();
                        if let Some(error) = failure.get() {
                            return Err(error.clone());
                        }
                        for result in results {
                            let (file, response) = result?;
                            if measured_reference
                                .is_some_and(|size| Some(size) != response.reference_size)
                            {
                                return Err("Gemini 并行拆层结果不一致".into());
                            }
                            measured_reference = response.reference_size;
                            files.push(file);
                            metadata.extend(response.images);
                        }
                        validate_canvas(&metadata, measured_reference, files.len())?;
                    }
                    Ok(measured_reference)
                })?;
                reference_size = measured_reference;
            }
        }
        let (width, height, aspect_diff_pct) =
            validate_canvas(&metadata, reference_size, layers.len())?;
        let output = job.path.join("publish");
        fs::create_dir(&output).map_err(|_| "无法创建 Gemini 发布目录")?;
        let results = layers
            .iter()
            .zip(files)
            .zip(metadata)
            .map(|((layer, file), image)| {
                let name = format!("{}.png", layer.id);
                move_png(&file, &output.join(&name))?;
                Ok(LayerResult {
                    id: layer.id.clone(),
                    role: layer.role,
                    image_path: job.final_path.join(name),
                    image,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let result = SplitResult {
            mode,
            requested_image_size: size,
            width,
            height,
            aspect_diff_pct,
            job_dir: dir.to_owned(),
            layers: results,
            elapsed_seconds: started.elapsed().as_secs(),
        };
        atomic_write_json(
            &output.join("receipt.json"),
            &json!({
                "schemaVersion": 1, "engine": "gemini", "model": self.image_model,
                "result": &result,
            }),
        )?;
        job.publish(output)?;
        Ok(result)
    }
}

pub(crate) fn validate_prompt(prompt: &str, min_chars: usize) -> Result<(), String> {
    if prompt.trim().chars().count() < min_chars || prompt.len() > 16_000 {
        return Err("描述太短或太长".into());
    }
    Ok(())
}

pub(crate) fn job_segment(value: &str) -> Result<String, String> {
    let safe = safe_segment(value)?;
    if safe != value {
        return Err("Gemini 任务编号只能含 ASCII 字母、数字、连字符和下划线，最多 96 字符".into());
    }
    Ok(safe)
}

fn validate_aspect(ratio: Option<&str>, has_reference: bool) -> Result<(), String> {
    if !has_reference && ratio.is_some_and(|value| !RATIOS.contains(&value)) {
        return Err("Nano Banana 不支持此显式画幅比例，请省略 aspectRatio 或提供参考图".into());
    }
    Ok(())
}

fn validate_canvas(
    images: &[ImageInfo],
    reference: Option<[u32; 2]>,
    count: usize,
) -> Result<(u32, u32, f64), String> {
    let [rw, rh] = reference.ok_or("Gemini 拆层结果缺少参考画幅")?;
    let (width, height) = images
        .first()
        .map(|image| (image.width, image.height))
        .ok_or("Gemini 未返回图层")?;
    if images.len() != count
        || width == 0
        || height == 0
        || rw == 0
        || rh == 0
        || images
            .iter()
            .any(|image| (image.width, image.height) != (width, height))
    {
        return Err("Gemini 图层数量或画布尺寸不一致".into());
    }
    // Exact integer boundary: e.g. 103 / 100 - 1 rounds above 0.03.
    let actual = u128::from(width) * u128::from(rh);
    let expected = u128::from(height) * u128::from(rw);
    let delta = actual.abs_diff(expected) * 100;
    let flipped = width != height && rw != rh && (width > height) != (rw > rh);
    if flipped || delta > ASPECT_TOLERANCE_PCT * expected {
        return Err("Gemini 拆层图与参考图横竖相反或画幅相差超过 3%".into());
    }
    Ok((width, height, delta as f64 / expected as f64))
}

fn validate_layers(layers: &[LayerSpec]) -> Result<(), String> {
    if !(2..=MAX_LAYERS).contains(&layers.len())
        || layers[0].role != Role::Background
        || layers[1..]
            .iter()
            .any(|layer| layer.role != Role::Foreground)
    {
        return Err("拆层需要 2–8 层，按从底到顶的顺序提供一层底图及后续前景层".into());
    }
    let mut ids = HashSet::new();
    for layer in layers {
        if job_segment(&layer.id).as_deref() != Ok(layer.id.as_str())
            || !ids.insert(layer.id.to_ascii_lowercase())
        {
            return Err("拆层编号无效或重复".into());
        }
        if layer.description.trim().is_empty() || layer.description.len() > 1600 {
            return Err("拆层描述为空或过长".into());
        }
    }
    Ok(())
}

fn move_png(source: &Path, dest: &Path) -> Result<(), String> {
    fs::rename(source, dest).map_err(|_| "无法保存已核验的 Gemini PNG".into())
}

fn check_cancel(cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    if cancelled() {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

struct Stage {
    path: PathBuf,
    final_path: PathBuf,
    key: PathBuf,
}

impl Stage {
    fn new(dir: &Path, name: &str, publish: bool) -> Result<Self, String> {
        let final_path = dir.join(name);
        let key = dir
            .canonicalize()
            .map_err(|_| "无法定位 Gemini 任务目录")?
            .join(name);
        let mut active = ACTIVE_JOBS.lock().map_err(|_| "Gemini 任务锁不可用")?;
        if active.contains(&key) || (publish && final_path.exists()) {
            return Err("同编号的 Gemini 任务正在执行或已完成，请使用新编号".into());
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "无法取得系统时间")?
            .as_nanos();
        let path = dir.join(format!(".{name}-{}-{stamp}", std::process::id()));
        fs::create_dir(&path).map_err(|_| "无法创建 Gemini 暂存目录")?;
        active.push(key.clone());
        Ok(Self {
            path,
            final_path,
            key,
        })
    }

    fn publish(&self, output: PathBuf) -> Result<PathBuf, String> {
        // The same lock is held by cancellation when creating its mark, so publish has
        // a single ordering relative to cancellation, even if the model already returned.
        let _active = ACTIVE_JOBS.lock().map_err(|_| "Gemini 任务锁不可用")?;
        check_cancel(&|| self.final_path.with_file_name("cancel").exists())?;
        if self.final_path.exists() {
            return Err("同编号的 Gemini 任务已完成，请使用新编号".into());
        }
        fs::rename(output, &self.final_path).map_err(|_| "无法发布 Gemini 结果")?;
        Ok(self.final_path.clone())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
        if let Ok(mut active) = ACTIVE_JOBS.lock() {
            active.retain(|key| *key != self.key);
        }
    }
}

pub(crate) fn with_cancel_lock<T>(cancel: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _active = ACTIVE_JOBS.lock().map_err(|_| "Gemini 任务锁不可用")?;
    cancel()
}

struct RequestPermit;

impl RequestPermit {
    fn acquire(cancelled: &dyn Fn() -> bool) -> Result<Self, String> {
        loop {
            check_cancel(cancelled)?;
            {
                let mut active = ACTIVE_REQUESTS.lock().map_err(|_| "Gemini 并发锁不可用")?;
                if *active < 2 {
                    *active += 1;
                    return Ok(Self);
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for RequestPermit {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE_REQUESTS.lock() {
            *active -= 1;
        }
    }
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub(crate) enum ImageSize {
    #[default]
    #[serde(rename = "1K")]
    OneK,
    #[serde(rename = "2K")]
    TwoK,
    #[serde(rename = "4K")]
    FourK,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Role {
    Any,
    Background,
    Foreground,
}

pub(crate) struct ImageCall<'a> {
    pub(crate) prompt: &'a str,
    pub(crate) reference: Option<&'a Path>,
    pub(crate) size: ImageSize,
    pub(crate) aspect_ratio: Option<&'a str>,
    pub(crate) roles: &'a [Role],
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SplitMode {
    Joint,
    Parallel,
}

#[derive(Deserialize)]
pub(crate) struct LayerSpec {
    id: String,
    role: Role,
    description: String,
}

impl LayerSpec {
    fn description(&self) -> String {
        let requirement = match self.role {
            Role::Background => "Return the fully opaque clean background. Remove lettering and the foreground objects, restoring the background details.",
            _ => "Return only the specified visible foreground section with true PNG alpha elsewhere. Respect the original occlusion.",
        };
        format!("{requirement} Layer brief: {}", self.description.trim())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageInfo {
    width: u32,
    height: u32,
    clear_pixels: u32,
    semi_transparent_pixels: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageResponse {
    images: Vec<ImageInfo>,
    reference_size: Option<[u32; 2]>,
}

#[derive(Deserialize)]
struct TextResponse {
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SplitResult {
    mode: SplitMode,
    requested_image_size: ImageSize,
    width: u32,
    height: u32,
    aspect_diff_pct: f64,
    job_dir: PathBuf,
    layers: Vec<LayerResult>,
    elapsed_seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LayerResult {
    id: String,
    role: Role,
    image_path: PathBuf,
    #[serde(flatten)]
    image: ImageInfo,
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    static PROBE_TEST: Mutex<()> = Mutex::new(());
    // The cancellation fixtures need both global request slots available on a deadline.
    // Isolate them from the multi-size batch without serializing workers within a job.
    static BATCH_TEST: Mutex<()> = Mutex::new(());
    struct Fixture(PathBuf);

    impl Fixture {
        fn new(name: &str) -> Self {
            let path =
                env::temp_dir().join(format!("banjiang-gemini-{name}-{}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn config(&self, script: &str) -> Config {
            let python = self.0.join("fake-worker");
            fs::write(&python, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
            fs::set_permissions(&python, fs::Permissions::from_mode(0o700)).unwrap();
            Config {
                project: "fixture".into(),
                location: "global".into(),
                python,
                local_adc: None,
                planning_model: "test-planner".into(),
                image_model: "test-painter".into(),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn test_layers() -> Vec<LayerSpec> {
        serde_json::from_value(json!([
            {"id":"paper","role":"background","description":"背景"},
            {"id":"hare","role":"foreground","description":"白兔"},
        ]))
        .unwrap()
    }

    #[test]
    fn pilot_never_sends_planning_to_vertex_or_overrides_rollback() {
        let dir = Fixture::new("pilot");
        let file = dir.0.join("studio-engine.json");
        fs::write(
            &file,
            r#"{"engine":"codex","project":"example-project","planningModel":"gemini-4-neon"}"#,
        )
        .unwrap();
        let load = |engine, forced: bool| {
            Settings::pilot_settings(Some(&dir.0), engine, |key| {
                (forced && key == "BANJIANG_STUDIO_ENGINE").then(|| "codex".into())
            })
        };
        assert_eq!(load(None, false).unwrap().engine, Engine::Codex);
        let cfg = Config::from_settings(load(Some(Engine::Gemini), false).unwrap()).unwrap();
        assert_eq!(cfg.project, "example-project");
        assert_eq!(cfg.planning_model, "codex");
        assert_eq!(cfg.image_model, "gemini-nano-banana-3");
        assert!(load(Some(Engine::Gemini), true).is_err());
        fs::write(&file, r#"{"project":"second-project-123"}"#).unwrap();
        assert_eq!(load(Some(Engine::Gemini), false).unwrap().project, "second-project-123");
        fs::write(&file, r#"{"project":"invalid/id"}"#).unwrap();
        assert!(load(Some(Engine::Gemini), false).is_err());
        fs::write(&file, r#"{"project":""}"#).unwrap();
        assert!(load(Some(Engine::Gemini), false).is_err());
        fs::write(
            &file,
            r#"{"project":"example-project","imageModel":"gemini-4-neon"}"#,
        )
        .unwrap();
        assert!(load(Some(Engine::Gemini), false).is_err());
        fs::write(&file, "{").unwrap();
        assert_eq!(
            load(Some(Engine::Codex), false).unwrap().engine,
            Engine::Codex
        );
    }

    #[test]
    fn pilot_adc_link_fails_closed() {
        let dir = Fixture::new("link");
        fs::write(
            dir.0.join("studio-engine.json"),
            r#"{"project":"example-project"}"#,
        )
        .unwrap();
        let target = dir.0.join("identity");
        std::os::unix::fs::symlink(&target, dir.0.join("vertex-adc")).unwrap();
        let load = || Settings::pilot_settings(Some(&dir.0), Some(Engine::Gemini), |_| None);
        assert!(load().is_err());
        fs::write(
            &target,
            r#"{"type":"service_account","project_id":"wrong"}"#,
        )
        .unwrap();
        assert!(load().is_err());
        fs::write(
            &target,
            r#"{"type":"service_account","project_id":"example-project"}"#,
        )
        .unwrap();
        assert!(load().is_ok());
    }
    #[test]
    fn finder_settings_are_read_only_and_env_overrides_each_key() {
        let dir = Fixture::new("finder");
        let file = dir.0.join("studio-engine.json");
        let load = |vars: &[(&str, &str)]| {
            Settings::resolve(Some(&dir.0), |key| {
                vars.iter().find(|(k, _)| *k == key).map(|(_, v)| v.into())
            })
        };
        assert_eq!(load(&[]).unwrap().engine, Engine::Codex);
        assert!(!file.exists());
        let body = json!({"engine":"gemini","project":"fixture","location":"global",
            "pythonPath":"/bin/sh","planningModel":"planner","imageModel":"painter"})
        .to_string();
        fs::write(&file, &body).unwrap();
        let settings = load(&[]).unwrap();
        assert_eq!(settings.engine, Engine::Gemini);
        let config = Config::from_settings(settings).unwrap();
        assert_eq!(config.python, Path::new("/bin/sh"));
        assert_eq!(config.project, "fixture");
        assert_eq!(config.image_model, "painter");
        let config = Config::from_settings(
            load(&[
                ("GOOGLE_CLOUD_PROJECT", "override"),
                ("GOOGLE_CLOUD_LOCATION", "us-east1"),
                ("BANJIANG_GEMINI_IMAGE_MODEL", "image2"),
                ("BANJIANG_GEMINI_PYTHON", "/bin/echo"),
            ])
            .unwrap(),
        )
        .unwrap();
        assert_eq!(config.project, "override");
        assert_eq!(config.location, "us-east1");
        assert_eq!(config.python, Path::new("/bin/echo"));
        assert_eq!(config.planning_model, "planner");
        assert_eq!(config.image_model, "image2");
        assert_eq!(fs::read_to_string(&file).unwrap(), body);
        assert!(
            Config::from_settings(load(&[("BANJIANG_GEMINI_PYTHON", "relative")]).unwrap())
                .is_err()
        );
        assert_eq!(
            load(&[("BANJIANG_STUDIO_ENGINE", "codex")]).unwrap().engine,
            Engine::Codex
        );
        fs::write(&file, r#"{"engine":"codex","project":"fixture"}"#).unwrap();
        let settings = load(&[("BANJIANG_STUDIO_ENGINE", "gemini")]).unwrap();
        assert_eq!(settings.engine, Engine::Gemini);
        let config = Config::from_settings(settings).unwrap();
        assert_eq!(config.location, "global");
        assert_eq!(config.planning_model, "gemini-4-neon");
        assert_eq!(config.image_model, "gemini-nano-banana-3");
    }

    #[test]
    fn config_rejects_secrets_without_echo_and_codex_always_overrides() {
        let dir = Fixture::new("rollback");
        for body in [
            r#"{"apiKey":"do-not-print"}"#,
            r#"{"private_key":"do-not-print"}"#,
            "{",
        ] {
            fs::write(dir.0.join("studio-engine.json"), body).unwrap();
            let error = Settings::resolve(Some(&dir.0), |_| None).err().unwrap();
            assert!(error.contains("studio-engine.json") && !error.contains("do-not-print"));
            let forced = Settings::resolve(Some(&dir.0), |key| {
                assert_eq!(key, "BANJIANG_STUDIO_ENGINE");
                Some("codex".into())
            })
            .unwrap();
            assert_eq!(forced.engine, Engine::Codex);
        }
        assert!(Settings::resolve(None, |_| Some("other".into())).is_err());
    }

    #[test]
    fn status_reports_configuration_and_cached_python_check() {
        let _guard = PROBE_TEST.lock().unwrap();
        let settings = || Settings {
            engine: Engine::Gemini,
            project: "offline".into(),
            python_path: env::var_os("BANJIANG_GEMINI_PYTHON").map(PathBuf::from),
            ..Settings::default()
        };
        let missing = status(Settings {
            project: String::new(),
            ..settings()
        })
        .unwrap();
        assert!(!missing.configured && missing.detail.contains("GOOGLE_CLOUD_PROJECT"));
        if settings().python_path.is_some() {
            let start = Instant::now();
            let first = status(settings()).unwrap();
            assert!(first.configured, "{}", first.detail);
            let cold = start.elapsed();
            let start = Instant::now();
            let cached = status(settings()).unwrap();
            eprintln!("Gemini status: cold {cold:?}, repeat {:?}", start.elapsed());
            assert_eq!(
                serde_json::to_value(first).unwrap(),
                serde_json::to_value(cached).unwrap()
            );
        }
    }

    #[test]
    fn runtime_probes_are_coalesced_and_interpreter_changes_invalidate() {
        let _guard = PROBE_TEST.lock().unwrap();
        let dir = Fixture::new("runtime");
        let config = dir.config(r#"echo check >> "$0.calls"; echo gemini-worker-ready"#);
        thread::scope(|scope| {
            let one = scope.spawn(|| config.check_runtime());
            let two = scope.spawn(|| config.check_runtime());
            assert!(one.join().unwrap() && two.join().unwrap());
        });
        assert_eq!(
            fs::read_to_string(dir.0.join("fake-worker.calls")).unwrap(),
            "check\n"
        );
        let other = Fixture::new("runtime-broken");
        assert!(!other.config("exit 0").check_runtime());
    }

    #[test]
    fn parallel_failure_or_cancel_reaps_both_workers_and_discards_stage() {
        let _guard = BATCH_TEST.lock().unwrap_or_else(|err| err.into_inner());
        for scenario in ["layer-0", "layer-1", "cancel"] {
            let dir = Fixture::new(&format!("pair-{scenario}"));
            let config = dir.config(r#"
                name=${PWD##*/}
                echo $$ > "../../$name.pid"
                touch 0.png
                if [ "$name" = FAILING ]; then
                    while [ ! -s ../../layer-0.pid ] || [ ! -s ../../layer-1.pid ]; do sleep 0.02; done
                    printf '%s' '{"error":"首个拆层错误"}' > response.json
                else
                    exec sleep 12
                fi
            "#.replace("FAILING", scenario).as_str());
            let mut layers = test_layers();
            layers.push(LayerSpec {
                id: "later".into(),
                role: Role::Foreground,
                description: "不应执行".into(),
            });
            let start = Instant::now();
            let error = thread::scope(|scope| {
                let running = scope.spawn(|| {
                    config.split(
                        &dir.0,
                        &dir.0.join("proof.png"),
                        SplitMode::Parallel,
                        ImageSize::OneK,
                        &layers,
                    )
                });
                if scenario == "cancel" {
                    while !(dir.0.join("layer-0.pid").exists()
                        && dir.0.join("layer-1.pid").exists())
                        && start.elapsed() < Duration::from_secs(6)
                    {
                        thread::sleep(Duration::from_millis(20));
                    }
                    with_cancel_lock(|| {
                        fs::write(dir.0.join("cancel"), b"cancel").map_err(|e| e.to_string())
                    })
                    .unwrap();
                }
                running.join().unwrap().err().unwrap()
            });
            assert_eq!(
                error,
                if scenario == "cancel" {
                    CANCELLED
                } else {
                    "首个拆层错误"
                }
            );
            assert!(start.elapsed() < Duration::from_secs(8));
            for index in 0..2 {
                let pid = fs::read_to_string(dir.0.join(format!("layer-{index}.pid"))).unwrap();
                assert!(!Command::new("/bin/kill")
                    .args(["-0", pid.trim()])
                    .output()
                    .unwrap()
                    .status
                    .success());
            }
            // Only our harness, the two pid markers and (on explicit cancel) cancel survive.
            assert_eq!(
                fs::read_dir(&dir.0).unwrap().count(),
                3 + usize::from(scenario == "cancel")
            );
            assert!(!dir.0.join("gemini-layers").exists());
        }
    }

    #[test]
    fn gemini_batch_publish_is_ordered_and_complete_in_both_modes() {
        let _guard = BATCH_TEST.lock().unwrap_or_else(|err| err.into_inner());
        for (name, mode) in [
            ("joint", SplitMode::Joint),
            ("parallel", SplitMode::Parallel),
        ] {
            for requested in ["1K", "2K", "4K"] {
                check_batch(name, mode, requested);
            }
        }
    }

    fn check_batch(name: &str, mode: SplitMode, requested: &str) {
        let dir = Fixture::new(name);
        let size = serde_json::from_value::<ImageSize>(json!(requested)).unwrap();
        // Check every worker request, then simulate a service returning a smaller canvas.
        let config = dir.config(r#"
            grep -Eq '"size"[[:space:]]*:[[:space:]]*"REQUESTED"' request.json
            if [ "${PWD##*/}" = joint ]; then
                touch 0.png 1.png
                printf '%s' '{"referenceSize":[1774,887],"images":[{"width":1408,"height":704,"clearPixels":0,"semiTransparentPixels":0},{"width":1408,"height":704,"clearPixels":50,"semiTransparentPixels":5}]}' > response.json
            else
                touch 0.png
                printf '%s' '{"referenceSize":[1774,887],"images":[{"width":1408,"height":704,"clearPixels":50,"semiTransparentPixels":5}]}' > response.json
            fi
        "#.replace("REQUESTED", requested).as_str());
        let layers = serde_json::from_value::<Vec<LayerSpec>>(json!([
            {"id":"paper","role":"background","description":"紫色背景"},
            {"id":"cat","role":"foreground","description":"活泼的小猫"},
        ]))
        .unwrap();
        let result = config
            .split(&dir.0, &dir.0.join("proof.png"), mode, size, &layers)
            .unwrap();
        assert_eq!((result.width, result.height), (1408, 704));
        assert_eq!(result.layers[0].id, "paper");
        assert_eq!(result.layers[1].id, "cat");
        assert!(result.layers.iter().all(|layer| layer.image_path.is_file()));
        let receipt = read_json_value(&dir.0.join("gemini-layers/receipt.json"), "拆层").unwrap();
        assert_eq!(receipt["result"]["requestedImageSize"], requested);
        assert_eq!(receipt["result"]["width"], 1408);
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 2);
        assert!(config
            .split(&dir.0, &dir.0.join("proof.png"), mode, size, &layers)
            .is_err());
    }

    #[test]
    fn magnolia_canvas_reports_percent_in_ipc_and_receipt() {
        let dir = Fixture::new("magnolia");
        let config = dir.config(r#"
            touch 0.png 1.png
            printf '%s' '{"referenceSize":[1800,1000],"images":[{"width":1344,"height":756,"clearPixels":0,"semiTransparentPixels":0},{"width":1344,"height":756,"clearPixels":50,"semiTransparentPixels":5}]}' > response.json
        "#);
        let layers = serde_json::from_value::<Vec<LayerSpec>>(json!([
            {"id":"paper","role":"background","description":"木刻背景"},
            {"id":"hare","role":"foreground","description":"白兔"},
        ]))
        .unwrap();
        let result = config
            .split(
                &dir.0,
                &dir.0.join("proof.png"),
                SplitMode::Joint,
                ImageSize::OneK,
                &layers,
            )
            .unwrap();
        let ipc = serde_json::to_value(result).unwrap();
        let pct = ipc["aspectDiffPct"].as_f64().unwrap();
        assert!((pct - 100.0 / 81.0).abs() < 1e-10);
        let receipt = read_json_value(&dir.0.join("gemini-layers/receipt.json"), "拆层").unwrap();
        assert_eq!(receipt["result"]["aspectDiffPct"], ipc["aspectDiffPct"]);
    }

    #[test]
    fn g3_measured_canvases_pass_with_reported_percentages() {
        for (width, height, reference, count, percent) in [
            (1408, 704, [1774, 887], 3, 0.0),
            (1324, 736, [1800, 1000], 4, 0.06038647342995169),
        ] {
            let images = (0..count)
                .map(|_| ImageInfo {
                    width,
                    height,
                    clear_pixels: 0,
                    semi_transparent_pixels: 0,
                })
                .collect::<Vec<_>>();
            let (_, _, diff) = validate_canvas(&images, Some(reference), count).unwrap();
            assert!((diff - percent).abs() < 1e-12);
        }
    }

    #[test]
    fn canvas_accepts_exact_boundary_and_rejects_even_near_square_flips() {
        let check = |width, height, reference| {
            let info = ImageInfo {
                width,
                height,
                clear_pixels: 0,
                semi_transparent_pixels: 0,
            };
            validate_canvas(&[info], Some(reference), 1)
        };
        for width in [97, 103] {
            assert_eq!(check(width, 100, [100, 100]).unwrap().2, 3.0);
        }
        assert!(check(10301, 10000, [100, 100]).is_err());
        assert!(check(100, 101, [101, 100]).is_err());
    }

    #[test]
    fn gemini_rejects_inconsistent_canvas_without_publishing() {
        let dir = Fixture::new("bad-canvas");
        let config = dir.config(r#"
            touch 0.png 1.png
            printf '%s' '{"referenceSize":[1800,1000],"images":[{"width":1024,"height":1024,"clearPixels":0,"semiTransparentPixels":0},{"width":1024,"height":1024,"clearPixels":50000,"semiTransparentPixels":5}]}' > response.json
        "#);
        let layers = test_layers();
        let error = config
            .split(
                &dir.0,
                &dir.0.join("proof.png"),
                SplitMode::Joint,
                ImageSize::OneK,
                &layers,
            )
            .err()
            .unwrap();
        assert!(error.contains("画幅"));
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn gemini_cancels_running_worker_without_publishing() {
        let _guard = BATCH_TEST.lock().unwrap_or_else(|err| err.into_inner());
        let dir = Fixture::new("cancel");
        let config = dir.config("touch ../../started\nexec sleep 30");
        thread::scope(|scope| {
            let running = scope.spawn(|| {
                config.image(
                    &dir.0,
                    &ImageCall {
                        prompt: "测试生图任务",
                        reference: None,
                        size: ImageSize::TwoK,
                        aspect_ratio: Some("16:9"),
                        roles: &[Role::Any],
                    },
                )
            });
            let start = Instant::now();
            while !dir.0.join("started").is_file() && start.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(20));
            }
            let started = dir.0.join("started").is_file();
            with_cancel_lock(|| {
                fs::write(dir.0.join("cancel"), b"cancel").map_err(|e| e.to_string())
            })
            .unwrap();
            assert!(started);
            assert_eq!(running.join().unwrap().unwrap_err(), CANCELLED);
        });
        assert!(!dir.0.join("gemini-image").exists());
        assert!(fs::read_dir(&dir.0).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".gemini-")));
    }

    #[test]
    fn gemini_strict_json_rejects_nonfinite_tokens_and_keeps_text_compatible() {
        let dir = Fixture::new("bad-json");
        let config = dir.config(r#"printf '%s' '{"text":"{\"value\": NaN}"}' > response.json"#);
        assert!(config.ask(&dir.0, "规划", None, true).is_err());
        assert_eq!(
            config.ask(&dir.0, "识别", None, false).unwrap(),
            r#"{"value": NaN}"#
        );
        assert!(validate_aspect(Some("2:1"), false).is_err());
        assert!(validate_aspect(Some("2:1"), true).is_ok());
        assert!(job_segment("a/b").is_err());
        assert_eq!(job_segment("e-004_A").unwrap(), "e-004_A");
    }
}
