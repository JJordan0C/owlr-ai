use std::process::{Command, Stdio};

fn run_help(temp_dir: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_owlr"))
        .args(args)
        .current_dir(temp_dir)
        .env("HOME", temp_dir)
        .env("USERPROFILE", temp_dir)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        output.status.success(),
        "args={args:?} failed with status={:?}\nstdout:\n{stdout}\nstderr:\n{stderr}",
        output.status.code()
    );
    assert!(
        stderr.is_empty(),
        "args={args:?} wrote unexpected stderr:\n{stderr}"
    );
    stdout
}

#[test]
fn top_level_and_every_public_command_support_both_help_flags() {
    let temp = tempfile::tempdir().unwrap();

    for flag in ["-h", "--help"] {
        let out = run_help(temp.path(), &[flag]);
        assert!(out.contains("Getting started"), "flag={flag}\n{out}");
        assert!(out.contains("Workspace"), "flag={flag}\n{out}");
        assert!(out.contains("Editor integrations"), "flag={flag}\n{out}");
        assert!(out.contains("map diff"), "flag={flag}\n{out}");
    }

    let cases: &[(&[&str], &str, Option<&str>)] = &[
        (&["init"], "init [--all]", None),
        (&["status"], "Check agent setup and the current workspace", None),
        (&["agents"], "agents --json", None),
        (&["watch"], "watch terminal|vscode on|off", None),
        (&["setup"], "setup --agent codex|claude-code|antigravity", None),
        (&["hooks"], "hooks --agent claude-code|gemini|antigravity --json", None),
        (&["read"], "read FILE [FIRST LAST]", None),
        (&["preview"], "preview FILE [FIRST LAST]", None),
        (&["live"], "live [--events]", None),
        (&["selection"], "Print the current VS Code selection as JSON", None),
        (&["run"], "run [--agent codex|claude-code]", None),
        (&["map"], "map [ROOT] [--format json|mermaid]", Some("OLD.json NEW.json")),
        (
            &["map", "diff"],
            "map diff OLD.json NEW.json [--format text|json]",
            Some("--view all|architecture|data|pages"),
        ),
        (&["listen"], "Start the listener for this folder", None),
        (&["hook"], "hook [--agent NAME] [--editor]", None),
        (&["antigravity"], "antigravity [WORKSPACE]", None),
    ];

    for &(cmd, expected, excluded) in cases {
        for flag in ["-h", "--help"] {
            let mut args = cmd.to_vec();
            args.push(flag);
            let out = run_help(temp.path(), &args);
            assert!(
                out.contains(expected),
                "args={args:?} missing {expected:?}:\n{out}"
            );
            if let Some(forbidden) = excluded {
                assert!(
                    !out.contains(forbidden),
                    "args={args:?} unexpectedly contained {forbidden:?}:\n{out}"
                );
            }
        }
    }
}
