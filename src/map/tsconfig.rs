//! Conservative local `tsconfig.json` / `jsconfig.json` `compilerOptions.paths`
//! resolution. Reads exact and single-wildcard mappings per package without
//! evaluating code or escaping the repository root.

use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub(super) struct TsAliases {
    /// Directory containing the config, relative to repo root (empty for root).
    pub dir: String,
    /// Optional `compilerOptions.baseUrl` relative to `dir`.
    pub base_url: Option<String>,
    pub exact: Vec<(String, Vec<String>)>,
    pub wildcards: Vec<(String, String, Vec<String>)>,
}

impl TsAliases {
    pub fn parse(dir: &str, text: &str) -> Option<Self> {
        let cleaned = strip_jsonc(text);
        let value: Value = serde_json::from_str(&cleaned).ok()?;
        let options = value.get("compilerOptions")?.as_object()?;
        let base_url = options
            .get("baseUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let paths = options.get("paths")?.as_object()?;

        let mut exact = Vec::new();
        let mut wildcards = Vec::new();
        for (pattern, targets) in paths {
            let Some(list) = targets.as_array() else {
                continue;
            };
            let mapped: Vec<String> = list
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.matches('*').count() <= 1)
                .map(ToOwned::to_owned)
                .collect();
            if mapped.is_empty() {
                continue;
            }
            match pattern.matches('*').count() {
                0 => exact.push((pattern.clone(), mapped)),
                1 => {
                    if let Some((prefix, suffix)) = pattern.split_once('*') {
                        wildcards.push((prefix.to_owned(), suffix.to_owned(), mapped));
                    }
                }
                _ => {}
            }
        }
        // Prefer more specific wildcard patterns (longest prefix + suffix first).
        wildcards.sort_by(|a, b| (b.0.len() + b.1.len()).cmp(&(a.0.len() + a.1.len())));
        if exact.is_empty() && wildcards.is_empty() {
            return None;
        }
        Some(Self {
            dir: dir.to_owned(),
            base_url,
            exact,
            wildcards,
        })
    }

    /// Resolves `specifier` against `files` using this config's `paths` table.
    pub fn resolve(&self, specifier: &str, files: &BTreeSet<String>) -> Option<String> {
        if let Some((_, targets)) = self.exact.iter().find(|(pat, _)| pat == specifier) {
            return self.resolve_targets(targets, None, files);
        }
        for (prefix, suffix, targets) in &self.wildcards {
            if let Some(rest) = specifier.strip_prefix(prefix.as_str())
                && let Some(matched) = rest.strip_suffix(suffix.as_str())
                && !matched.is_empty()
            {
                if let Some(found) = self.resolve_targets(targets, Some(matched), files) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn resolve_targets(
        &self,
        targets: &[String],
        wildcard: Option<&str>,
        files: &BTreeSet<String>,
    ) -> Option<String> {
        let mut resolved = BTreeSet::new();
        for target in targets {
            let expanded = match wildcard {
                Some(m) if target.contains('*') => target.replacen('*', m, 1),
                Some(_) => target.clone(),
                None if !target.contains('*') => target.clone(),
                None => continue,
            };
            let Some(base) = normalize_in_repo(&self.dir, self.base_url.as_deref(), &expanded)
            else {
                continue;
            };
            if let Some(found) = resolve_file(&base, files) {
                resolved.insert(found);
            }
        }
        // Stay conservative: only return when the alias resolves unambiguously.
        if resolved.len() == 1 {
            resolved.into_iter().next()
        } else {
            None
        }
    }
}

fn is_absolute_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with('\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// Joins `config_dir`, optional `base_url`, and `target`, returning `None` if
/// either path is absolute or `..` would escape the repository root.
fn normalize_in_repo(config_dir: &str, base_url: Option<&str>, target: &str) -> Option<String> {
    if is_absolute_path(target) {
        return None;
    }
    if let Some(base) = base_url
        && is_absolute_path(base)
    {
        return None;
    }
    let mut owned: Vec<String> = if config_dir.is_empty() {
        Vec::new()
    } else {
        config_dir.split('/').map(ToOwned::to_owned).collect()
    };
    if let Some(base) = base_url {
        for seg in base.replace('\\', "/").split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    owned.pop()?;
                }
                s => owned.push(s.to_owned()),
            }
        }
    }
    for seg in target.replace('\\', "/").split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                owned.pop()?;
            }
            s => owned.push(s.to_owned()),
        }
    }
    (!owned.is_empty()).then(|| owned.join("/"))
}

