use std::{collections::BTreeMap, sync::LazyLock};

use regex_lite::Regex;

use super::{HTTP_METHODS, Route, join};

static IMPORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^from[ \t]+fastapi[ \t]+import[ \t]+([^\r\n#]+)").unwrap());
static BINDING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^([A-Za-z_]\w*)[ \t]*=[ \t]*([A-Za-z_]\w*)[ \t]*\(([^\r\n]*)\)").unwrap()
});
static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bprefix[ \t]*=[ \t]*(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')[ \t]*(?:,|$)"#).unwrap()
});
static DECORATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^@([A-Za-z_]\w*)\.([a-z]+)[ \t]*\([ \t]*(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')[ \t]*(?:,|\))"#,
    )
    .unwrap()
});
static FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(").unwrap());

/// A line-oriented scanner for top-level route decorators on directly
/// imported FastAPI/APIRouter instances. No Python execution or imports.
pub fn scan(file: &str, text: &str) -> Vec<Route> {
    if !text.contains("fastapi") {
        return Vec::new();
    }

    let mut triple = None;
    let text = text
        .lines()
        .filter(|line| {
            let in_multiline = triple.is_some();
            advance_string_state(line, &mut triple);
            !in_multiline
        })
        .collect::<Vec<_>>()
        .join("\n");

    let mut constructors = BTreeMap::new();
    for import in IMPORT.captures_iter(&text) {
        for entry in import[1].split(',') {
            let words: Vec<_> = entry.split_whitespace().collect();
            match words.as_slice() {
                [name @ ("FastAPI" | "APIRouter")] => {
                    constructors.insert((*name).to_owned(), *name == "APIRouter");
                }
                [name @ ("FastAPI" | "APIRouter"), "as", alias] => {
                    constructors.insert((*alias).to_owned(), *name == "APIRouter");
                }
                _ => {}
            }
        }
    }
    if constructors.is_empty() {
        return Vec::new();
    }

    let mut apps = BTreeMap::new();
    for binding in BINDING.captures_iter(&text) {
        let Some(router) = constructors.get(&binding[2]) else {
            continue;
        };
        let args = &binding[3];
        let base = if *router && args.contains("prefix") {
            let Some(matches) = PREFIX.captures(args) else {
                continue;
            };
            let Some(base) =
                static_path(matches.get(1).or_else(|| matches.get(2)).unwrap().as_str())
            else {
                continue;
            };
            base
        } else {
            String::new()
        };
        apps.insert(binding[1].to_owned(), base);
    }
    let mut routes = Vec::new();
    let mut decorators = Vec::new();
    for line in text.lines() {
        if line.is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(matches) = DECORATOR.captures(line) {
            let method = matches[2].to_ascii_uppercase();
            if HTTP_METHODS.contains(&method.as_str())
                && let Some(base) = apps.get(&matches[1])
                && let Some(path) =
                    static_path(matches.get(3).or_else(|| matches.get(4)).unwrap().as_str())
            {
                decorators.push((method, join(base, &path)));
            }
        } else if let Some(function) = FUNCTION.captures(line) {
            for (method, path) in decorators.drain(..) {
                routes.push(Route {
                    method,
                    path,
                    handler: format!("{file}#{}", &function[1]),
                    file: file.into(),
                    source: "scan".into(),
                });
            }
        } else if !line.starts_with('@') {
            decorators.clear();
        }
    }
    routes
}

/// Ignore Python docstrings and other multiline string bodies. Normal quoted
/// strings and comments are skipped so they cannot open a multiline string.
fn advance_string_state(mut line: &str, triple: &mut Option<&'static str>) {
    while !line.is_empty() {
        if let Some(delimiter) = *triple {
            let Some((_, rest)) = line.split_once(delimiter) else {
                return;
            };
            *triple = None;
            line = rest;
        } else if line.starts_with('#') {
            return;
        } else if line.starts_with("\"\"\"") || line.starts_with("'''") {
            *triple = Some(if line.starts_with('"') {
                "\"\"\""
            } else {
                "'''"
            });
            line = &line[3..];
        } else {
            let first = line.chars().next().unwrap();
            line = &line[first.len_utf8()..];
            if matches!(first, '\'' | '"') {
                let mut escaped = false;
                let Some((end, _)) = line.char_indices().find(|(_, c)| {
                    if escaped {
                        escaped = false;
                        false
                    } else if *c == '\\' {
                        escaped = true;
                        false
                    } else {
                        *c == first
                    }
                }) else {
                    return;
                };
                line = &line[end + 1..];
            }
        }
    }
}

fn static_path(path: &str) -> Option<String> {
    if !path.starts_with('/') || path.contains(['?', '#', '*', '\r', '\n']) {
        return None;
    }
    path.split('/')
        .map(|segment| {
            if let Some(param) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                let (name, kind) = param.split_once(':').unwrap_or((param, "str"));
                if name.is_empty()
                    || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    || !matches!(kind, "str" | "int" | "float" | "uuid")
                {
                    return None;
                }
                Some(format!(":{name}"))
            } else if segment.contains(['{', '}']) {
                None
            } else {
                Some(segment.to_owned())
            }
        })
        .collect::<Option<Vec<_>>>()
        .map(|segments| segments.join("/"))
}
