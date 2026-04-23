use serde::Deserialize;
use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchNativeTerminalRequest {
    pub command: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
}

fn is_executable(path: &Path) -> bool {
    path.is_file()
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    env::split_paths(&path_var)
        .map(|entry| entry.join(binary))
        .find(|candidate| is_executable(candidate))
}

fn spawn_with_null_stdio(command: &mut Command) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to launch native terminal: {}", e))
}

fn launch_linux_terminal(request: &LaunchNativeTerminalRequest) -> Result<(), String> {
    let cwd = request.cwd.as_deref().unwrap_or(".");
    let title = request.title.as_deref().unwrap_or("osagent");

    if let Some(ptyxis) = find_in_path("ptyxis") {
        let mut command = Command::new(ptyxis);
        command
            .arg("-s")
            .arg("--title")
            .arg(title)
            .arg("--working-directory")
            .arg(cwd)
            .arg("--")
            .arg("bash")
            .arg("-lc")
            .arg(&request.command);
        return spawn_with_null_stdio(&mut command);
    }

    if let Some(gnome_terminal) = find_in_path("gnome-terminal") {
        let mut command = Command::new(gnome_terminal);
        command
            .arg("--working-directory")
            .arg(cwd)
            .arg("--title")
            .arg(title)
            .arg("--")
            .arg("bash")
            .arg("-lc")
            .arg(&request.command);
        return spawn_with_null_stdio(&mut command);
    }

    if let Some(kgx) = find_in_path("kgx") {
        let mut command = Command::new(kgx);
        command
            .arg("--title")
            .arg(title)
            .arg("--working-directory")
            .arg(cwd)
            .arg("bash")
            .arg("-lc")
            .arg(&request.command);
        return spawn_with_null_stdio(&mut command);
    }

    if let Some(konsole) = find_in_path("konsole") {
        let mut command = Command::new(konsole);
        command
            .arg("--workdir")
            .arg(cwd)
            .arg("-p")
            .arg(format!("tabtitle={}", title))
            .arg("-e")
            .arg("bash")
            .arg("-lc")
            .arg(&request.command);
        return spawn_with_null_stdio(&mut command);
    }

    if let Some(wezterm) = find_in_path("wezterm") {
        let mut command = Command::new(wezterm);
        command
            .arg("start")
            .arg("--always-new-process")
            .arg("--cwd")
            .arg(cwd)
            .arg("bash")
            .arg("-lc")
            .arg(&request.command);
        return spawn_with_null_stdio(&mut command);
    }

    if let Some(xterm) = find_in_path("xterm") {
        let mut command = Command::new(xterm);
        command.arg("-T").arg(title).arg("-e").arg(format!("bash -lc '{}'", request.command.replace('"', "\\\"")));
        return spawn_with_null_stdio(&mut command);
    }

    Err("No supported native terminal executable found (checked ptyxis, gnome-terminal, kgx, konsole, wezterm, xterm)".to_string())
}

#[tauri::command]
pub async fn launch_native_terminal(request: LaunchNativeTerminalRequest) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        launch_linux_terminal(&request)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = request;
        Err("Native terminal launching is only implemented for Linux in this shell".to_string())
    }
}
