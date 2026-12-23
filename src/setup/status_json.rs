//! Machine-readable read-only status report (`owlr status --json`).
//! Excludes absolute paths, credentials, listener addresses, hook commands,
//! and prompt data.

use super::{antigravity, discovery, hooks, live, panel, settings_dir, skill};
use crate::{listener::Editor, watch::Watch};
use serde_json::{Value, json};
use std::{env, process::ExitCode};

pub(super) fn run() -> ExitCode {
    let mut had_error = false;

    let watch_state = |w: Watch, had_error: &mut bool| match w.enabled() {
        Ok(enabled) => json!({ "state": "ok", "enabled": enabled }),
        Err(_) => {
            *had_error = true;
            json!({ "state": "error", "enabled": Value::Null })
        }
    };
    let terminal_watch = watch_state(Watch::Terminal, &mut had_error);
    let vscode_watch = watch_state(Watch::VsCode, &mut had_error);

    let (vscode_editor, antigravity_editor) = match env::current_dir().and_then(|d| d.canonicalize())
    {
        Ok(dir) => {
            let mut check = |editor: Editor| {
                let mut saw_error = false;
                for p in dir.ancestors() {
                    match editor.probe(p) {
                        Ok(true) => return json!({ "state": "ok", "connected": true }),
                        Ok(false) => {}
                        Err(_) => saw_error = true,
                    }
                }
                if saw_error {
                    had_error = true;
                    json!({ "state": "error", "connected": Value::Null })
                } else {
                    json!({ "state": "ok", "connected": false })
                }
            };
            (check(Editor::VsCode), check(Editor::Antigravity))
        }
        Err(_) => {
            had_error = true;
            let err = json!({ "state": "error", "connected": Value::Null });
            (err.clone(), err)
        }
    };

    let claude = inspect_standard_agent(
        "claude-code",
        "CLAUDE_CONFIG_DIR",
        ".claude",
        "settings.json",
        hooks::CLAUDE_TOOLS,
        true,
        &mut had_error,
    );
    let codex = inspect_standard_agent(
        "codex",
        "CODEX_HOME",
        ".codex",
        "hooks.json",
        "^apply_patch$",
        false,
        &mut had_error,
    );
    let gemini = inspect_gemini(&mut had_error);
    let antigravity = inspect_antigravity(&mut had_error);

    let report = json!({
        "version": 1,
        "watch": {
            "terminal": terminal_watch,
            "vscode": vscode_watch,
        },
        "editors": {
            "vscode": vscode_editor,
            "antigravity": antigravity_editor,
        },
        "agents": {
            "claude-code": claude,
            "codex": codex,
            "gemini": gemini,
            "antigravity": antigravity,
        },
        "ide": {
            "antigravity": {
                "installed": discovery::IDE.discover().is_some(),
            }
        }
    });

    println!("{report}");
    if had_error {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

fn agent_installed(id: &str) -> bool {
    discovery::AGENTS
        .into_iter()
        .chain([discovery::GEMINI])
        .find(|a| a.id == id)
        .is_some_and(|a| a.discover().is_some())
}

fn inspect_standard_agent(
    agent: &str,
    variable: &str,
    fallback: &str,
    filename: &str,
    matcher: &str,
    include_live: bool,
    had_error: &mut bool,
) -> Value {
    let installed = agent_installed(agent);
    let Ok(config) = settings_dir(variable, fallback) else {
        *had_error = true;
        let err = json!({ "state": "error", "configured": Value::Null, "status": "unavailable" });
        return if include_live {
            json!({
                "installed": installed,
                "hooks": err,
                "livePlugin": err,
                "skill": err,
            })
        } else {
            json!({
                "installed": installed,
                "hooks": err,
                "skill": err,
            })
        };
    };

    let settings = config.join(filename);
    let skills = config.join("skills");

    let hooks_val = match hooks::inspect(&settings, agent, matcher) {
        Ok((label, ready)) => json!({
            "state": "ok",
            "configured": ready,
            "status": normalize_status(label),
        }),
        Err(_) => {
            *had_error = true;
            json!({ "state": "error", "configured": Value::Null, "status": "error" })
        }
    };

    let skill_val = match skill::inspect(&skills) {
        Ok((label, ready)) => json!({
            "state": "ok",
            "configured": ready,
            "status": normalize_status(label),
        }),
        Err(_) => {
            *had_error = true;
            json!({ "state": "error", "configured": Value::Null, "status": "error" })
        }
    };

    if include_live {
        let live_val = match live::inspect(&skills) {
            Ok(state) => {
                use live::State;
                let (status, ready) = match state {
                    State::Missing => ("missing", false),
                    State::Outdated => ("outdated", false),
                    State::Current => ("installed", true),
                    State::Custom => ("custom", true),
                };
                json!({ "state": "ok", "configured": ready, "status": status })
            }
            Err(_) => {
                *had_error = true;
                json!({ "state": "error", "configured": Value::Null, "status": "error" })
            }
        };
        json!({
            "installed": installed,
            "hooks": hooks_val,
            "livePlugin": live_val,
            "skill": skill_val,
        })
    } else {
        json!({
            "installed": installed,
            "hooks": hooks_val,
            "skill": skill_val,
        })
    }
}

fn inspect_gemini(had_error: &mut bool) -> Value {
    let installed = agent_installed(discovery::GEMINI.id);
    match panel::gemini_health() {
        Ok(health) => {
            let ready = health.active == health.total;
            let status = if ready {
                "configured"
            } else if !health.exists {
                "not_configured"
            } else {
                match health.action {
                    Some("global") => "disabled",
                    Some("review") => "needs_review",
                    _ => "setup_needed",
                }
            };
            json!({
                "installed": installed,
                "settings": { "state": "ok", "exists": health.exists },
                "hooks": {
                    "state": "ok",
                    "configured": ready,
                    "active": health.active,
                    "total": health.total,
                    "status": status,
                }
            })
        }
        Err(_) => {
            *had_error = true;
            let settings = match panel::gemini_path().and_then(|p| p.try_exists()) {
                Ok(exists) => json!({ "state": "ok", "exists": exists }),
                Err(_) => json!({ "state": "error", "exists": Value::Null }),
            };
            json!({
                "installed": installed,
                "settings": settings,
                "hooks": {
                    "state": "error",
                    "configured": Value::Null,
                    "active": Value::Null,
                    "total": Value::Null,
                    "status": "error",
                }
            })
        }
    }
}

fn inspect_antigravity(had_error: &mut bool) -> Value {
    let installed = discovery::DESKTOP.discover().is_some();
    let (mcp, hooks) = antigravity::inspect_json(had_error);
    json!({
        "installed": installed,
        "mcpServer": mcp,
        "hooks": hooks,
    })
}

fn normalize_status(label: &str) -> &'static str {
    match label {
        "Configured" | "Installed" | "Already configured" | "Already installed" => "configured",
        "Locally modified" => "custom",
        "Update available" => "outdated",
        "Setup needed" => "setup_needed",
        "Disabled in user settings" | "Hooks disabled" => "disabled",
        "Not configured" | "Not installed" => "not_configured",
        _ => "other",
    }
}
