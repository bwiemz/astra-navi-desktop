//! Host-keyed local `.cwasm` AOT cache strictly inside owner-only `0o700` transient cache
//! keyed by `(wasmtimeVersion, cpuFeatures, entrySha256)`.
//!
//! Security invariants:
//! 1. NEVER accepts external/user-supplied `.cwasm` artifacts — input bytes MUST pass
//!    `\0asm` header verification (`validate_guest_wasm_bytes`), rejecting ELF/Mach-O/PE/`.cwasm`.
//! 2. Cache directory MUST be an absolute, non-symlink directory owned by the current user
//!    with strict `0o700` permissions (refusing group/other bits `mode & 0o077 != 0`).
//! 3. Cache entries are written atomically (`0o600` temp file -> `sync_all` -> `rename`).
//! 4. Key changes automatically whenever `wasmtimeVersion`, `cpuFeatures`, or `entrySha256` changes.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::auth::sha256_hex;

pub const MAX_WASM_PLUGIN_BYTES: usize = 8 * 1024 * 1024;
const CACHE_KEY_DOMAIN: &str = "astra-cwasm-v1";
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasmFormat {
    CoreModule,
    Component,
}

/// Strictly validates guest `.wasm` input bytes and unconditionally rejects external `.cwasm`
/// / ELF / Mach-O / PE precompiled machine code artifacts.
pub fn validate_guest_wasm_bytes(bytes: &[u8]) -> Result<WasmFormat, String> {
    if bytes.len() < 8 {
        return Err("WebAssembly binary is shorter than the 8-byte \\0asm header.".to_string());
    }
    if bytes.len() > MAX_WASM_PLUGIN_BYTES {
        return Err(format!(
            "WebAssembly binary exceeds maximum size ({} > {MAX_WASM_PLUGIN_BYTES} bytes).",
            bytes.len()
        ));
    }
    if bytes.starts_with(b"\x7fELF")
        || bytes.starts_with(b"MZ")
        || bytes.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
        || bytes.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || bytes.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE])
    {
        return Err(
            "Refused external precompiled native/.cwasm artifact: only source \\0asm WebAssembly binaries are permitted."
                .to_string(),
        );
    }
    if &bytes[0..4] != b"\0asm" {
        return Err(
            "Refused non-WebAssembly input: binary does not start with \\0asm magic bytes."
                .to_string(),
        );
    }
    let ver_lo = bytes[4];
    let ver_hi = bytes[5];
    let layer_lo = bytes[6];
    let layer_hi = bytes[7];
    if layer_lo == 0x01 && layer_hi == 0x00 {
        return Ok(WasmFormat::Component);
    }
    if ver_lo == 0x01 && ver_hi == 0x00 && layer_lo == 0x00 && layer_hi == 0x00 {
        return Ok(WasmFormat::CoreModule);
    }
    Err(format!(
        "Unsupported WebAssembly binary header version/layer ({ver_lo}.{ver_hi}/{layer_lo}.{layer_hi})."
    ))
}

/// Rejects any caller-supplied `.cwasm` file path before even reading disk.
pub fn reject_external_cwasm_path(path: &Path) -> Result<(), String> {
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        if ext.eq_ignore_ascii_case("cwasm") {
            return Err(
                "Refused external/user-supplied .cwasm path: precompiled artifacts may only be generated locally by astra-wasm-host."
                    .to_string(),
            );
        }
    }
    Ok(())
}

