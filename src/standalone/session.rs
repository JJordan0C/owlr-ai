use crate::terminal::write_line;
use serde_json::json;
use std::{
    env, fs,
    io::{self, Read, Write},
    net::TcpStream,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, ExitCode, Stdio},
    time::Duration,
};

/// A named auto-reset event that wakes the idle shell when a job is ready.
/// Waiting on it costs no CPU, unlike checking for a flag file.
struct Event(*mut std::ffi::c_void);

// SAFETY: an event handle may be used and closed from any thread.
unsafe impl Send for Event {}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateEventW(
        attributes: *const std::ffi::c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> *mut std::ffi::c_void;
    fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> *mut std::ffi::c_void;
    fn SetEvent(event: *mut std::ffi::c_void) -> i32;
    fn WaitForSingleObject(handle: *mut std::ffi::c_void, milliseconds: u32) -> u32;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
}

const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 0x102;
const ERROR_ALREADY_EXISTS: i32 = 183;

fn event_name(nonce: &str) -> Vec<u16> {
    format!(r"Local\owlr-{nonce}")
        .encode_utf16()
        .chain([0])
        .collect()
}

impl Event {
    fn create(nonce: &str) -> io::Result<Self> {
        let name = event_name(nonce);
        // SAFETY: the name is NUL-terminated and outlives the call.
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let event = Self(handle);
        if io::Error::last_os_error().raw_os_error() == Some(ERROR_ALREADY_EXISTS) {
            return Err(io::Error::other("terminal session event already exists"));
        }
        Ok(event)
    }

    fn open(nonce: &str) -> io::Result<Self> {
        let name = event_name(nonce);
        // SAFETY: the name is NUL-terminated and outlives the call.
        let handle = unsafe { OpenEventW(SYNCHRONIZE, 0, name.as_ptr()) };
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }

