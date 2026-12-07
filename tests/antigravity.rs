use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdout, Command, Stdio},
};

const CLI: &str = env!("CARGO_BIN_EXE_owlr");

fn request(
    host: &mut Child,
    output: &mut BufReader<ChildStdout>,
    method: &str,
    params: Value,
) -> Value {
    let pipe = host.stdin.as_mut().unwrap();
    writeln!(
        pipe,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
    )
    .unwrap();
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert!(response["error"].is_null(), "{response}");
    response["result"].clone()
}

#[test]
fn desktop_panel_delivers_read_ranges_and_a_real_before_after_change() {
    let root = env::temp_dir().join(format!("owlr-panel-test-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let file = root.join("example.txt");
    fs::write(&file, "first\nsecond\n").unwrap();
    let mut host = Command::new(CLI)
        .arg("antigravity")
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    let init = request(
        &mut host,
        &mut output,
        "initialize",
        json!({"protocolVersion":"2025-11-25"}),
    );
    assert!(init["capabilities"]["resources"].is_object());
    let tools = request(&mut host, &mut output, "tools/list", json!({}));
    let resource = &tools["tools"][0]["_meta"]["ui"]["resourceUri"];
    let panel = request(
        &mut host,
        &mut output,
        "resources/read",
        json!({"uri":resource}),
    );
    assert_eq!(
        panel["contents"][0]["mimeType"],
        "text/html;profile=mcp-app"
    );
    let run = |cmd: &str| {
        let result = Command::new(CLI)
            .args([cmd, "example.txt", "2", "2"])
            .current_dir(&root)
            .env("OWLR_EDITOR", "antigravity")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        result
    };
    let mut next = |after| {
        request(
            &mut host,
            &mut output,
            "tools/call",
            json!({"name":"next_activity","arguments":{"after":after}}),
        )["_meta"]["activity"]
            .clone()
    };
    assert_eq!(
        String::from_utf8(run("read").stdout).unwrap().trim(),
        "2:second"
    );
    let read = next(0);
    assert_eq!(read["lines"], json!([2, 2]));
    assert_eq!(read["kind"], "read");
    run("preview");
    fs::write(&file, "first\nupdated\n").unwrap();
    assert_eq!(next(1)["kind"], "preview");
    let edit = next(2);
    assert_eq!(edit["path"], "example.txt");
    assert_eq!(edit["before"], "first\nsecond\n");
    assert_eq!(edit["text"], "first\nupdated\n");
    assert!(next(3).is_null());
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
    fs::remove_file(file).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn waiting_panel_request_returns_on_activity_or_timeout() {
    let root = env::temp_dir().join(format!("owlr-panel-wait-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let file = root.join("example.txt");
    fs::write(&file, "one\ntwo\n").unwrap();
    let mut host = Command::new(CLI)
        .arg("antigravity")
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    request(&mut host, &mut output, "initialize", json!({}));
    let started = std::time::Instant::now();
    let idle = request(
        &mut host,
        &mut output,
        "tools/call",
        json!({"name":"next_activity","arguments":{"after":0,"wait":300}}),
    );
    assert!(idle["_meta"]["activity"].is_null());
    assert!(started.elapsed() >= std::time::Duration::from_millis(250));
    // The held request is answered as soon as a read arrives.
    writeln!(
        host.stdin.as_mut().unwrap(),
        "{}",
        json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"next_activity","arguments":{"after":0,"wait":6000}}})
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(200));
    let started = std::time::Instant::now();
    let read = Command::new(CLI)
        .args(["read", "example.txt", "1", "1"])
        .current_dir(&root)
        .env("OWLR_EDITOR", "antigravity")
        .output()
        .unwrap();
    assert!(read.status.success());
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], 7);
    assert_eq!(response["result"]["_meta"]["activity"]["kind"], "read");
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    // An edit to a previewed file is noticed by the waiting request.
    let preview = Command::new(CLI)
        .args(["preview", "example.txt"])
        .current_dir(&root)
        .env("OWLR_EDITOR", "antigravity")
        .output()
        .unwrap();
    assert!(preview.status.success());
    writeln!(
        host.stdin.as_mut().unwrap(),
        "{}",
        json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"next_activity","arguments":{"after":2,"wait":6000}}})
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(200));
    fs::write(&file, "one\nTWO\n").unwrap();
    line.clear();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], 8);
    assert_eq!(response["result"]["_meta"]["activity"]["kind"], "edit");
    assert_eq!(
        response["result"]["_meta"]["activity"]["text"],
        "one\nTWO\n"
    );
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
    fs::remove_file(file).unwrap();
    fs::remove_dir(root).unwrap();
}
