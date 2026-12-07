use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

pub(super) fn install(path: &Path, agent: &str, edit_matcher: &str) -> io::Result<bool> {
    // Keep symlinked dotfiles linked to their original configuration.
    let target = match fs::symlink_metadata(path) {
        Ok(_) => fs::canonicalize(path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => path.to_owned(),
        Err(e) => return Err(e),
    };
    let parent = target.parent().unwrap();
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(parent.join(".owlr-setup.lock"))?;
    lock.lock()?;
    let original = read_optional(&target)?;
    let mut config = parse(original.as_deref())?;
    if !merge(&mut config, agent, edit_matcher)? {
        return Ok(false);
    }
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut file, &config)?;
    writeln!(file)?;
    if original.is_some() {
        file.as_file()
            .set_permissions(fs::metadata(&target)?.permissions())?;
    }
    file.as_file().sync_all()?;
    if read_optional(&target)? != original {
        return Err(io::Error::other(
            "configuration changed during setup; retry",
        ));
    }
    file.persist(&target)?;
    Ok(true)
}

fn parse(bytes: Option<&[u8]>) -> io::Result<Value> {
    match bytes {
        Some(bytes) => Ok(serde_json::from_slice(
            bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
        )?),
        None => Ok(json!({})),
    }
}

pub(super) fn inspect(path: &Path, agent: &str, matcher: &str) -> io::Result<(&'static str, bool)> {
    let Some(bytes) = read_optional(path)? else {
        return Ok(("Not configured", false));
    };
    let mut config = parse(Some(&bytes))?;
    if agent == "claude-code" && config["disableAllHooks"] == true {
        return Ok(("Disabled in user settings", false));
    }
    // Apply the same coverage check as init to an in-memory copy only.
    if merge(&mut config, agent, matcher)? {
        Ok(("Setup needed", false))
    } else {
        Ok(("Configured", true))
    }
}

fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn merge(config: &mut Value, agent: &str, edit_matcher: &str) -> io::Result<bool> {
    let invalid =
        |field: &str| io::Error::new(io::ErrorKind::InvalidData, format!("invalid {field}"));
    let config = config
        .as_object_mut()
        .ok_or_else(|| invalid("settings object"))?;
    let hooks = config
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| invalid("hooks object"))?;
    let handler = hook_handler(agent)?;
    let legacy = format!("owlr hook --agent {agent} --editor");
    let mut changed = false;
    for event in [
        "SessionStart",
        "SessionEnd",
        "SubagentStart",
        "SubagentStop",
        "PostToolUse",
    ] {
        let matcher = (event == "PostToolUse").then_some(edit_matcher);
        let groups = hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| invalid(event))?;
        if groups.iter().any(|group| {
            let pattern = group.get("matcher").and_then(Value::as_str);
            (pattern == matcher || matches!(pattern, None | Some("" | "*")))
                && group["hooks"].as_array().is_some_and(|handlers| {
                    handlers.iter().any(|h| {
                        h["type"] == "command"
                            && (h["command"] == handler["command"] || h["command"] == legacy)
                    })
                })
        }) {
            continue;
        }
        let mut group = json!({"hooks": [&handler]});
        if let Some(pattern) = matcher {
            group["matcher"] = json!(pattern);
        }
        groups.push(group);
        changed = true;
    }
    Ok(changed)
}

fn hook_handler(agent: &str) -> io::Result<Value> {
    // A global hook runs from the project directory. Invoke the installed
    // binary directly so a same-named executable in a project cannot shadow it.
    let exe = std::env::current_exe()?;
    let exe = exe
        .to_str()
        .ok_or_else(|| io::Error::other("non-UTF-8 executable path"))?;
    #[cfg(windows)]
    let exe = exe.strip_prefix(r"\\?\").unwrap_or(exe).replace('\\', "/");
    let mut handler = json!({"type": "command", "timeout": 3});
    let program = if exe
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "/:._-".contains(c))
    {
        exe.to_string()
    } else if cfg!(windows) && agent == "claude-code" {
        handler["shell"] = json!("powershell");
        format!("& '{}'", exe.replace('\'', "''"))
    } else if cfg!(windows) {
        // Codex's default Windows hook shell is cmd.exe. Quoting protects
        // spaces and metacharacters, but cmd expands percent variables even
        // inside quotes.
        if exe.contains(['%', '!', '\r', '\n']) {
            return Err(io::Error::other(
                "Codex cannot safely quote this executable path for cmd.exe",
            ));
        }
        format!("\"{exe}\"")
    } else {
        format!("'{}'", exe.replace('\'', "'\\''"))
    };
    handler["command"] = json!(format!("{program} hook --agent {agent} --editor"));
    Ok(handler)
}
