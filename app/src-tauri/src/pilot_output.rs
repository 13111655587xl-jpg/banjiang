//! Local pilot export. One bounded binary envelope, one directory rename.
//! No client paths, executable names, environment overrides or shell interpolation.
use super::*;
const WORKER: &str = include_str!("../resources/print_pilot.py");
const LIMIT: usize = 320 * 1024 * 1024;
const CORE: [&str; 4] = [
    "design.psd",
    "input.png",
    "project.banjiang.json",
    "preflight.json",
];
const OPTIONAL: [&str; 7] = [
    "request.json",
    "profile.icc",
    "white.png",
    "spot.png",
    "dieline.png",
    "geometry.svg",
    "review.json",
];

fn files(data: &[u8]) -> Result<Vec<(String, &[u8])>, String> {
    if !(5..=LIMIT).contains(&data.len()) {
        return Err("导出包为空或超过 320 MB".into());
    }
    let n = u32::from_le_bytes(data[..4].try_into().unwrap()) as usize;
    if n > 4096 || n + 4 > data.len() {
        return Err("清单长度无效".into());
    }
    let parts: Vec<(String, usize)> =
        serde_json::from_slice(&data[4..4 + n]).map_err(|_| "无法读取导出清单")?;
    let mut seen = HashSet::new();
    let mut body = &data[4 + n..];
    let mut result = Vec::new();
    for (name, len) in parts {
        if !CORE.contains(&name.as_str()) && !OPTIONAL.contains(&name.as_str())
            || !seen.insert(name.clone())
            || len == 0
            || len > body.len()
        {
            return Err("文件名、长度或数量不符合导出约定".into());
        }
        let (file, tail) = body.split_at(len);
        body = tail;
        result.push((name, file));
    }
    if !body.is_empty()
        || CORE.iter().any(|f| !seen.contains(*f))
        || seen.contains("profile.icc") != seen.contains("request.json")
        || (!seen.contains("profile.icc")
            && (seen.contains("white.png") || seen.contains("spot.png")))
    {
        return Err("缺少成套稿件或印前配置".into());
    }
    Ok(result)
}

fn proof(python: &Path, dir: &Path) -> Result<(), String> {
    let mut child = Command::new(python)
        .args(["-E", "-P", "-B", "-c", WORKER])
        .arg(dir)
        .env_clear()
        .env("LANG", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "本地印前程序启动失败")?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => {
                let mut msg = String::new();
                if let Some(err) = child.stderr.take() {
                    let _ = err.take(800).read_to_string(&mut msg);
                }
                return Err(format!("打样失败，未发布文件。{}", msg.trim()));
            }
            Ok(None) if start.elapsed().as_secs() < 120 => thread::sleep(Duration::from_millis(80)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("打样超时或进程异常".into());
            }
        }
    }
    for name in ["print-report.json", "proof-cmyk.tif"] {
        if !fs::metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() > 0) {
            return Err("印前结果不完整".into());
        }
    }
    Ok(())
}

fn publish(
    root: &Path,
    bytes: &[u8],
    python: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<String, String> {
    let items = files(bytes)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    fs::create_dir_all(root).map_err(|_| "无法创建导出目录")?;
    let tmp = root.join(format!(".pilot-{stamp}"));
    let target = root.join(format!("版匠-校样-{stamp}"));
    fs::create_dir(&tmp).map_err(|_| "无法创建独立导出目录")?;
    let run = || -> Result<String, String> {
        for (name, data) in items {
            fs::write(tmp.join(name), data).map_err(|_| "写入未完成，请检查磁盘空间")?;
        }
        if tmp.join("profile.icc").is_file() {
            proof(&python()?, &tmp)?;
        }
        if target.exists() {
            return Err("导出目录重名".into());
        }
        fs::rename(&tmp, &target).map_err(|_| "未能发布完整导出目录")?;
        Ok(target.join("design.psd").to_string_lossy().into_owned())
    };
    let result = run();
    if result.is_err() {
        let _ = fs::remove_dir_all(tmp);
    }
    result
}

#[tauri::command]
pub async fn studio_pilot_output(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    if !gemini_studio::Settings::pilot(&app) {
        return Err("请在独立试用版中使用".into());
    }
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() <= LIMIT => bytes.clone(),
        _ => return Err("请提交有效的二进制导出包，最多 320 MB".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        publish(&studio_v2::export_root(&app)?, &data, || {
            gemini_studio::Settings::print_python(&app)
        })
    })
    .await
    .map_err(|_| "导出线程异常".to_string())?
}

pub(crate) fn smoke_on(app: &AppHandle) -> bool {
    gemini_studio::Settings::pilot(app) && env::var("BANJIANG_PILOT_SMOKE").as_deref() == Ok("1")
}
#[tauri::command]
pub fn studio_pilot_smoke_done(app: AppHandle, receipt: Value) -> Result<(), String> {
    if !smoke_on(&app) {
        return Err("自测未启用".into());
    }
    println!("PILOT_RECEIPT {receipt}");
    app.exit(if receipt["ok"] == true { 0 } else { 1 });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pack(names: &[&str]) -> Vec<u8> {
        let json = serde_json::to_vec(&names.iter().map(|s| (s, 1)).collect::<Vec<_>>()).unwrap();
        [
            (json.len() as u32).to_le_bytes().to_vec(),
            json,
            vec![1; names.len()],
        ]
        .concat()
    }
    #[test]
    fn envelope_rejects_partial_duplicate_and_path_inputs() {
        assert!(files(&pack(&CORE)).is_ok());
        for extra in ["../bad", "design.psd", "profile.icc", "spot.png"] {
            assert!(files(&pack(&[&CORE[..], &[extra]].concat())).is_err());
        }
        let mut truncated = pack(&CORE);
        truncated.pop();
        assert!(files(&truncated).is_err());
        assert!(files(&pack(&CORE[..3])).is_err());
    }
    #[test]
    fn failure_never_publishes_a_partial_folder() {
        let root = env::temp_dir().join(format!(
            "bj-output-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let p = pack(&[&CORE[..], &["profile.icc", "request.json"]].concat());
        assert!(publish(&root, &p, || Err("no runtime".into())).is_err());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let path = publish(&root, &pack(&CORE), || panic!()).unwrap();
        assert!(Path::new(&path).exists());
        fs::remove_dir_all(root).unwrap();
    }
}
