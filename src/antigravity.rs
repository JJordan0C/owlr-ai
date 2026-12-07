mod activity;
mod panel;

use crate::{listener, terminal::Agent};
use activity::Activity;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    net::Shutdown,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::Duration,
};

/// Activity shared by the socket thread and the panel, which waits on `changed`.
pub(crate) struct Shared {
    activity: Mutex<Activity>,
    changed: Condvar,
}

#[derive(Deserialize, Serialize)]
struct Preview {
    path: PathBuf,
    lines: Option<[usize; 2]>,
    editing: bool,
    agent: Agent,
}

pub fn selected() -> bool {
    if let Ok(editor) = env::var("OWLR_EDITOR") {
        return editor == "antigravity";
    }
    env::home_dir()
        .and_then(|home| fs::read(home.join(".owlr/preferences.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|prefs| prefs["editor"] == "antigravity")
}

fn registry() -> io::Result<PathBuf> {
    Ok(env::home_dir()
        .ok_or_else(|| io::Error::other("missing home directory"))?
        .join(".owlr/antigravity"))
}

pub fn preview(file: &Path, lines: Option<[usize; 2]>, editing: bool) -> io::Result<()> {
    let registry = registry()?;
    let mut message = serde_json::to_vec(&Preview {
        path: file.into(),
        lines,
        editing,
        agent: Agent::detect(None),
    })?;
    message.push(b'\n');
    let parent = file
        .parent()
        .ok_or_else(|| io::Error::other("missing parent directory"))?
        .canonicalize()?;
    for root in parent.ancestors() {
        let directory = listener::entry(&registry, root).with_extension("");
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        let mut delivered = false;
        for path in entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "json"))
        {
            let Ok(mut stream) = listener::connect_at(&path) else {
                continue;
            };
            stream.set_read_timeout(Some(Duration::from_secs(3)))?;
            stream.write_all(&message)?;
            stream.shutdown(Shutdown::Write)?;
            let mut reply = String::new();
            BufReader::new(stream).read_line(&mut reply)?;
            if reply.trim() != "ok" {
                return Err(io::Error::other(format!(
                    "Antigravity preview: {}",
                    reply.trim()
                )));
            }
            delivered = true;
        }
        if delivered {
            return Ok(());
        }
    }
    Err(io::Error::other(
        "No Antigravity Desktop panel connected for this folder. Enable its Last AI Changes MCP server.",
    ))
}

pub fn run(root: &Path) -> io::Result<()> {
    let root = root.canonicalize()?;
    if !root.is_dir() {
        return Err(io::Error::other("expected a workspace directory"));
    }
    let dir = listener::entry(&registry()?, &root).with_extension("");
    let endpoint = listener::register(dir.join(format!("{}.json", std::process::id())))?;
    let shared = Arc::new(Shared {
        activity: Mutex::new(Activity::new(root)),
        changed: Condvar::new(),
    });
    let socket = endpoint.socket.try_clone()?;
    let key = endpoint.key;
    let events = Arc::clone(&shared);
    thread::spawn(move || {
        for mut stream in socket.incoming().flatten() {
            let Ok(bytes) = listener::receive(&mut stream, &key) else {
                continue;
            };
            let result = serde_json::from_slice(&bytes)
                .map_err(io::Error::from)
                .and_then(|event| events.activity.lock().unwrap().accept(event));
            events.changed.notify_all();
            let reply = result
                .err()
                .map_or_else(|| "ok".to_owned(), |e| e.to_string());
            let _ = writeln!(stream, "{reply}");
        }
    });
    panel::serve(shared)
}