/// Returns a deterministic canonical host CPU feature fingerprint included in the AOT cache key.
pub fn detect_cpu_features() -> String {
    let mut features: Vec<&'static str> = vec![std::env::consts::ARCH, std::env::consts::OS];

    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        if std::arch::is_x86_feature_detected!("sse4.2") {
            features.push("sse4.2");
        }
        if std::arch::is_x86_feature_detected!("avx") {
            features.push("avx");
        }
        if std::arch::is_x86_feature_detected!("avx2") {
            features.push("avx2");
        }
        if std::arch::is_x86_feature_detected!("bmi1") {
            features.push("bmi1");
        }
        if std::arch::is_x86_feature_detected!("bmi2") {
            features.push("bmi2");
        }
        if std::arch::is_x86_feature_detected!("fma") {
            features.push("fma");
        }
        if std::arch::is_x86_feature_detected!("avx512f") {
            features.push("avx512f");
        }
    }

    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("neon") {
            features.push("neon");
        }
        if std::arch::is_aarch64_feature_detected!("aes") {
            features.push("aes");
        }
        if std::arch::is_aarch64_feature_detected!("sha2") {
            features.push("sha2");
        }
    }

    features.join(",")
}

/// Computes canonical host-keyed `.cwasm` AOT cache key from
/// `(wasmtimeVersion, cpuFeatures, entrySha256)`.
pub fn compute_aot_cache_key(
    wasmtime_version: &str,
    cpu_features: &str,
    entry_sha256: &str,
) -> Result<String, String> {
    let ver = wasmtime_version.trim();
    let cpu = cpu_features.trim();
    let sha = entry_sha256.trim().to_ascii_lowercase();
    if ver.is_empty() || ver.contains('\0') {
        return Err("Invalid wasmtimeVersion for AOT cache key.".to_string());
    }
    if cpu.is_empty() || cpu.contains('\0') {
        return Err("Invalid cpuFeatures for AOT cache key.".to_string());
    }
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid entrySha256 (expected 64-char hex) for AOT cache key.".to_string());
    }
    let material = format!("{CACHE_KEY_DOMAIN}\0{ver}\0{cpu}\0{sha}");
    Ok(sha256_hex(material.as_bytes()))
}

#[derive(Debug, Clone)]
pub struct AotCacheDir {
    root: PathBuf,
}

