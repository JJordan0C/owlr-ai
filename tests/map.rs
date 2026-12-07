//! Checks `owlr map` against the hand-written ground truth of the map lab
//! (`../owlr-map-lab`, or `OWLR_MAP_LAB`): the baseline structure, then the
//! structural difference of every scenario.
//!
//! The lab is read from its `main` branch through git, so the test neither
//! depends on nor touches what is checked out there. Without the lab the
//! test is skipped.

use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// Sections compared today. Expected keys outside this list (flows,
/// symbols, dependencies) describe what the map does not model yet.
const SECTIONS: &[&str] = &["tables", "columns", "enums", "relations", "routes", "pages", "navigation", "modules"];
const FINDINGS: &[&str] = &["layer-violation", "orphan-page"];

#[test]
fn matches_the_lab_ground_truth() {
    let lab = std::env::var_os("OWLR_MAP_LAB")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../owlr-map-lab"));
    if !lab.join(".git").exists() {
        eprintln!("skipped: no map lab at {}", lab.display());
        return;
    }
    let files = read_branch(&lab, "main");
    let work = std::env::temp_dir().join(format!("owlr-map-lab-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    let shop = work.join("shop");
    for (path, bytes) in &files {
        if let Some(relative) = path.strip_prefix("shop/") {
            write(&shop.join(relative), bytes);
        }
    }

    let mut errors = Vec::new();
    let mut snapshot = work.join("step-00.json");
    map(&shop, &snapshot);
    let actual: Value = serde_json::from_slice(&fs::read(&snapshot).unwrap()).unwrap();
    let expected: Value = serde_json::from_slice(&files["expected/baseline.json"]).unwrap();
    check_model(&expected, &actual, &mut errors);

    let scenarios: BTreeSet<&str> = files
        .keys()
        .filter_map(|p| p.strip_prefix("scenarios/"))
        .filter_map(|p| p.split('/').next())
        .collect();
    for (index, scenario) in scenarios.iter().enumerate() {
        let prefix = format!("scenarios/{scenario}/files/");
        for (path, bytes) in &files {
            if let Some(relative) = path.strip_prefix(&prefix) {
                write(&shop.join(relative), bytes);
            }
        }
        if let Some(deletions) = files.get(&format!("scenarios/{scenario}/delete.txt")) {
            for line in String::from_utf8_lossy(deletions).lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
                let _ = fs::remove_file(shop.join(line.trim()));
            }
        }
        let next = work.join(format!("step-{:02}.json", index + 1));
        map(&shop, &next);
        let output = Command::new(env!("CARGO_BIN_EXE_owlr"))
            .args(["map", "diff"])
            .arg(&snapshot)
            .arg(&next)
            .args(["--format", "json"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let actual: Value = serde_json::from_slice(&output.stdout).unwrap();
        let expected: Value = serde_json::from_slice(&files[&format!("scenarios/{scenario}/expected.json")]).unwrap();
        check_difference(scenario, &expected, &actual, &mut errors);
        snapshot = next;
    }
    fs::remove_dir_all(&work).unwrap();
    assert!(errors.is_empty(), "{} mismatches:\n{}", errors.len(), errors.join("\n"));
}

fn map(root: &Path, out: &Path) {
    let output = Command::new(env!("CARGO_BIN_EXE_owlr")).arg("map").arg(root).arg("--out").arg(out).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

fn check_model(expected: &Value, actual: &Value, errors: &mut Vec<String>) {
    for section in SECTIONS {
        if let Some(expected) = expected.get(section) {
            compare(&format!("baseline {section}"), canonical(section, expected), canonical(section, &actual[section]), errors);
        }
    }
    compare("baseline findings", findings(&expected["findings"]), findings(&actual["findings"]), errors);
}

fn check_difference(scenario: &str, expected: &Value, actual: &Value, errors: &mut Vec<String>) {
    for side in ["added", "removed"] {
        for section in SECTIONS {
            let want = canonical(section, &expected[side][section]);
            let got = canonical(section, &actual[side][section]);
            compare(&format!("{scenario} {side} {section}"), want, got, errors);
        }
    }
    let renames = |value: &Value| -> BTreeSet<String> {
        value["changed"]["renamedColumns"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|r| format!("{}.{} -> {} ({})", text(&r["table"]), text(&r["from"]), text(&r["to"]), text(&r["evidence"])))
            .collect()
    };
    compare(&format!("{scenario} renamed columns"), renames(expected), renames(actual), errors);
    compare(&format!("{scenario} findings"), findings(&expected["findings"]), findings(&actual["added"]["findings"]), errors);
}

/// Each section as a set of comparable lines.
fn canonical(section: &str, value: &Value) -> BTreeSet<String> {
    let mut lines = BTreeSet::new();
    match value {
        Value::Object(map) => {
            for (key, items) in map {
                // A model table is `{ columns: [{ name, type }] }`, an expected one a list of names.
                let items: Vec<String> = match items.get("columns") {
                    Some(columns) => columns.as_array().into_iter().flatten().map(|c| text(&c["name"])).collect(),
                    None => items.as_array().into_iter().flatten().map(text).collect(),
                };
                // Columns keep their order; dependencies do not have one.
                if matches!(section, "modules") {
                    let items: BTreeSet<String> = items.into_iter().collect();
                    lines.insert(format!("{key}: {}", items.into_iter().collect::<Vec<_>>().join(", ")));
                } else {
                    lines.insert(format!("{key}: {}", items.join(", ")));
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                lines.insert(match section {
                    "routes" => format!("{} {} {}", text(&item["method"]), text(&item["path"]), text(&item["handler"])),
                    "pages" => format!("{} {}", text(&item["path"]), text(&item["file"])),
                    "navigation" => format!("{} -> {}", text(&item["from"]), text(&item["to"])),
                    "relations" => format!("{} -> {} {}", text(&item["from"]), text(&item["to"]), text(&item["onDelete"])),
                    _ => item.to_string(),
                });
            }
        }
        _ => {}
    }
    lines
}

fn findings(value: &Value) -> BTreeSet<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| FINDINGS.contains(&f["kind"].as_str().unwrap_or("")))
        .map(|f| format!("{} {}", text(&f["kind"]), text(&f["subject"])))
        .collect()
}

fn compare(label: &str, expected: BTreeSet<String>, actual: BTreeSet<String>, errors: &mut Vec<String>) {
    for missing in expected.difference(&actual) {
        errors.push(format!("{label}: missing   {missing}"));
    }
    for extra in actual.difference(&expected) {
        errors.push(format!("{label}: unexpected {extra}"));
    }
}

fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

/// Every file of `branch`, read with one `git cat-file --batch`.
fn read_branch(repo: &Path, branch: &str) -> BTreeMap<String, Vec<u8>> {
    let list = Command::new("git").arg("-C").arg(repo).args(["ls-tree", "-r", "--name-only", branch]).output().unwrap();
    assert!(list.status.success(), "git ls-tree failed");
    let paths: Vec<String> = String::from_utf8(list.stdout).unwrap().lines().map(str::to_string).collect();
    let mut child = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let requests: String = paths.iter().map(|p| format!("{branch}:{p}\n")).collect();
    let writer = std::thread::spawn(move || stdin.write_all(requests.as_bytes()).unwrap());
    let mut output = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut output).unwrap();
    writer.join().unwrap();
    assert!(child.wait().unwrap().success());

    let mut files = BTreeMap::new();
    let mut rest = output.as_slice();
    for path in paths {
        let header_end = rest.iter().position(|b| *b == b'\n').unwrap();
        let header = String::from_utf8_lossy(&rest[..header_end]).to_string();
        let size: usize = header.rsplit(' ').next().unwrap().parse().unwrap();
        let body = &rest[header_end + 1..header_end + 1 + size];
        files.insert(path, body.to_vec());
        rest = &rest[header_end + 1 + size + 1..];
    }
    files
}