    fn set(&self) -> io::Result<()> {
        // SAFETY: the handle is valid until drop.
        if unsafe { SetEvent(self.0) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// Returns Some(true) when signaled and Some(false) on timeout.
    fn wait(&self, timeout: Duration) -> Option<bool> {
        let ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
        // SAFETY: the handle is valid until drop.
        match unsafe { WaitForSingleObject(self.0, ms) } {
            WAIT_OBJECT_0 => Some(true),
            WAIT_TIMEOUT => Some(false),
            _ => None,
        }
    }
}

impl Drop for Event {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and closed once.
        unsafe { CloseHandle(self.0) };
    }
}

struct Files {
    dir: PathBuf,
    nonce: String,
}

impl Files {
    fn create() -> io::Result<Self> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
        let nonce = format!("{:032x}", u128::from_be_bytes(bytes));
        let dir = env::temp_dir().join(format!("owlr-{nonce}"));
        fs::create_dir(&dir)?;
        Ok(Self { dir, nonce })
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        for file in ["start.cmd", "start.ps1", "job.cmd", "job.ps1", "alive"] {
            let _ = fs::remove_file(self.dir.join(file));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

pub(crate) fn wait() -> ExitCode {
    let (Some(dir), Ok(nonce)) = (
        env::var_os("OWLR_SESSION_DIR").map(PathBuf::from),
        env::var("OWLR_FRAME_ID"),
    ) else {
        return ExitCode::FAILURE;
    };
    let (Ok(owner), Ok(go)) = (fs::File::open(dir.join("alive")), Event::open(&nonce)) else {
        return ExitCode::FAILURE;
    };
    loop {
        match go.wait(Duration::from_secs(1)) {
            Some(true) => return ExitCode::SUCCESS,
            Some(false) => (),
            None => return ExitCode::FAILURE,
        }
        // The host holds this lock while it is alive.
        if !matches!(owner.try_lock(), Err(fs::TryLockError::WouldBlock)) {
            return ExitCode::FAILURE;
        }
    }
}

pub(crate) fn done(code: &str) -> ExitCode {
    let (Ok(id), Ok(code)) = (env::var("OWLR_FRAME_ID"), code.parse::<i32>()) else {
        return ExitCode::FAILURE;
    };
    print!("\x1e{id}:{code}\x1f");
    if io::stdout().flush().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

pub(super) struct Session {
    child: Child,
    reader: io::PipeReader,
    prefix: Vec<u8>,
    cmd: bool,
    go: Event,
    _owner: fs::File,
    files: Files,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Session {
    pub fn start(shell: &str, program: &Path) -> io::Result<Self> {
        let files = Files::create()?;
        let owner = fs::File::create(files.dir.join("alive"))?;
        let go = Event::create(&files.nonce)?;
        owner.try_lock().map_err(io::Error::other)?;
        let cmd = shell == "cmd";
        let mut child = Command::new(program);
        if cmd {
            fs::write(
                files.dir.join("start.cmd"),
                include_str!("start.cmd")
                    .lines()
                    .collect::<Vec<_>>()
                    .join("\r\n")
                    + "\r\n",
            )?;
            child
                .args(["/d", "/q", "/s", "/c"])
                .raw_arg(r#"""%OWLR_SESSION_DIR%\start.cmd"""#);
        } else {
            let path = files.dir.join("start.ps1");
            fs::write(
                &path,
                concat!(
                    "\u{feff}",
                    include_str!("failure-status.ps1"),
                    "\n",
                    include_str!("start.ps1")
                ),
            )?;
            child
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "RemoteSigned",
                    "-File",
                ])
                .arg(path);
        }
        let (reader, writer) = io::pipe()?;
        let child = child
            .env("OWLR_SESSION_DIR", &files.dir)
            .env("OWLR_HOST_PID", std::process::id().to_string())
            .env("OWLR_FRAME_ID", &files.nonce)
            .env("OWLR_HOST_BINARY", env::current_exe()?)
            .stdin(Stdio::inherit())
            .stdout(writer.try_clone()?)
            .stderr(writer)
            .spawn()?;
        let prefix = format!("\x1e{}:", files.nonce).into_bytes();
        let mut session = Self {
            child,
            reader,
            prefix,
            cmd,
            go,
            _owner: owner,
            files,
        };
        let (_, closed) = session.read_result(None)?;
        if closed {
            return Err(io::Error::other("shell exited before it was ready"));
        }
        Ok(session)
    }

    pub fn closed(&mut self) -> io::Result<bool> {
        Ok(self.child.try_wait()?.is_some())
    }

    pub fn execute(
        &mut self,
        command: &str,
        stream: Option<&mut TcpStream>,
    ) -> io::Result<(i32, bool)> {
        let (name, script) = if self.cmd {
            (
                "job.cmd",
                command.replace("\r\n", "\n").replace('\n', "\r\n") + "\r\n",
            )
        } else {
            // Capture status inside the submitted script, before Out-Default or the prompt resets it.
            (
                "job.ps1",
                format!(
                    "\u{feff}{command}\n$global:owlrJobStatus = if ($?) {{ 0 }} else {{ Get-OwlrFailureStatus $LASTEXITCODE $MyInvocation.MyCommand.ScriptBlock }}\n"
                ),
            )
        };
        let job = self.files.dir.join(name);
        fs::write(&job, script)?;
        self.go.set()?;
        let result = self.read_result(stream);
        let _ = fs::remove_file(job);
        result
    }

    fn read_result(&mut self, mut stream: Option<&mut TcpStream>) -> io::Result<(i32, bool)> {
        let mut pending = Vec::new();
        let mut block = [0; 8192];
        let mut console = io::stdout().lock();
        loop {
            let count = self.reader.read(&mut block)?;
            pending.extend_from_slice(&block[..count]);
            let marker = pending
                .windows(self.prefix.len())
                .position(|s| s == self.prefix);
            let safe = marker.unwrap_or_else(|| {
                if count == 0 {
                    return pending.len();
                }
                // A frame or UTF-8 character may be split across two pipe reads.
                let tail = pending
                    .iter()
                    .rposition(|&b| b == 30)
                    .filter(|&i| self.prefix.starts_with(&pending[i..]))
                    .unwrap_or(pending.len());
                match std::str::from_utf8(&pending[..tail]) {
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    _ => tail,
                }
            });
            if safe > 0 {
                let bytes = &pending[..safe];
                console.write_all(bytes)?;
                console.flush()?;
                if let Some(client) = stream.as_mut()
                    && write_line(client, &json!({"output":String::from_utf8_lossy(bytes)}))
                        .is_err()
                {
                    stream = None;
                }
                pending.drain(..safe);
            }
            if marker.is_some()
                && let Some(end) = pending.iter().position(|&b| b == 31)
            {
                let code = std::str::from_utf8(&pending[self.prefix.len()..end])
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .ok_or_else(|| io::Error::other("invalid shell exit status"))?;
                return Ok((code, false));
            }
            if count == 0 {
                return Ok((self.child.wait()?.code().unwrap_or(1), true));
            }
        }
    }
}
