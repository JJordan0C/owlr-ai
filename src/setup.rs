mod discovery;
mod hooks;
mod skill;
pub mod wizard;

use crate::ui;
use std::{env, fs, io, process::ExitCode};

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Install,
    Inspect,
}

pub fn report(agents: &[&str], mode: Mode) -> ExitCode {
    let inspect = mode == Mode::Inspect;
    ui::title(if inspect { "Status" } else { "Agent setup" });
    report_agents(agents, mode)
}

fn report_agents(agents: &[&str], mode: Mode) -> ExitCode {
    let inspect = mode == Mode::Inspect;
    if inspect {
        ui::section("User settings");
        for watch in [crate::watch::Watch::Terminal, crate::watch::Watch::VsCode] {
            if let Err(error) = watch.report() {
                ui::error(&error.to_string());
                return ExitCode::FAILURE;
            }
        }
        ui::section("Workspace");
        match env::current_dir() {
            Ok(dir) => {
                ui::note(&format!("  {}", dir.display()));
                let connected = crate::listener::connect(&dir).is_ok();
                ui::row(
                    "VS Code bridge",
                    if connected {
                        "Connected"
                    } else {
                        "Not connected"
                    },
                    connected,
                );
            }
            Err(error) => {
                ui::error(&error.to_string());
                return ExitCode::FAILURE;
            }
        }
    }
    let mut success = true;
    for &agent in agents {
        if let Err(error) = agent_report(agent, mode) {
            ui::error(&error.to_string());
            success = false;
        }
    }
    if !inspect && success {
        ui::section("Next steps");
        ui::note("  Open a new agent session to load owlr-ai.");
        if agents.contains(&"codex") {
            ui::note("  Review new Codex hooks in /hooks or Settings > Hooks.");
        }
    }
    if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn agent_report(agent: &str, mode: Mode) -> io::Result<()> {
    let (variable, fallback, filename, matcher) = match agent {
        "codex" => ("CODEX_HOME", ".codex", "hooks.json", "^apply_patch$"),
        "claude-code" => (
            "CLAUDE_CONFIG_DIR",
            ".claude",
            "settings.json",
            "^(Edit|Write)$",
        ),
        _ => return Err(io::Error::other("expected codex or claude-code")),
    };
    let config = env::var_os(variable)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| env::home_dir().map(|dir| dir.join(fallback)))
        .ok_or_else(|| io::Error::other("missing agent configuration directory"))?;
    ui::section(if agent == "codex" {
        "Codex"
    } else {
        "Claude Code"
    });
    let settings = config.join(filename);
    let skills = config.join("skills");
    let result = if mode == Mode::Inspect {
        hooks::inspect(&settings, agent, matcher)
    } else {
        fs::create_dir_all(&config)?;
        hooks::install(&settings, agent, matcher).map(|changed| {
            (
                if changed {
                    "Installed"
                } else {
                    "Already configured"
                },
                true,
            )
        })
    };
    // Report skill health even if the hook file cannot be inspected.
    let hook_error = match result {
        Ok((label, ready)) => {
            ui::row("Global hooks", label, ready);
            None
        }
        Err(e) => {
            ui::row("Global hooks", "Error", false);
            Some(io::Error::new(
                e.kind(),
                format!("{}: {e}", settings.display()),
            ))
        }
    };
    if mode == Mode::Inspect || hook_error.is_none() {
        let (label, ready) = if mode == Mode::Inspect {
            skill::inspect(&skills)?
        } else {
            skill::install(&skills)?
        };
        ui::row("owlr-ai skill", label, ready);
    }
    if let Some(error) = hook_error {
        return Err(error);
    }
    Ok(())
}
