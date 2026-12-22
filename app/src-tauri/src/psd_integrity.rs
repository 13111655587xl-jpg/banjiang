use super::{atomic_write_json, file_sha256, read_json_value};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::{Path, PathBuf}};

pub struct PreparedBuild { pub key: String, pub manifest: Value, pub cache_hit: bool }

pub fn prepare(job: &Path, manifest: &Value, bridge: &str) -> Result<PreparedBuild, String> {
    let source = manifest.get("source_reference").and_then(Value::as_str)
        .ok_or("缺少源图路径，已停止覆盖旧成果")?;
    let expected = manifest.get("source_reference_sha256").and_then(Value::as_str)
        .ok_or("缺少源图指纹，已停止覆盖旧成果")?;
    let actual_source = file_sha256(Path::new(source))?;
    if actual_source != expected { return Err("源图内容已经变化，旧素材和缓存已失效；请重新核对源图，原成果未覆盖".into()); }
    let root = job.canonicalize().map_err(|e| format!("任务目录不可读：{e}"))?;
    let mut assets = Vec::new();
    for item in manifest.get("items").and_then(Value::as_array).ok_or("缺少元素清单")? {
        let asset = item.pointer("/text_versions/source_graphic").unwrap_or(item);
        if let Some(relative) = asset.get("asset_path").and_then(Value::as_str) {
            let path = job.join(relative).canonicalize().map_err(|e| format!("素材不存在：{relative}，{e}"))?;
            if !path.starts_with(&root) { return Err("素材路径越出任务目录，已停止构建".into()); }
            let expected_asset = asset.get("asset_sha256").and_then(Value::as_str).ok_or("素材缺少指纹收据")?;
            let actual = file_sha256(&path)?;
            if actual != expected_asset { return Err(format!("素材内容已变化：{relative}；原 PSD 未覆盖")); }
            if let Some(bound_source) = asset.pointer("/source_pixel_mapping/source_sha256").and_then(Value::as_str) {
                if bound_source != actual_source { return Err(format!("素材属于另一个源图：{relative}")); }
            }
            assets.push(json!({"id": item.get("id"), "sha256": actual}));
        }
    }
    let mut clean = manifest.clone();
    if let Some(object) = clean.as_object_mut() { object.remove("build_cache_key"); object.remove("producer_integrity"); }
    let key = format!("{:x}", Sha256::digest(serde_json::to_vec(&json!({"source":actual_source,"assets":assets,"manifest":clean,"bridge":bridge})).map_err(|e|e.to_string())?));
    let receipt_path = job.join("psd-build-cache.json");
    let mut cache_hit = false;
    if receipt_path.is_file() {
        let receipt = read_json_value(&receipt_path, "PSD 缓存收据")?;
        for (name, field) in [("reconstruction_bridge_build.psd", "psdSha256"), ("delivery-preview.png", "previewSha256")] {
            if file_sha256(&job.join(name))? != receipt.get(field).and_then(Value::as_str).unwrap_or("") {
                return Err(format!("缓存成果内容已变化：{name}。已停止覆盖，请保留用户改稿或另建版本"));
            }
        }
        cache_hit = receipt.get("key").and_then(Value::as_str) == Some(&key);
    }
    let mut output = manifest.clone(); output["build_cache_key"] = json!(key);
    Ok(PreparedBuild { key, manifest: output, cache_hit })
}

pub fn stage_manifest(job: &Path, run: &Path, prepared: &PreparedBuild) -> Result<PathBuf, String> {
    fs::create_dir_all(run).map_err(|e|e.to_string())?;
    let mut manifest = prepared.manifest.clone();
    for item in manifest.get_mut("items").and_then(Value::as_array_mut).ok_or("元素清单无效")? {
        let asset = if item.get("text_versions").is_some() { &mut item["text_versions"]["source_graphic"] } else { item };
        if let Some(relative) = asset.get("asset_path").and_then(Value::as_str).map(str::to_owned) {
            // run = job/work/photoshop/<version>; only already verified in-job assets.
            asset["asset_path"] = json!(format!("../../../{relative}"));
        }
    }
    let path = run.join("reconstruction_manifest.json"); atomic_write_json(&path, &manifest)?;
    let _ = job; Ok(path)
}

