use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn owlr(root: &Path, args: &[&str]) -> Output {
    let bin = root.join("test-bin");
    fs::create_dir_all(&bin).unwrap();
    for name in ["claude", "codex"] {
        let exe = bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        if !exe.exists() {
            fs::copy(env!("CARGO_BIN_EXE_owlr"), exe).unwrap();
        }
    }
    Command::new(env!("CARGO_BIN_EXE_owlr"))
        .args(args)
        .current_dir(root)
        .env("CLAUDE_CONFIG_DIR", root.join("claude"))
        .env("CODEX_HOME", root.join("codex"))
        .env("PATH", &bin)
        .output()
        .unwrap()
}

#[test]
fn init_merges_both_user_configs_and_is_repeatable() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let claude = root.join("claude/settings.json");
    let codex = root.join("codex/hooks.json");
    fs::create_dir(root.join("claude")).unwrap();
    let custom = json!({"matcher":"Write", "hooks":[{"type":"command","command":"custom"}]});
    let original = json!({"permissions":{"allow":["Read"]},"hooks":{"PostToolUse":[custom]}});
    fs::write(&claude, original.to_string()).unwrap();

    let result = owlr(root, &["init", "--all"]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let configs = [fs::read(&claude).unwrap(), fs::read(&codex).unwrap()];
    for (bytes, agent, matcher) in [
        (&configs[0], "claude-code", "^(Edit|Write)$"),
        (&configs[1], "codex", "^apply_patch$"),
    ] {
        let config: Value = serde_json::from_slice(bytes).unwrap();
        let hooks = &config["hooks"];
        assert_eq!(hooks.as_object().unwrap().len(), 5);
        for (event, groups) in hooks.as_object().unwrap() {
            let group = groups.as_array().unwrap().last().unwrap();
            let command = group["hooks"][0]["command"].as_str().unwrap();
            assert!(command.ends_with(&format!(" hook --agent {agent} --editor")));
            assert_eq!(
                group.get("matcher").and_then(Value::as_str),
                (event == "PostToolUse").then_some(matcher)
            );
        }
        if agent == "claude-code" {
            assert_eq!(config["permissions"], original["permissions"]);
            assert_eq!(hooks["PostToolUse"][0], custom);
        }
    }
    assert!(owlr(root, &["init", "--all"]).status.success());
    assert_eq!(fs::read(claude).unwrap(), configs[0]);
    assert_eq!(fs::read(codex).unwrap(), configs[1]);
}

#[test]
fn scoped_setup_preserves_invalid_settings_and_reports_failure() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let claude = root.join("claude/settings.json");
    fs::create_dir(root.join("claude")).unwrap();
    for original in ["{unfinished", r#"{"hooks":{"PostToolUse":{}}}"#] {
        fs::write(&claude, original).unwrap();
        let result = owlr(root, &["setup", "--agent", "claude-code"]);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("settings.json"));
        assert_eq!(fs::read_to_string(&claude).unwrap(), original);
        assert!(!root.join("codex").exists());
    }
    fs::write(&claude, "{}").unwrap();
    assert!(
        owlr(root, &["setup", "--agent", "claude-code"])
            .status
            .success()
    );
    assert!(!root.join("codex").exists());
}

#[test]
fn status_is_read_only_and_reflects_hook_coverage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let before = owlr(root, &["status"]);
    assert!(before.status.success());
    assert!(String::from_utf8_lossy(&before.stdout).contains("Not installed"));
    assert!(!root.join("claude").exists() && !root.join("codex").exists());
    assert!(owlr(root, &["init", "--all"]).status.success());
    let path = root.join("codex/hooks.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    config["hooks"]
        .as_object_mut()
        .unwrap()
        .remove("SubagentStop");
    fs::write(&path, config.to_string()).unwrap();
    let after = owlr(root, &["status"]);
    let text = String::from_utf8(after.stdout).unwrap();
    assert!(after.status.success() && text.contains("Setup needed") && text.contains("Configured"));
    assert_eq!(fs::read_to_string(path).unwrap(), config.to_string());
}

#[test]
fn setup_migrates_packaged_skills_and_preserves_user_edits() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let skill = include_str!("../skills/owlr-ai/SKILL.md");
    for (agent, old) in [
        (
            "claude",
            skill.replacen("name: owlr-ai", "name: owlr-workspace", 1),
        ),
        ("codex", "custom instructions".to_string()),
    ] {
        let legacy = root.join(agent).join("skills/owlr-workspace");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("SKILL.md"), old).unwrap();
    }
    let installed = owlr(root, &["init", "--all"]);
    assert!(installed.status.success());
    assert!(!String::from_utf8_lossy(&installed.stdout).contains("Migrated from"));
    assert!(!root.join("claude/skills/owlr-workspace").exists());
    assert_eq!(
        fs::read_to_string(root.join("codex/skills/owlr-workspace/SKILL.md")).unwrap(),
        "custom instructions"
    );
    let dest = root.join("claude/skills/owlr-ai/SKILL.md");
    assert_eq!(fs::read_to_string(&dest).unwrap(), skill);
    assert!(owlr(root, &["init", "--all"]).status.success());
    fs::write(&dest, "my instructions").unwrap();
    assert!(
        !owlr(root, &["setup", "--agent", "claude-code"])
            .status
            .success()
    );
    assert_eq!(fs::read_to_string(dest).unwrap(), "my instructions");
}

#[test]
fn init_requires_selection_when_input_is_redirected() {
    let temp = tempfile::tempdir().unwrap();
    let result = owlr(temp.path(), &["init"]);
    assert!(!result.status.success());
    assert!(!temp.path().join("codex").exists());
    assert!(!temp.path().join("claude").exists());
}
