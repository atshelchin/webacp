// ONNX Runtime's prebuilt static library for macOS asks the OS version at
// run time (`__isPlatformVersionAtLeast`), which lives in clang's runtime
// library; rustc does not link that by default.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("apple-darwin") || std::env::var_os("CARGO_FEATURE_RUNTIME").is_none() {
        return;
    }
    let Ok(out) = std::process::Command::new("clang")
        .arg("--print-runtime-dir")
        .output()
    else {
        return;
    };
    let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if std::path::Path::new(&dir)
        .join("libclang_rt.osx.a")
        .exists()
    {
        println!("cargo:rustc-link-search=native={dir}");
        println!("cargo:rustc-link-lib=static=clang_rt.osx");
    }
}
