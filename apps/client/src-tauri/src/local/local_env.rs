// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

//! Local Environment Detection
//!
//! Detects the operating system of the local machine using `sysinfo` and
//! platform-specific probes. Returns data in the same `RemoteEnvInfo` format
//! as SSH remote detection so the frontend can treat local and remote sessions
//! uniformly.
//!
//! # Design
//! - Uses `sysinfo::System` static methods (no process refresh needed)
//! - Linux: reads `/etc/os-release` via `sysinfo::System::long_os_version()`
//! - macOS: uses `sw_vers` output via `sysinfo::System::os_version()`
//! - Windows: uses `sysinfo::System::os_version()`

use crate::session::env_detector::RemoteEnvInfo;
use chrono::Utc;

/// Detect local OS information.
///
/// This is synchronous because all data comes from local system APIs —
/// no I/O waits or shell commands needed.
pub fn detect_local_env() -> RemoteEnvInfo {
    let os_name = sysinfo::System::name().unwrap_or_default().to_lowercase();
    let kernel = sysinfo::System::kernel_version();
    let arch = Some(sysinfo::System::cpu_arch());
    let _host = sysinfo::System::host_name();

    // Classify OS type from sysinfo name
    let os_type = classify_local_os(&os_name);

    // Get human-readable version
    let os_version = sysinfo::System::long_os_version()
        .or_else(|| sysinfo::System::os_version())
        .or_else(|| kernel.clone());

    // Shell: try to detect from environment
    let shell = std::env::var("SHELL")
        .ok()
        .or_else(|| {
            #[cfg(windows)]
            {
                std::env::var("COMSPEC").ok()
            }
            #[cfg(not(windows))]
            {
                None
            }
        });

    RemoteEnvInfo {
        os_type,
        os_version,
        kernel,
        arch,
        shell,
        detected_at: Utc::now().timestamp(),
    }
}

/// Classify local OS name into canonical type string.
fn classify_local_os(name: &str) -> String {
    let lower = name.to_lowercase();

    if lower.contains("windows") || lower.contains("win") {
        "Windows".to_string()
    } else if lower.contains("darwin") || lower.contains("mac") || lower.contains("os x") {
        "macOS".to_string()
    } else if lower.contains("linux") {
        "Linux".to_string()
    } else if lower.contains("freebsd") {
        "FreeBSD".to_string()
    } else if lower.contains("openbsd") {
        "OpenBSD".to_string()
    } else if lower.contains("netbsd") {
        "NetBSD".to_string()
    } else if lower.contains("sunos") || lower.contains("solaris") {
        "SunOS".to_string()
    } else {
        // Fallback to std::env::consts::OS for a sensible default
        let fallback = std::env::consts::OS;
        fallback[..1].to_uppercase() + &fallback[1..]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_detect_local_env_runs() {
        let info = detect_local_env();
        assert!(!info.os_type.is_empty());
        println!("Local OS: {:?}", info);
    }

    #[test]
    fn test_classify_local_os() {
        assert_eq!(classify_local_os("windows"), "Windows");
        assert_eq!(classify_local_os("darwin"), "macOS");
        assert_eq!(classify_local_os("linux"), "Linux");
        assert_eq!(classify_local_os("freebsd"), "FreeBSD");
    }
}
