#![cfg(windows)]

use std::{
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
};

const CLI: &str = env!("CARGO_BIN_EXE_owlr");

struct Host {
    home: tempfile::TempDir,
    process: Child,
    root: PathBuf,
    shell: &'static str,
}

impl Host {
    fn start(shell: &'static str, program: &Path) -> Self {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("terminal workspace");
        fs::create_dir(&root).unwrap();
        let process = Command::new(CLI)
            .env("USERPROFILE", home.path())
            .args(["_terminal-host", shell, "codex"])
            .arg(program)
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut host = Self {
            home,
            process,
            root,
            shell,
        };
        let mut banner = String::new();
        BufReader::new(host.process.stdout.as_mut().unwrap())
            .read_line(&mut banner)
            .unwrap();
        assert!(banner.contains("Codex"), "host did not start: {banner}");
        host
    }

    fn run(&self, command: &str) -> Output {
        // The client has neither RTK nor Windows Terminal on PATH. It must
        // connect to the existing tab and preserve every byte of text output.
        Command::new(CLI)
            .env("USERPROFILE", self.home.path())
            .args(["run", "--agent", "codex", "--shell", self.shell, command])
            .current_dir(&self.root)
            .env("PATH", "")
            .output()
            .unwrap()
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = fs::remove_file(self.root.join("cargo.cmd"));
        let _ = fs::remove_dir(&self.root);
    }
}

#[test]
fn cmd_reuses_state_and_returns_full_output_without_rtk() {
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let mut host = Host::start("cmd", &system.join("cmd.exe"));
    assert!(host.run("set OWLR_EXAMPLE=retained").status.success());
    fs::write(host.root.join("cargo.cmd"), "@echo off\r\necho output %OWLR_EXAMPLE%\r\necho test result: ok. 1 passed; 0 failed\r\nexit /b 7\r\n").unwrap();
    let result = host.run("cargo test");
    assert_eq!(result.status.code(), Some(7));
    assert_eq!(
        result.stdout,
        b"output retained\r\ntest result: ok. 1 passed; 0 failed\r\n"
    );
    assert!(host.run("exit 0").status.success());
    assert!(host.process.wait().unwrap().success());
}

#[test]
fn powershell_reuses_variables_and_reports_native_status() {
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let mut host = Host::start(
        "powershell",
        &system.join("WindowsPowerShell/v1.0/powershell.exe"),
    );
    assert!(host.run("$example = 'caffè'").status.success());
    let result = host.run("[Console]::Write($example); cmd.exe /d /c exit 7");
    assert_eq!(result.status.code(), Some(7));
    assert_eq!(result.stdout, "caffè".as_bytes());
    assert_eq!(host.run("[Console]::Write($LASTEXITCODE)").stdout, b"7");
    assert_eq!(
        host.run("cmd.exe /d /c exit 7; Write-Error example")
            .status
            .code(),
        Some(1)
    );
    assert_eq!(host.run("Write-Error example").status.code(), Some(1));
    assert!(host.run("[Environment]::Exit(0)").status.success());
    assert!(host.process.wait().unwrap().success());
}