pub(super) fn resolve_file(base: &str, files: &BTreeSet<String>) -> Option<String> {
    ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js"]
        .iter()
        .map(|suffix| format!("{base}{suffix}"))
        .find(|candidate| files.contains(candidate))
        .or_else(|| {
            let (stem, extension) = base
                .rsplit_once('.')
                .filter(|(_, e)| matches!(*e, "js" | "jsx" | "mjs" | "cjs"))?;
            let source = extension.replace("js", "ts");
            [format!("{stem}.{source}"), format!("{stem}.tsx")]
                .into_iter()
                .find(|candidate| files.contains(candidate))
        })
}

/// Strips `//` and `/* ... */` comments and trailing commas from JSONC while
/// preserving string literals.
fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;
    while i < bytes.len() {
        if in_string {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            if ch == '\\' && i + 1 < bytes.len() {
                i += 1;
                let esc = input[i..].chars().next().unwrap();
                out.push(esc);
                i += esc.len_utf8();
                continue;
            }
            if ch == '"' {
                in_string = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if bytes[i] == b'"' {
            in_string = true;
            out.push('"');
            i += 1;
            continue;
        }
        if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    // Remove trailing commas before `}` or `]`.
    let mut cleaned = String::with_capacity(out.len());
    let out_bytes = out.as_bytes();
    let mut j = 0;
    let mut in_str = false;
    while j < out_bytes.len() {
        let ch = out[j..].chars().next().unwrap();
        if in_str {
            cleaned.push(ch);
            if ch == '\\' && j + 1 < out_bytes.len() {
                j += 1;
                let esc = out[j..].chars().next().unwrap();
                cleaned.push(esc);
                j += esc.len_utf8();
                continue;
            }
            if ch == '"' {
                in_str = false;
            }
            j += ch.len_utf8();
            continue;
        }
        if ch == '"' {
            in_str = true;
            cleaned.push(ch);
            j += 1;
            continue;
        }
        if ch == ',' {
            let rest = out[j + 1..].trim_start();
            if rest.starts_with('}') || rest.starts_with(']') {
                j += 1;
                continue;
            }
        }
        cleaned.push(ch);
        j += ch.len_utf8();
    }
    cleaned
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_exact_wildcard_and_rejects_out_of_root() {
        let cfg = r#"{
            // comment
            "compilerOptions": {
                "baseUrl": ".",
                "paths": {
                    "@/*": ["src/*"],
                    "@config": ["src/config.ts"],
                    "@escape/*": ["../../outside/*"],
                }
            }
        }"#;
        let aliases = TsAliases::parse("", cfg).expect("parse tsconfig");
        let files: BTreeSet<String> = [
            "src/cart/total.ts",
            "src/config.ts",
        ]
        .into_iter()
        .map(ToOwned::to_owned)
        .collect();
        assert_eq!(
            aliases.resolve("@/cart/total", &files).as_deref(),
            Some("src/cart/total.ts")
        );
        assert_eq!(
            aliases.resolve("@config", &files).as_deref(),
            Some("src/config.ts")
        );
        assert_eq!(aliases.resolve("@/missing", &files), None);
        assert_eq!(aliases.resolve("@escape/secret", &files), None);
        assert_eq!(aliases.resolve("react", &files), None);
    }

    #[test]
    fn rejects_absolute_base_url_even_when_matching_in_repo_file_exists() {
        let files: BTreeSet<String> = ["external/src/cart.ts", "src/cart.ts"]
            .into_iter()
            .map(ToOwned::to_owned)
            .collect();

        for base_url in ["/external", "\\external", "C:/external"] {
            let cfg = format!(
                r#"{{
                    "compilerOptions": {{
                        "baseUrl": "{base_url}",
                        "paths": {{
                            "@/*": ["src/*"]
                        }}
                    }}
                }}"#,
                base_url = base_url.replace('\\', "\\\\")
            );
            let aliases = TsAliases::parse("", &cfg).expect("parse tsconfig");
            assert_eq!(
                aliases.resolve("@/cart", &files),
                None,
                "absolute baseUrl {base_url:?} must stay unresolved"
            );
        }
    }
}
