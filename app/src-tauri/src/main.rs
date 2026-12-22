fn main() {
    if let Some(code) = prepress_studio_lib::maybe_run_codex_image_worker() {
        std::process::exit(code);
    }
    prepress_studio_lib::run();
}