impl AotCacheDir {
    /// Opens or creates an owner-only `0o700` local `.cwasm` cache directory.
    /// Rejects relative paths, symlinks, wrong owner UID, or group/other permission bits.
    pub fn open_strict(root: PathBuf) -> Result<Self, String> {
        if !root.is_absolute() {
            return Err("AOT cache directory must be an absolute local path.".to_string());
        }
        let raw_str = root.to_string_lossy();
        if raw_str.contains('\0') {
            return Err("AOT cache directory path contains NUL byte.".to_string());
        }

        if !root.exists() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&root)
                    .map_err(|e| format!("Failed creating AOT cache dir: {e}"))?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(&root)
                    .map_err(|e| format!("Failed creating AOT cache dir: {e}"))?;
            }
        }

        Self::verify_dir_strict(&root)?;
        Ok(Self { root })
    }

    #[cfg(test)]
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn verify_dir_strict(dir: &Path) -> Result<(), String> {
        let meta = fs::symlink_metadata(dir)
            .map_err(|e| format!("Failed inspecting AOT cache dir: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Refused AOT cache path \"{}\": must be a non-symlink directory.",
                dir.display()
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let mode = meta.permissions().mode() & 0o777;
            if (mode & 0o077) != 0 {
                return Err(format!(
                    "Refused AOT cache dir \"{}\": mode 0{mode:o} exposes cache to group/other (strict 0700 required).",
                    dir.display()
                ));
            }
            // Verify owner matches current effective UID using `geteuid` from std's linked libc.
            extern "C" {
                fn geteuid() -> u32;
            }
            let euid = unsafe { geteuid() };
            if meta.uid() != euid {
                return Err(format!(
                    "Refused AOT cache dir \"{}\": owned by uid {}, expected uid {euid}.",
                    dir.display(),
                    meta.uid()
                ));
            }
        }
        Ok(())
    }

    fn verify_entry_file(path: &Path) -> Result<(), String> {
        let meta = fs::symlink_metadata(path)
            .map_err(|e| format!("Failed inspecting AOT cache file: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Refused non-regular or symlinked AOT cache artifact.".to_string());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            if (mode & 0o077) != 0 {
                return Err(format!(
                    "Refused AOT cache artifact with overly permissive mode 0{mode:o}."
                ));
            }
        }
        Ok(())
    }

    pub fn entry_path(&self, cache_key: &str) -> Result<PathBuf, String> {
        if cache_key.len() != 64 || !cache_key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid AOT cache key.".to_string());
        }
        Ok(self.root.join(format!("{cache_key}.cwasm")))
    }

    /// Looks up a previously host-compiled `.cwasm` entry inside our `0o700` cache directory.
    pub fn lookup(&self, cache_key: &str) -> Result<Option<PathBuf>, String> {
        Self::verify_dir_strict(&self.root)?;
        let path = self.entry_path(cache_key)?;
        if !path.exists() {
            return Ok(None);
        }
        Self::verify_entry_file(&path)?;
        Ok(Some(path))
    }

    /// Atomically writes host-compiled `.cwasm` bytes (`0o600` temp + fsync + rename).
    #[allow(dead_code)]
    pub fn store_atomic(&self, cache_key: &str, cwasm_bytes: &[u8]) -> Result<PathBuf, String> {
        Self::verify_dir_strict(&self.root)?;
        let final_path = self.entry_path(cache_key)?;
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .root
            .join(format!(".{cache_key}.{}.{seq}.tmp", std::process::id()));

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file: File = opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed creating AOT cache temp file: {e}"))?;
        if let Err(e) = file.write_all(cwasm_bytes).and_then(|()| file.sync_all()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed writing AOT cache temp file: {e}"));
        }
        drop(file);

        fs::rename(&tmp_path, &final_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("Failed committing AOT cache artifact: {e}")
        })?;
        Ok(final_path)
    }

    /// Host-compiles verified `.wasm` source into a local `.cwasm` artifact inside `self.root`
    /// using `wasmtime compile`, enforcing deterministic metering options (`fuel`, `component-model`).
    pub fn get_or_compile(
        &self,
        wasmtime_bin: &Path,
        wasmtime_version: &str,
        cpu_features: &str,
        wasm_path: &Path,
        entry_sha256: &str,
        enable_p3: bool,
        scrubbed_env: &[(String, String)],
    ) -> Result<(PathBuf, bool), String> {
        let ver_with_target = if enable_p3 {
            format!("{wasmtime_version}+p3")
        } else {
            wasmtime_version.to_string()
        };
        let key = compute_aot_cache_key(&ver_with_target, cpu_features, entry_sha256)?;
        if let Some(existing) = self.lookup(&key)? {
            return Ok((existing, true));
        }

        Self::verify_dir_strict(&self.root)?;
        let final_path = self.entry_path(&key)?;
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .root
            .join(format!(".{key}.{}.{seq}.cwasm.tmp", std::process::id()));

        let mut cmd = Command::new(wasmtime_bin);
        cmd.env_clear();
        for (k, v) in scrubbed_env {
            cmd.env(k, v);
        }
        cmd.arg("compile")
            .arg("-C")
            .arg("cache=n")
            .arg("-W")
            .arg("component-model=y")
            .arg("-W")
            .arg(if enable_p3 {
                "component-model-async=y"
            } else {
                "component-model-async=n"
            })
            .arg("-W")
            .arg("fuel=1")
            .arg("-W")
            .arg("epoch-interruption=y")
            .arg("-o")
            .arg(&tmp_path)
            .arg(wasm_path);

        let output = cmd
            .output()
            .map_err(|e| format!("Failed invoking wasmtime compile: {e}"))?;
        if !output.status.success() {
            let _ = fs::remove_file(&tmp_path);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("wasmtime compile failed: {}", stderr.trim()));
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }

        fs::rename(&tmp_path, &final_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("Failed committing compiled .cwasm artifact: {e}")
        })?;
        Ok((final_path, false))
    }
}
