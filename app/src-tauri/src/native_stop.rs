use std::{fs, path::Path};
use serde_json::{json, Value};

/// Shared by isolated native builds, edits and host probes. A new fixture
/// must never clear a prior first-timeout stop with its own fresh ledger.
pub(crate) fn ensure_ready(path: &Path) -> Result<(), String> {
    // This isolated binary also honors its own checkout stop if a caller
    // selects a fixture outside the checkout (for example /tmp).
    check_ancestors(Path::new(env!("CARGO_MANIFEST_DIR")))?;
    check_ancestors(path)
}

fn check_ancestors(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        let marker = ancestor.join("PS-NATIVE-STOP.json");
        if marker.exists() {
            let state: Value = serde_json::from_slice(&fs::read(&marker)
                .map_err(|e| format!("SHARED_HOST_STOP_READ_FAILED: {e}"))?)
                .map_err(|e| format!("SHARED_HOST_STOP_INVALID: {e}"))?;
            if state["ready"] != true {
                return Err("SHARED_HOST_FAIL_STOP_NO_NEW_PS_CALLS".into());
            }
        }
    }
    Ok(())
}

/// Preserve the prior record while propagating a failed native request to all
/// versions in this checkout. Called only after a sender has returned/stopped.
pub(crate) fn record_failure(path:&Path,reason:&str)->Result<(),String>{
    let marker=path.ancestors().map(|p|p.join("PS-NATIVE-STOP.json")).find(|p|p.exists())
        .or_else(||Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().map(|p|p.join("PS-NATIVE-STOP.json")).find(|p|p.exists()))
        .ok_or("SHARED_HOST_STOP_MARKER_REQUIRED")?;
    let previous:Value=serde_json::from_slice(&fs::read(&marker).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    crate::atomic_write_json(&marker,&json!({"ready":false,"status":"FAIL_STOP","reason":reason,"newPhotoshopCallsAllowed":false,"automaticRetry":false,"nativeSenderInFlight":0,"photoshopInternalState":"UNCONFIRMED_AFTER_FAILED_REQUEST","failedAtUnixMs":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),"previousHostRecord":previous}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_stop_survives_a_new_nested_fixture() {
        let root = std::env::temp_dir().join(format!("banjiang-stop-{}", std::process::id()));
        fs::create_dir_all(root.join("new-version/jobs/medium")).unwrap();
        let marker = root.join("PS-NATIVE-STOP.json");
        fs::write(&marker, r#"{"ready":false}"#).unwrap();
        assert!(check_ancestors(&root.join("new-version/jobs/medium")).unwrap_err().contains("FAIL_STOP"));
        fs::write(&marker, "invalid").unwrap();
        assert!(check_ancestors(&root.join("new-version/jobs/medium")).is_err());
        fs::write(&marker, r#"{"ready":true}"#).unwrap();
        assert!(check_ancestors(&root.join("new-version/jobs/medium")).is_ok());
        fs::remove_dir_all(root).unwrap();
    }
}

/// All macOS native senders share a system-user lease and quarantine journal.
pub(crate) fn photoshop_command(runner: &Path, timeout_seconds: u64) -> Result<std::process::Command, String> {
    let parent = runner.parent().ok_or_else(|| format!("runner has no parent: {}", runner.display()))?;
    let guard = parent.join("photoshop_guard.py");
    fs::write(&guard, include_str!("../resources/photoshop_guard.py"))
        .map_err(|e| format!("write {}: {e}", guard.display()))?;
    let mut cmd = std::process::Command::new("/usr/bin/python3");
    cmd.arg(&guard).arg("--timeout").arg(timeout_seconds.to_string())
        .arg("--").arg("/usr/bin/osascript").arg(runner);
    Ok(cmd)
}