pub fn publish(job: &Path, run: &Path, key: &str) -> Result<(), String> {
    let files = [("reconstruction_bridge_build.next.psd", "reconstruction_bridge_build.psd"), ("delivery-preview.png", "delivery-preview.png")];
    let backup = run.join("previous-delivery"); fs::create_dir_all(&backup).map_err(|e|e.to_string())?;
    for (_, name) in files { if job.join(name).is_file() { fs::copy(job.join(name), backup.join(name)).map_err(|e|e.to_string())?; } }
    let old_receipt = job.join("psd-build-cache.json");
    if old_receipt.is_file() { fs::copy(&old_receipt, backup.join("psd-build-cache.json")).map_err(|e|e.to_string())?; }
    let mut moved = Vec::new();
    let result = (|| {
        for (from, to) in files { fs::rename(run.join(from),job.join(to)).map_err(|e| format!("发布未完成：{e}"))?; moved.push((from,to)); }
        atomic_write_json(&old_receipt, &json!({"schema":"prepress.psd-build-cache.v1","key":key,"psdSha256":file_sha256(&job.join(files[0].1))?,"previewSha256":file_sha256(&job.join(files[1].1))?}))
    })();
    if let Err(error) = result {
        let mut rollback_errors = Vec::new();
        for (from,to) in moved.into_iter().rev() {
            if let Err(e)=fs::rename(job.join(to),run.join(from)) { rollback_errors.push(e.to_string()); }
            if backup.join(to).is_file() { if let Err(e)=fs::copy(backup.join(to),job.join(to)) { rollback_errors.push(e.to_string()); } }
        }
        if backup.join("psd-build-cache.json").is_file() { if let Err(e)=fs::copy(backup.join("psd-build-cache.json"),&old_receipt) { rollback_errors.push(e.to_string()); } }
        return Err(format!("{error}；新文件保留在独立构建目录，旧交付已尝试恢复。{}",rollback_errors.join("；")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64,Ordering};
    static NEXT:AtomicU64=AtomicU64::new(0);
    fn fixture()->(PathBuf,Value){let p=std::env::temp_dir().join(format!("matrix-integrity-{}-{}",std::process::id(),NEXT.fetch_add(1,Ordering::SeqCst)));fs::create_dir_all(p.join("assets")).unwrap();fs::write(p.join("source.png"),b"source-a").unwrap();fs::write(p.join("assets/a.png"),b"asset-a").unwrap();let m=json!({"source_reference":p.join("source.png"),"source_reference_sha256":file_sha256(&p.join("source.png")).unwrap(),"items":[{"id":"a","asset_path":"assets/a.png","asset_sha256":file_sha256(&p.join("assets/a.png")).unwrap()}]});(p,m)}
    #[test]fn same_path_new_source_changes_cache_key_and_stale_claim_is_rejected(){let(p,mut m)=fixture();let a=prepare(&p,&m,"bridge").unwrap();fs::write(p.join("source.png"),b"source-b").unwrap();assert!(prepare(&p,&m,"bridge").is_err());m["source_reference_sha256"]=json!(file_sha256(&p.join("source.png")).unwrap());let b=prepare(&p,&m,"bridge").unwrap();assert_ne!(a.key,b.key);fs::remove_dir_all(p).unwrap();}
    #[test]fn corrupted_cached_psd_is_blocked_before_publication(){let(p,m)=fixture();let a=prepare(&p,&m,"bridge").unwrap();let run=p.join("run");fs::create_dir_all(&run).unwrap();fs::write(run.join("reconstruction_bridge_build.next.psd"),b"psd").unwrap();fs::write(run.join("delivery-preview.png"),b"preview").unwrap();publish(&p,&run,&a.key).unwrap();assert!(prepare(&p,&m,"bridge").unwrap().cache_hit);fs::write(p.join("reconstruction_bridge_build.psd"),b"user-edited").unwrap();assert!(prepare(&p,&m,"bridge").is_err());assert_eq!(fs::read(p.join("reconstruction_bridge_build.psd")).unwrap(),b"user-edited");fs::remove_dir_all(p).unwrap();}
    #[test]fn failed_ready_write_rolls_back_and_keeps_new_diagnostic_files(){let(p,_)=fixture();fs::write(p.join("reconstruction_bridge_build.psd"),b"old-psd").unwrap();fs::write(p.join("delivery-preview.png"),b"old-preview").unwrap();let run=p.join("run");fs::create_dir_all(&run).unwrap();fs::write(run.join("reconstruction_bridge_build.next.psd"),b"new-psd").unwrap();fs::write(run.join("delivery-preview.png"),b"new-preview").unwrap();fs::create_dir(p.join("psd-build-cache.json")).unwrap();assert!(publish(&p,&run,"key").is_err());assert_eq!(fs::read(p.join("reconstruction_bridge_build.psd")).unwrap(),b"old-psd");assert_eq!(fs::read(p.join("delivery-preview.png")).unwrap(),b"old-preview");assert_eq!(fs::read(run.join("reconstruction_bridge_build.next.psd")).unwrap(),b"new-psd");fs::remove_dir_all(p).unwrap();}
}
