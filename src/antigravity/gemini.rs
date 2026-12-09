use crate::listener::{self, Editor};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    net::{Shutdown, TcpStream},
    path::{Component, Path, PathBuf},
    time::Duration,
};

pub(crate) const PREFIX: &[u8] = b"GEMINI ";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Read,
    Before,
    After,
    Failed,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Event {
    pub phase: Phase,
    pub path: PathBuf,
    pub conversation: String,
    pub call: String,
    pub lines: Option<[usize; 2]>,
}

// Deserialize only routing metadata. Tool arguments can also contain the entire
// replacement text and the envelope can contain the user's last prompt.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hook {
    hook_event_name: String,
    #[serde(default)]
    model_name: String,
    conversation_id: String,
    workspace_paths: Vec<PathBuf>,
    cwd: PathBuf,
    tool_call: ToolCall,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
struct ToolCall {
    id: String,
    name: String,
    args: Arguments,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Arguments {
    path: Option<PathBuf>,
    start_line: Option<usize>,
    end_line: Option<usize>,
}

// A pre-write hook may precede the creation of the file and its parents.
fn resolve_target(path: &Path) -> Option<PathBuf> {
    for ancestor in path.ancestors() {
        match ancestor.canonicalize() {
            Ok(base) => {
                let suffix = path.strip_prefix(ancestor).ok()?;
                if suffix.components().any(|c| c == Component::ParentDir) {
                    return None;
                }
                return Some(if suffix.as_os_str().is_empty() {
                    base
                } else {
                    base.join(suffix)
                });
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        }
    }
    None
}

impl Hook {
    fn forward(self) -> Option<()> {
        if !self.model_name.to_ascii_lowercase().starts_with("gemini")
            || self.conversation_id.is_empty()
            || self.tool_call.id.is_empty()
        {
            return None;
        }
        let failed = self.error.is_some_and(|s| !s.is_empty());
        let phase = match (self.hook_event_name.as_str(), self.tool_call.name.as_str()) {
            ("PostToolUse", "read_file") if !failed => Phase::Read,
            ("PreToolUse", "write_file" | "edit_file") => Phase::Before,
            ("PostToolUse", "write_file" | "edit_file") if failed => Phase::Failed,
            ("PostToolUse", "write_file" | "edit_file") => Phase::After,
            _ => return None,
        };
        let args = self.tool_call.args;
        let path = resolve_target(&self.cwd.join(args.path?))?;
        let root = self
            .workspace_paths
            .iter()
            .filter(|root| root.is_absolute())
            .filter_map(|root| root.canonicalize().ok())
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.components().count())?;
        let lines = match (args.start_line, args.end_line) {
            (start, Some(end)) if end >= start.unwrap_or(1).max(1) => {
                Some([start.unwrap_or(1).max(1), end])
            }
            (Some(start), None) if start > 0 => Some([start, start]),
            _ => None,
        };
        let mut event = Event {
            phase,
            path,
            conversation: self.conversation_id,
            call: self.tool_call.id,
            lines,
        };
        let mut delivered = false;
        for editor in [Editor::Antigravity, Editor::VsCode] {
            let Ok(stream) = editor.connect(&root) else {
                continue;
            };
            if matches!(event.phase, Phase::Read) {
                listener::send_frame(
                    stream,
                    &serde_json::json!({
                        "version": 1, "kind": "preview", "reason": "read", "agent": "gemini",
                        "session_id": event.conversation, "path": event.path, "lines": event.lines
                    }),
                );
                break;
            }
            // Both IDEs capture the preimage, but only one plays the edit.
            if delivered {
                event.phase = Phase::Failed;
                let _ = send_editor(stream, &event);
                event.phase = Phase::After;
            } else {
                // A lost acknowledgement could mean playback has already started.
                let reply = send_editor(stream, &event);
                delivered = matches!(event.phase, Phase::After) && !matches!(reply, Ok(false));
            }
        }
        super::send(std::iter::once(root.as_path()), &event).ok()
    }
}

fn send_editor(mut stream: TcpStream, event: &Event) -> io::Result<bool> {
    let mut frame = PREFIX.to_vec();
    serde_json::to_writer(&mut frame, event)?;
    frame.push(b'\n');
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.write_all(&frame)?;
    stream.shutdown(Shutdown::Write)?;
    let mut ack = String::new();
    stream.take(8).read_to_string(&mut ack)?;
    Ok(ack == "ok\n")
}

pub(crate) struct EditorSnapshots(super::activity::Activity);

impl EditorSnapshots {
    pub fn new(root: PathBuf) -> Self {
        Self(super::activity::Activity::new(vec![root]))
    }

    pub fn receive(&mut self, bytes: &[u8]) -> io::Result<Option<serde_json::Value>> {
        let event: Event = serde_json::from_slice(bytes)?;
        if matches!(event.phase, Phase::After) && !self.0.has_snapshot(&event) {
            return Err(io::Error::other("missing pre-edit snapshot"));
        }
        let session = event.conversation.clone();
        let path = event.path.clone();
        let edit = self.0.gemini(event)?;
        Ok(edit.map(|snapshot| {
            serde_json::json!({
                "version":1, "kind":"snapshotEdit", "agent":"gemini", "session_id":session,
                "path":path, "before":snapshot["before"], "text":snapshot["text"]
            })
        }))
    }
}

pub(crate) fn hook() {
    let input = serde_json::from_reader::<_, Hook>(io::stdin().lock());
    let pre = input
        .as_ref()
        .is_ok_and(|h| h.hook_event_name == "PreToolUse");
    if let Ok(hook) = input {
        hook.forward();
    }
    // "allow" continues the normal permission checks even when no panel is open.
    println!("{}", if pre { r#"{"decision":"allow"}"# } else { "{}" });
}
