//! File discovery shared by the extractors: project files, packages, module
//! keys and JS/TS imports.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::Path,
};

/// Folders that never hold project source.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    "vendor",
    "__pycache__",
];
const CODE_EXTENSIONS: &[&str] = &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const TEXT_EXTENSIONS: &[&str] = &["prisma", "sql", "json"];
const MAX_TEXT: u64 = 1 << 20;

/// Packages whose import means "this module talks to the database".
pub const DATABASE_CLIENTS: &[&str] = &[
    "@prisma/client",
    "typeorm",
    "drizzle-orm",
    "mongoose",
    "mongodb",
    "sequelize",
    "knex",
    "pg",
    "mysql2",
    "better-sqlite3",
    "@mikro-orm/core",
];

pub struct Project {
    /// Every file, relative to the root, with `/` separators, sorted.
    pub files: BTreeSet<String>,
    /// Contents of code, schema and manifest files up to 1 MiB.
    pub texts: BTreeMap<String, String>,
    pub packages: Vec<Package>,
}

pub struct Package {
    /// Folder name, or empty for a project with a single root package.
    pub name: String,
    /// Folder relative to the root, empty for the root itself.
    pub dir: String,
    pub manifest: String,
}

impl Package {
    pub fn depends_on(&self, dependency: &str) -> bool {
        self.manifest.contains(&format!("\"{dependency}\""))
    }

    /// `dir/` or an empty prefix for the root package.
    pub fn prefix(&self) -> String {
        if self.dir.is_empty() { String::new() } else { format!("{}/", self.dir) }
    }
}

impl Project {
    pub fn load(root: &Path) -> io::Result<Self> {
        let mut files = BTreeSet::new();
        walk(root, "", &mut files)?;
        let mut texts = BTreeMap::new();
        for file in &files {
            if !(is_code(file) || has_extension(file, TEXT_EXTENSIONS)) {
                continue;
            }
            let path = root.join(file);
            if fs::metadata(&path)?.len() > MAX_TEXT {
                continue;
            }
            if let Ok(text) = fs::read_to_string(&path) {
                texts.insert(file.clone(), text);
            }
        }
        let mut packages: Vec<Package> = files
            .iter()
            .filter(|file| *file == "package.json" || file.ends_with("/package.json"))
            .map(|file| {
                let dir = file.strip_suffix("package.json").unwrap().trim_end_matches('/');
                Package {
                    name: dir.rsplit('/').next().unwrap_or_default().to_string(),
                    dir: dir.to_string(),
                    manifest: texts.get(file).cloned().unwrap_or_default(),
                }
            })
            .collect();
        // A root manifest next to nested packages describes a workspace, not code.
        if packages.len() > 1 {
            packages.retain(|package| !package.dir.is_empty());
        }
        // Deepest first, so the first match is the package that owns a file.
        packages.sort_by(|a, b| b.dir.len().cmp(&a.dir.len()).then(a.dir.cmp(&b.dir)));
        Ok(Self { files, texts, packages })
    }

    pub fn package_of(&self, file: &str) -> Option<&Package> {
        self.packages
            .iter()
            .find(|package| package.dir.is_empty() || file.starts_with(&package.prefix()))
    }

    /// The architectural unit a file belongs to: its package name followed by
    /// the first folder below the package (`src/` is skipped), for example
    /// `api/products` or `web/app`. Files at the top of a package belong to
    /// the package itself.
    pub fn module_of(&self, file: &str) -> String {
        let (name, rest) = match self.package_of(file) {
            Some(package) if !package.dir.is_empty() => {
                (package.name.as_str(), &file[package.dir.len() + 1..])
            }
            _ => ("", file),
        };
        let mut folders: Vec<&str> = rest.split('/').collect();
        folders.pop();
        if folders.first() == Some(&"src") {
            folders.remove(0);
        }
        match (folders.first(), name.is_empty()) {
            (Some(folder), true) => (*folder).to_string(),
            (Some(folder), false) => format!("{name}/{folder}"),
            (None, true) => "(root)".to_string(),
            (None, false) => name.to_string(),
        }
    }

    pub fn code_files(&self) -> impl Iterator<Item = (&String, &String)> {
        self.texts.iter().filter(|(file, _)| is_code(file))
    }

    /// Resolves a relative import to a project file.
    pub fn resolve(&self, from: &str, specifier: &str) -> Option<String> {
        if !specifier.starts_with('.') {
            return None;
        }
        let mut parts: Vec<&str> = from.split('/').collect();
        parts.pop();
        for segment in specifier.split('/') {
            match segment {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                segment => parts.push(segment),
            }
        }
        let base = parts.join("/");
        ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js"]
            .iter()
            .map(|suffix| format!("{base}{suffix}"))
            .find(|candidate| self.files.contains(candidate))
    }
}

fn walk(root: &Path, relative: &str, files: &mut BTreeSet<String>) -> io::Result<()> {
    for entry in fs::read_dir(root.join(relative))? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let path = if relative.is_empty() { name.to_string() } else { format!("{relative}/{name}") };
        let kind = entry.file_type()?;
        if kind.is_dir() {
            if !name.starts_with('.') && !SKIP_DIRS.contains(&name) {
                walk(root, &path, files)?;
            }
        } else if kind.is_file() {
            files.insert(path);
        }
    }
    Ok(())
}

pub fn has_extension(file: &str, extensions: &[&str]) -> bool {
    file.rsplit_once('.').is_some_and(|(_, extension)| extensions.contains(&extension))
}

