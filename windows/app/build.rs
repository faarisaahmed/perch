//! On Windows targets: gives roost.exe its icon (drawn by src/icon.rs, the same drawing as the tray's), its
//! version information and its manifest (Windows 10/11, per-monitor DPI, long paths).
#[allow(dead_code)]
#[path = "src/icon.rs"]
mod icon;

/// Where openh264-sys2 keeps OpenH264's sources.
fn openh264() -> std::path::PathBuf {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=Cargo.lock");
    let said = std::process::Command::new(std::env::var("CARGO").unwrap())
        .args(["metadata", "--format-version", "1", "--locked", "--filter-platform", &std::env::var("TARGET").unwrap()])
        .output().expect("cargo metadata");
    assert!(said.status.success(), "cargo metadata: {}", String::from_utf8_lossy(&said.stderr));
    let said: serde_json::Value = serde_json::from_slice(&said.stdout).expect("cargo metadata");
    let manifest = said["packages"].as_array().unwrap().iter().find(|p| p["name"] == "openh264-sys2").expect("openh264-sys2")["manifest_path"].as_str().unwrap();
    std::path::Path::new(manifest).parent().unwrap().join("upstream").join("codec")
}

/// The faster search along rows and columns (src/media/lines.cpp), with OpenH264's own headers.
fn lines(codec: &std::path::Path) {
    println!("cargo:rerun-if-changed=src/media/lines.cpp");
    let mut lib = cc::Build::new();
    for dir in ["api/wels", "common/inc", "encoder/core/inc", "encoder/plus/inc", "processing/interface"] { lib.include(codec.join(dir)); }
    lib.cpp(true).std("c++14").opt_level(2).warnings(false).file("src/media/lines.cpp").compile("roost_lines");
}

/// OpenH264's ARM assembly for Windows, which openh264-sys2 leaves out (.cargo/config.toml): assembled with clang from the
/// very sources that crate compiles its C++ from.
fn neon(codec: &std::path::Path) {
    use std::path::PathBuf;
    use std::process::Command;
    let target = std::env::var("TARGET").unwrap();
    let clang = [PathBuf::from("clang"), PathBuf::from(r"C:\Program Files\LLVM\bin\clang.exe")].into_iter()
        .find(|c| Command::new(c).arg("--version").output().is_ok_and(|o| o.status.success()))
        .expect("Roost for Windows ARM needs clang (LLVM) to assemble OpenH264's ARM code: winget install LLVM.LLVM");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let mut lib = cc::Build::new();
    let mut n = 0;
    for dir in ["common/arm64", "processing/src/arm64", "encoder/core/arm64", "decoder/core/arm64"] {
        for f in std::fs::read_dir(codec.join(dir)).expect(dir) {
            let f = f.unwrap().path();
            if !f.to_string_lossy().ends_with("_neon.S") { continue; }
            // (Two of them share a name: the directory goes into it.)
            let obj = out.join(format!("{}_{}.obj", dir.replace('/', "_"), f.file_stem().unwrap().to_string_lossy()));
            let ok = Command::new(&clang).arg(format!("--target={target}")).args(["-DHAVE_NEON_AARCH64", "-c", "-I"]).arg(codec.join("common").join("arm64"))
                .arg(&f).arg("-o").arg(&obj).status().expect("clang").success();
            assert!(ok, "clang couldn't assemble {}", f.display());
            lib.object(obj);
            n += 1;
        }
    }
    assert!(n >= 17, "only {n} files of ARM assembly in {}", codec.display());
    lib.compile("openh264_neon");
}

fn main() {
    println!("cargo:rerun-if-changed=src/icon.rs");
    println!("cargo:rerun-if-changed=res/roost.manifest");
    let codec = openh264();
    lines(&codec);
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") { return; }
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("aarch64") { neon(&codec); }
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let ico = out.join("roost.ico");
    std::fs::write(&ico, icon::ico(icon::Variant::Normal)).expect("icon");
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("res").join("roost.manifest");
    let version = env!("CARGO_PKG_VERSION");
    let nums: Vec<&str> = version.split(['.', '-']).take(3).collect();
    let comma = format!("{},{},{},0", nums.first().unwrap_or(&"0"), nums.get(1).unwrap_or(&"0"), nums.get(2).unwrap_or(&"0"));
    let rc = format!(r#"#pragma code_page(65001)
1 ICON "{ico}"
1 24 "{manifest}"
1 VERSIONINFO
FILEVERSION {comma}
PRODUCTVERSION {comma}
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "Roost"
      VALUE "FileDescription", "Roost"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "roost"
      VALUE "LegalCopyright", "Apache License 2.0"
      VALUE "OriginalFilename", "roost.exe"
      VALUE "ProductName", "Roost"
      VALUE "ProductVersion", "{version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#, ico = ico.display().to_string().replace('\\', "\\\\"), manifest = manifest.display().to_string().replace('\\', "\\\\"));
    let rc_path = out.join("roost.rc");
    std::fs::write(&rc_path, rc).expect("rc");
    if let Err(e) = embed_resource::compile(&rc_path, embed_resource::NONE).manifest_required() {
        println!("cargo:warning=no icon or manifest in roost.exe: {e}");
    }
}
