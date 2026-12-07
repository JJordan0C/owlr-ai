use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, BufReader, Write},
    net::{Shutdown, TcpStream},
    sync::Mutex,
    time::{Duration, Instant},
};

pub const PREFIX: &[u8] = b"TERM ";
const START_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) fn write_line(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(value)?;
    writer.write_all(&bytes)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

struct Job {
    id: u64,
    stream: TcpStream,
    awaiting_start: Option<Instant>,
}

#[derive(Default)]
pub struct Bridge(Mutex<HashMap<Agent, Job>>);

#[derive(Clone, Copy, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Agent {
    Codex,
    ClaudeCode,
    #[default]
    Generic,
}

impl Agent {
    pub(crate) fn detect(explicit: Option<&str>) -> Self {
        match explicit {
            Some("codex") => Self::Codex,
            Some("claude-code") => Self::ClaudeCode,
            _ if env::var_os("CLAUDECODE").is_some()
                || env::var_os("CLAUDE_CODE_SESSION_ID").is_some()
                || env::var_os("CLAUDE_CODE_ENTRYPOINT").is_some() =>
            {
                Self::ClaudeCode
            }
            _ if env::var_os("CODEX_THREAD_ID").is_some() => Self::Codex,
            _ => Self::Generic,
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RunRequest {
    Named { agent: Agent, command: String },
    Legacy(String),
}

impl Bridge {
    pub fn start(
        &self,
        id: u64,
        frame: &[u8],
        mut stream: TcpStream,
        editor: &mut impl Write,
    ) -> io::Result<()> {
        let (agent, command) = match serde_json::from_slice(frame) {
            Ok(RunRequest::Named { agent, command }) => (agent, command),
            Ok(RunRequest::Legacy(command)) => (Agent::Generic, command),
            Err(_) => return write_line(&mut stream, &json!({"error":"Invalid terminal request"})),
        };
        if command.trim().is_empty() || command.len() > 65536 || command.contains('\0') {
            return write_line(&mut stream, &json!({"error":"Invalid terminal command"}));
        }
        let mut jobs = self.0.lock().unwrap();
        if jobs.get(&agent).is_some_and(|job| {
            job.awaiting_start
                .is_none_or(|t| t.elapsed() < START_TIMEOUT)
        }) {
            return write_line(&mut stream, &json!({"error":"Agent PowerShell is busy"}));
        }
        jobs.insert(
            agent,
            Job {
                id,
                stream,
                awaiting_start: Some(Instant::now()),
            },
        );
        editor.write_all(PREFIX)?;
        write_line(
            editor,
            &json!({"request":id,"command":command,"agent":agent}),
        )
    }

    // Called only for messages arriving from the extension's private stdin pipe.
    pub fn reply(&self, id: u64, message: &Value) {
        let mut jobs = self.0.lock().unwrap();
        let Some((&agent, job)) = jobs.iter_mut().find(|(_, job)| job.id == id) else {
            return;
        };
        if message["started"] == true {
            job.awaiting_start = None;
        }
        let finished = !message["error"].is_null() || !message["exit"].is_null();
        if write_line(&mut job.stream, message).is_err() || finished {
            jobs.remove(&agent);
        }
    }
}

fn run_local(shell: Option<&str>, command: &str) -> io::Result<i32> {
    use std::process::Command;
    #[cfg(windows)]
    let status = {
        use std::os::windows::process::CommandExt;
        let (name, path) = crate::standalone::shell(shell, command)?;
        let mut process = Command::new(path);
        if name == "cmd" {
            process
                .args(["/D", "/S", "/C"])
                .raw_arg(format!("\"{command}\""))
                .status()?
        } else {
            // A script file preserves quoting, Unicode and multiline commands on
            // both Windows PowerShell and pwsh, independently of argv size.
            let mut job = tempfile::Builder::new().suffix(".ps1").tempfile()?;
            writeln!(
                job,
                "\u{feff}{command}\nif (!$?) {{\n{}\nexit (Get-OwlrFailureStatus $LASTEXITCODE $MyInvocation.MyCommand.ScriptBlock)\n}}",
                include_str!("standalone/failure-status.ps1")
            )?;
            let path = job.into_temp_path();
            process
                .args(["-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-File"])
                .arg(&path)
                .status()?
        }
    };
    #[cfg(not(windows))]
    let status = {
        if shell.is_some() {
            return Err(io::Error::other("--shell requires Windows"));
        }
        Command::new(env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()))
            .args(["-c", command])
            .status()?
    };
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Ok(128 + signal);
    }
    Ok(status.code().unwrap_or(1))
}

pub fn run(args: &[&str]) -> io::Result<i32> {
    let (&command, mut options) = args
        .split_last()
        .ok_or_else(|| io::Error::other("missing command"))?;
    if command.trim().is_empty()
        || command.starts_with("--")
        || command.len() > 65536
        || command.contains('\0')
    {
        return Err(io::Error::other(
            "expected one nonempty shell command (up to 64 KiB)",
        ));
    }
    let mut agent = None;
    let mut standalone = false;
    let mut shell = None;
    let mut raw = false;
    while !options.is_empty() {
        match options {
            ["--standalone", rest @ ..] => {
                standalone = true;
                options = rest;
            }
            ["--raw", rest @ ..] => {
                raw = true;
                options = rest;
            }
            ["--agent", name @ ("codex" | "claude-code"), rest @ ..] => {
                agent = Some(*name);
                options = rest;
            }
            ["--shell", name @ ("pwsh" | "powershell" | "cmd"), rest @ ..] => {
                shell = Some(*name);
                standalone = true;
                options = rest;
            }
            _ => return Err(io::Error::other("invalid run options; see owlr run --help")),
        }
    }
    if !crate::watch::Watch::Terminal.enabled()? {
        return run_local(shell, command);
    }
    let agent = Agent::detect(agent);
    let cwd = env::current_dir()?;
    let mut stream = if standalone {
        crate::standalone::connect(&cwd, agent, shell, command)?
    } else {
        match crate::listener::connect(&cwd) {
            Ok(stream) => stream,
            #[cfg(windows)]
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                crate::standalone::connect(&cwd, agent, None, command)?
            }
            Err(error) => return Err(error),
        }
    };
    stream.set_read_timeout(Some(START_TIMEOUT))?;
    stream.write_all(PREFIX)?;
    write_line(&mut stream, &json!({"command":command,"agent":agent}))?;
    stream.shutdown(Shutdown::Write)?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut out = crate::compact::Output::new(command, raw);
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(io::Error::other(
                "Terminal connection closed without an exit status",
            ));
        }
        let reply: Value = serde_json::from_str(&line)?;
        if let Some(error) = reply["error"].as_str() {
            return Err(io::Error::other(error.to_owned()));
        }
        if reply["started"] == true {
            reader.get_ref().set_read_timeout(None)?;
        } else if let Some(data) = reply["output"].as_str() {
            out.chunk(data)?;
        } else if let Some(code) = reply["exit"].as_i64().and_then(|n| i32::try_from(n).ok()) {
            out.finish()?;
            return Ok(code);
        } else {
            return Err(io::Error::other("Invalid terminal response"));
        }
    }
}