pub fn is_code(file: &str) -> bool {
    has_extension(file, CODE_EXTENSIONS)
}

/// Module specifiers of `import … from '…'`, `import '…'`, `export … from '…'`,
/// `import('…')` and `require('…')`.
pub fn import_specifiers(text: &str) -> Vec<String> {
    let mut specifiers = Vec::new();
    for (index, quote) in text.char_indices() {
        if quote != '\'' && quote != '"' {
            continue;
        }
        let before = text[..index].trim_end();
        let is_import = ends_with_word(before, "from")
            || ends_with_word(before, "import")
            || before.ends_with("import(")
            || before.ends_with("require(");
        if !is_import {
            continue;
        }
        if let Some(end) = text[index + 1..].find(quote) {
            let specifier = &text[index + 1..index + 1 + end];
            if !specifier.contains('\n') {
                specifiers.push(specifier.to_string());
            }
        }
    }
    specifiers
}

/// The package an external specifier names: `@scope/name` or `name`.
pub fn package_name(specifier: &str) -> Option<String> {
    if specifier.starts_with('.') || specifier.starts_with('/') || specifier.contains(':') {
        return None;
    }
    let mut parts = specifier.split('/');
    let first = parts.next()?;
    Some(if first.starts_with('@') {
        format!("{first}/{}", parts.next()?)
    } else {
        first.to_string()
    })
}

pub fn ends_with_word(text: &str, word: &str) -> bool {
    text.strip_suffix(word)
        .is_some_and(|rest| rest.chars().last().is_none_or(|c| !is_identifier(c) && c != '.'))
}

pub fn is_identifier(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// One-based line number of a byte offset.
pub fn line_of(text: &str, offset: usize) -> usize {
    text[..offset].matches('\n').count() + 1
}

/// Reads a string literal starting at `text[start]` (`'`, `"` or a backtick)
/// and returns its contents and the offset after the closing quote.
pub fn string_at(text: &str, start: usize) -> Option<(&str, usize)> {
    let quote = text[start..].chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let end = text[start + 1..].find(quote)? + start + 1;
    Some((&text[start + 1..end], end + 1))
}

/// Splits a URL path into segments, treating `:id`, `[id]`, `[...all]` and
/// `*` as parameters.
pub fn path_matches(pattern: &str, path: &str) -> bool {
    let pattern: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let path: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let is_param = |s: &str| s.starts_with(':') || s.starts_with('[') || s == "*";
    if let Some(last) = pattern.last()
        && (last.starts_with("[...") || last.starts_with("[[..."))
    {
        return path.len() >= pattern.len() - 1
            && pattern[..pattern.len() - 1]
                .iter()
                .zip(&path)
                .all(|(a, b)| a == b || is_param(a) || *b == "*");
    }
    pattern.len() == path.len()
        && pattern.iter().zip(&path).all(|(a, b)| a == b || is_param(a) || (*b == "*" && is_param(a)))
}

/// Normalizes a link or request target written in code: keeps the path,
/// drops the query and fragment and writes interpolations as `*`.
pub fn normalize_target(raw: &str) -> Option<String> {
    let mut raw = raw.trim();
    // A leading interpolation is a base URL such as `${API}`.
    if raw.starts_with("${")
        && let Some(end) = raw.find('}')
    {
        raw = &raw[end + 1..];
    }
    for scheme in ["http://", "https://"] {
        if let Some(rest) = raw.strip_prefix(scheme) {
            raw = rest.find('/').map_or("/", |slash| &rest[slash..]);
        }
    }
    if !raw.starts_with('/') {
        return None;
    }
    let raw = raw.split(['?', '#']).next().unwrap_or(raw);
    let mut path = String::new();
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        path.push_str(&rest[..start]);
        path.push('*');
        rest = rest[start..].find('}').map_or("", |end| &rest[start + end + 1..]);
    }
    path.push_str(rest);
    let trimmed = path.trim_end_matches('/');
    Some(if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_import_specifiers() {
        let text = "import { a,\n  b } from './x';\nimport './side';\nexport * from \"../y\";\nconst z = require('zz');\nconst from = 'not';";
        assert_eq!(import_specifiers(text), ["./x", "./side", "../y", "zz"]);
    }

    #[test]
    fn names_packages() {
        assert_eq!(package_name("@prisma/client").as_deref(), Some("@prisma/client"));
        assert_eq!(package_name("next/link").as_deref(), Some("next"));
        assert_eq!(package_name("./local"), None);
        assert_eq!(package_name("node:fs"), None);
    }

    #[test]
    fn normalizes_targets() {
        assert_eq!(normalize_target("${API}/products/${id}?x=1").as_deref(), Some("/products/*"));
        assert_eq!(normalize_target("http://localhost:3001/me").as_deref(), Some("/me"));
        assert_eq!(normalize_target("/cart/").as_deref(), Some("/cart"));
        assert_eq!(normalize_target("/").as_deref(), Some("/"));
        assert_eq!(normalize_target("mailto:x"), None);
    }

    #[test]
    fn matches_parameters() {
        assert!(path_matches("/products/:id", "/products/*"));
        assert!(path_matches("/products/[id]", "/products/*"));
        assert!(path_matches("/products/[id]", "/products/42"));
        assert!(!path_matches("/products", "/products/*"));
        assert!(!path_matches("/cart/items", "/cart/*"));
        assert!(path_matches("/docs/[...slug]", "/docs/a/b"));
    }
}
