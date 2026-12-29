//! Replays SQL schema files and migrations, in the order they apply, into tables,
//! enums and relations, and records every column rename as evidence for diffs.

use super::model::{Column, Relation, Rename, Table};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Replay {
    pub tables: BTreeMap<String, Table>,
    pub enums: BTreeMap<String, Vec<String>>,
    pub relations: Vec<Relation>,
    pub renames: Vec<Rename>,
}

/// Whether a `.sql` file describes the schema: a migration or a schema dump.
pub fn is_schema_file(file: &str) -> bool {
    let name = file.rsplit('/').next().unwrap_or(file);
    name == "schema.sql"
        || file
            .split('/')
            .any(|segment| matches!(segment, "migrations" | "migration" | "migrate"))
}

/// The number at the start of a migration's file name, such as `10_email.sql`,
/// `1.10_email.sql` or Flyway's `V1_10__email.sql`.
fn version(file: &str) -> Option<(u8, Vec<(usize, &str)>)> {
    let name = file.rsplit('/').next().unwrap_or(file);
    // Flyway applies its repeatable migrations after every version.
    if name.starts_with("R__") {
        return Some((2, Vec::new()));
    }
    let flyway = name.strip_prefix(['V', 'v']);
    let rest = flyway.unwrap_or(name);
    let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.' || (c == '_' && flyway.is_some()))).unwrap_or(rest.len());
    let number = rest[..end].split("__").next()?;
    let parts: Vec<_> = number
        .split(['.', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let digits = part.trim_start_matches('0');
            // Outside Flyway, dates compare as text: 20230102120000 stays before 20230103.
            (if flyway.is_some() { digits.len() } else { digits.len().min(8) }, digits)
        })
        .collect();
    (!parts.is_empty()).then_some((flyway.is_some().into(), parts))
}

/// Takes files in path order and sorts the numbered ones of each folder by
/// number, so that `V10` follows `V2`. Every other file keeps its place.
pub fn in_migration_order<'a>(files: impl Iterator<Item = (&'a String, &'a String)>) -> Vec<(&'a String, &'a String)> {
    let mut files: Vec<_> = files.collect();
    let mut folders: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (i, (file, _)) in files.iter().enumerate().filter(|(_, (file, _))| version(file).is_some()) {
        folders.entry(file.rsplit_once('/').map_or("", |(folder, _)| folder)).or_default().push(i);
    }
    for places in folders.values() {
        let mut numbered: Vec<_> = places.iter().map(|&i| files[i]).collect();
        numbered.sort_by_cached_key(|&(file, _)| version(file));
        for (&place, file) in places.iter().zip(numbered) {
            files[place] = file;
        }
    }
    files
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Kind {
    Word,
    Quoted,
    Text,
    Punct,
}

#[derive(Debug, Clone)]
pub(super) struct Token {
    pub text: String,
    kind: Kind,
    pub line: usize,
}

impl Token {
    pub fn is(&self, keyword: &str) -> bool {
        self.kind == Kind::Word && self.text.eq_ignore_ascii_case(keyword)
    }

    pub fn is_punct(&self, punct: &str) -> bool {
        self.kind == Kind::Punct && self.text == punct
    }
}

/// Where the body of a PostgreSQL `$$ … $$` or `$tag$ … $tag$` string opened at `start` begins.
fn dollar_quote(chars: &[char], start: usize, before: &[Token]) -> Option<usize> {
    let name = &chars[start + 1..];
    let length = name.iter().position(|&c| !(c.is_alphanumeric() || c == '_'))?;
    // DbUp writes variables like tags, as in `$schema$.users`. Only take a tag where code can start.
    let code = match before {
        [.., last] if last.is("AS") || last.is("DO") => true,
        [.., last, _] => last.is("LANGUAGE"),
        _ => false,
    };
    // `$1` is a parameter, so a tag never starts with a digit.
    (name[length] == '$' && (length == 0 || code && !name[0].is_numeric())).then_some(start + length + 2)
}

pub(super) fn tokenize(sql: &str) -> Vec<Token> {
    let chars: Vec<char> = sql.chars().collect();
    let mut tokens = Vec::new();
    let (mut i, mut counted, mut line) = (0, 0, 1);
    let mut dollar_quotes = true;
    while i < chars.len() {
        let c = chars[i];
        line += chars[counted..i].iter().filter(|&&c| c == '\n').count();
        counted = i;
        if c == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c.is_whitespace() {
            i += 1;
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 2;
        } else if matches!(c, '"' | '`' | '\'') || (c == '[' && chars.get(i + 1) != Some(&']')) {
            let close = if c == '[' { ']' } else { c };
            let mut text = String::new();
            i += 1;
            while let Some(&ch) = chars.get(i) {
                i += 1;
                if ch == close {
                    if c != '\'' || chars.get(i) != Some(&close) {
                        break;
                    }
                    // Two single quotes encode one apostrophe in a string literal.
                    i += 1;
                }
                text.push(ch);
            }
            let kind = if c == '\'' { Kind::Text } else { Kind::Quoted };
            tokens.push(Token { text, kind, line });
        } else if let Some(body) = (c == '$' && dollar_quotes).then(|| dollar_quote(&chars, i, &tokens)).flatten() {
            let tag = &chars[i..body];
            let delimiter = tokens.last().is_some_and(|t: &Token| t.is("DELIMITER"));
            match chars[body..].windows(tag.len()).position(|w| w == tag).filter(|_| !delimiter) {
                Some(length) => {
                    tokens.push(Token { text: chars[body..body + length].iter().collect(), kind: Kind::Text, line });
                    i = body + length + tag.len();
                }
                // MySQL's `DELIMITER $$` or an unclosed tag: this file does not quote with dollars.
                None => dollar_quotes = false,
            }
        } else if c.is_alphanumeric() || c == '_' || c == '$' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            tokens.push(Token { text: chars[start..i].iter().collect(), kind: Kind::Word, line });
        } else {
            tokens.push(Token { text: c.to_string(), kind: Kind::Punct, line });
            i += 1;
        }
    }
    tokens
}

/// Some tools keep a migration and its rollback in one file, split by comments:
/// `-- +goose Down`, `-- +migrate Down` (sql-migrate) or `-- migrate:down` (dbmate).
/// Drops the rollback sections and keeps their line breaks, so later lines keep their numbers.
fn without_rollbacks(sql: &str) -> String {
    let mut rollback = false;
    let mut kept = String::with_capacity(sql.len());
    for line in sql.split_inclusive('\n') {
        if let Some(comment) = line.strip_prefix("--") {
            let mut words = comment.split_whitespace();
            let direction = match words.next() {
                Some("+goose" | "+migrate") => words.next(),
                Some(word) => word.strip_prefix("migrate:"),
                None => None,
            };
            match direction {
                Some(d) if d.eq_ignore_ascii_case("down") => rollback = true,
                Some(d) if d.eq_ignore_ascii_case("up") => rollback = false,
                _ => {}
            }
        }
        if !rollback {
            kept.push_str(line);
        } else if line.ends_with('\n') {
            kept.push('\n');
        }
    }
    kept
}

impl Replay {
    pub fn apply(&mut self, file: &str, sql: &str) {
        for statement in tokenize(&without_rollbacks(sql)).split(|t| t.is_punct(";")) {
            self.statement(file, statement);
        }
    }

    fn statement(&mut self, file: &str, t: &[Token]) {
        let mut cursor = Cursor { t, i: 0 };
        if cursor.eat("CREATE") {
            cursor.eat("OR");
            cursor.eat("REPLACE");
            cursor.eat("TEMPORARY");
            cursor.eat("TEMP");
            cursor.eat("UNLOGGED");
            let unique = cursor.eat("UNIQUE");
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "NOT", "EXISTS"]);
                let Some(name) = cursor.name() else { return };
                if cursor.peek_punct("(") {
                    let body = cursor.group();
                    let mut table = Table { source: "sql".to_string(), file: file.to_string(), line: t[0].line, ..Table::default() };
                    for definition in split_top_level(body) {
                        self.definition(&name, definition, &mut table);
                    }
                    self.tables.insert(name, table);
                }
            } else if cursor.eat("INDEX") {
                // A partial index does not make its columns unique.
                let Some(on) = t.iter().position(|t| t.is("ON")) else { return };
                cursor.i = on + 1;
                cursor.eat("ONLY");
                let Some(table) = cursor.name().and_then(|name| self.tables.get_mut(&name)) else { return };
                if cursor.eat("USING") {
                    cursor.name();
                }
                let partial = t.iter().any(|t| t.is("WHERE"));
                let Some(columns) = key(cursor.group()) else { return };
                if unique && !partial { &mut table.unique } else { &mut table.indexes }.push(columns);
            } else if cursor.eat("TYPE") {
                let Some(name) = cursor.name() else { return };
                if cursor.eat("AS") && cursor.eat("ENUM") {
                    let values = t[cursor.i..].iter().filter(|t| t.kind == Kind::Text).map(|t| t.text.clone()).collect();
                    self.enums.insert(name, values);
                }
            }
        } else if cursor.eat("ALTER") {
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                cursor.eat("ONLY");
                let Some(name) = cursor.name() else { return };
                for action in split_top_level(&t[cursor.i..]) {
                    self.alter(file, &name, action);
                }
            } else if cursor.eat("TYPE") {
                let Some(name) = cursor.name() else { return };
                if cursor.eat("ADD") && cursor.eat("VALUE") {
                    cursor.eat_all(&["IF", "NOT", "EXISTS"]);
                    if let Some(value) = t.get(cursor.i).filter(|t| t.kind == Kind::Text) {
                        self.enums.entry(name).or_default().push(value.text.clone());
                    }
                }
            }
        } else if cursor.eat("DROP") {
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                while let Some(name) = cursor.name() {
                    self.tables.remove(&name);
                    self.relations.retain(|r| !r.from.starts_with(&format!("{name}.")) && !r.to.starts_with(&format!("{name}.")));
                    if !cursor.eat_punct(",") {
                        break;
                    }
                }
            } else if cursor.eat("TYPE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                if let Some(name) = cursor.name() {
                    self.enums.remove(&name);
                }
            }
        } else if cursor.eat("DO") {
            // An anonymous block runs right away, unlike the body of a function.
            for body in t.iter().filter(|t| t.kind == Kind::Text) {
                let mut block = tokenize(&body.text);
                block.iter_mut().for_each(|t| t.line += body.line - 1);
                for statement in block.split(|t| t.is_punct(";")).filter(|s| !s.first().is_some_and(|t| t.is("DO"))) {
                    self.statement(file, statement);
                }
            }
        }
    }

    /// One entry of a `CREATE TABLE` body: a column or a table constraint.
    fn definition(&mut self, table_name: &str, t: &[Token], table: &mut Table) {
        if is_constraint(t) {
            self.foreign_key(table_name, t);
            constraint(table, t);
            return;
        }
        if let Some(column) = column(t) {
            column_keys(table, &column.name, t);
            self.inline_reference(table_name, &column.name, t);
            table.columns.push(column);
        }
    }

    fn alter(&mut self, file: &str, table: &str, t: &[Token]) {
        let mut cursor = Cursor { t, i: 0 };
        if cursor.eat("ADD") {
            if is_constraint(&t[cursor.i..]) {
                self.foreign_key(table, &t[cursor.i..]);
                if let Some(entry) = self.tables.get_mut(table) {
                    constraint(entry, &t[cursor.i..]);
                }
                return;
            }
            cursor.eat("COLUMN");
            cursor.eat_all(&["IF", "NOT", "EXISTS"]);
            if let Some(column) = column(&t[cursor.i..]) {
                self.inline_reference(table, &column.name, &t[cursor.i..]);
                let entry = self.tables.entry(table.to_string()).or_default();
                column_keys(entry, &column.name, &t[cursor.i..]);
                entry.columns.retain(|c| c.name != column.name);
                entry.columns.push(column);
            }
        } else if cursor.eat("DROP") {
            if cursor.peek_any(&["CONSTRAINT"]) {
                return;
            }
            cursor.eat("COLUMN");
            cursor.eat_all(&["IF", "EXISTS"]);
            if let Some(name) = cursor.name()
                && let Some(entry) = self.tables.get_mut(table)
            {
                entry.columns.retain(|c| c.name != name);
                entry.primary.retain(|c| *c != name);
                entry.unique.retain(|key| !key.contains(&name));
                entry.indexes.retain(|key| !key.contains(&name));
                let key = format!("{table}.{name}");
                self.relations.retain(|r| r.from != key);
            }
        } else if cursor.eat("RENAME") {
            if cursor.eat("TO") {
                if let Some(new_name) = cursor.name()
                    && let Some(entry) = self.tables.remove(table)
                {
                    for relation in &mut self.relations {
                        for end in [&mut relation.from, &mut relation.to] {
                            if let Some(column) = end.strip_prefix(table).and_then(|rest| rest.strip_prefix('.')) {
                                *end = format!("{new_name}.{column}");
                            }
                        }
                    }
                    self.tables.insert(new_name, entry);
                    self.relations.sort();
                }
                return;
            }
            if cursor.peek_any(&["CONSTRAINT"]) {
                return;
            }
            cursor.eat("COLUMN");
            let (Some(from), true, Some(to)) = (cursor.name(), cursor.eat("TO"), cursor.name()) else { return };
            if let Some(entry) = self.tables.get_mut(table) {
                for column in entry.columns.iter_mut().filter(|c| c.name == from) {
                    column.name.clone_from(&to);
                }
                for column in entry.primary.iter_mut().chain(entry.unique.iter_mut().chain(&mut entry.indexes).flatten()) {
                    if *column == from {
                        column.clone_from(&to);
                    }
                }
            }
            let (old, new) = (format!("{table}.{from}"), format!("{table}.{to}"));
            for relation in &mut self.relations {
                if relation.from == old {
                    relation.from.clone_from(&new);
                }
                if relation.to == old {
                    relation.to.clone_from(&new);
                }
            }
            self.renames.push(Rename { table: table.to_string(), from, to, evidence: file.to_string() });
        } else if cursor.eat("ALTER") {
            cursor.eat("COLUMN");
            let Some(name) = cursor.name() else { return };
            let Some(column) = self.tables.get_mut(table).and_then(|e| e.columns.iter_mut().find(|c| c.name == name)) else {
                return;
            };
            let set = cursor.eat("SET");
            let drop = !set && cursor.eat("DROP");
            let retyped = if set { cursor.eat("DATA") && cursor.eat("TYPE") } else { !drop && cursor.eat("TYPE") };
            if retyped {
                column.ty = type_text(&t[cursor.i..]);
            } else if (set || drop) && cursor.eat("NOT") && cursor.eat("NULL") {
                column.optional = drop;
            }
        }
    }

    /// `[CONSTRAINT x] FOREIGN KEY (a) REFERENCES t (b) [ON DELETE …]`
    fn foreign_key(&mut self, table: &str, t: &[Token]) {
        let Some(at) = t.windows(2).position(|w| w[0].is("FOREIGN") && w[1].is("KEY")) else { return };
        let mut cursor = Cursor { t, i: at + 2 };
        let columns = names(cursor.group());
        if !cursor.eat("REFERENCES") {
            return;
        }
        let Some(target) = cursor.name() else { return };
        let references = if cursor.peek_punct("(") { names(cursor.group()) } else { vec!["id".to_string()] };
        let on_delete = on_delete(&t[cursor.i..]);
        for (column, reference) in columns.iter().zip(&references) {
            self.add_relation(format!("{table}.{column}"), format!("{target}.{reference}"), on_delete.clone());
        }
    }

    /// `column type REFERENCES t (b)` inside a column definition.
    fn inline_reference(&mut self, table: &str, column: &str, t: &[Token]) {
        let Some(at) = t.iter().position(|t| t.is("REFERENCES")) else { return };
        let mut cursor = Cursor { t, i: at + 1 };
        let Some(target) = cursor.name() else { return };
        let reference = if cursor.peek_punct("(") { names(cursor.group()).into_iter().next() } else { None };
        let on_delete = on_delete(&t[cursor.i..]);
        self.add_relation(
            format!("{table}.{column}"),
            format!("{target}.{}", reference.unwrap_or_else(|| "id".to_string())),
            on_delete,
        );
    }

    fn add_relation(&mut self, from: String, to: String, on_delete: Option<String>) {
        self.relations.retain(|r| r.from != from);
        self.relations.push(Relation { from, to, on_delete });
        self.relations.sort();
    }
}

/// Whether an entry declares a constraint or a MySQL index instead of a column.
fn is_constraint(t: &[Token]) -> bool {
    let mut cursor = Cursor { t, i: 0 };
    if cursor.peek_any(&["CONSTRAINT", "PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "EXCLUDE"]) {
        return true;
    }
    if !cursor.eat("KEY") && !cursor.eat("INDEX") {
        return false;
    }
    // `KEY [name] [USING type] (columns)` is an index, `key TEXT` a column.
    if !cursor.peek_any(&["USING"]) {
        cursor.name();
    }
    if cursor.eat("USING") {
        cursor.name();
    }
    // The group of a type such as `VARCHAR(255)` or `ENUM('a')` starts with a value.
    cursor.group().first().is_some_and(|t| match t.kind {
        Kind::Word => !t.text.chars().all(|c| c.is_ascii_digit()),
        Kind::Text => false,
        Kind::Quoted | Kind::Punct => true,
    })
}

fn column(t: &[Token]) -> Option<Column> {
    let name = t.first().filter(|t| t.kind != Kind::Punct)?.text.clone();
    let rest = &t[1..];
    let primary = rest.windows(2).any(|w| w[0].is("PRIMARY") && w[1].is("KEY"));
    let not_null = rest.windows(2).any(|w| w[0].is("NOT") && w[1].is("NULL"));
    Some(Column { name, ty: type_text(rest), optional: !(primary || not_null), line: t[0].line, ..Column::default() })
}

/// `PRIMARY KEY` or `UNIQUE` written next to a column.
fn column_keys(table: &mut Table, name: &str, t: &[Token]) {
    if t.windows(2).any(|w| w[0].is("PRIMARY") && w[1].is("KEY")) {
        table.primary = vec![name.to_string()];
    } else if t.iter().any(|t| t.is("UNIQUE")) {
        table.unique.push(vec![name.to_string()]);
    }
}

/// `[CONSTRAINT x] PRIMARY KEY (a, b)` or `UNIQUE (a, b)`.
fn constraint(table: &mut Table, t: &[Token]) {
    let Some(at) = t.iter().position(|t| t.is("PRIMARY") || t.is("UNIQUE")) else { return };
    let Some(open) = t[at..].iter().position(|t| t.is_punct("(")) else { return };
    let Some(columns) = key(Cursor { t, i: at + open }.group()) else { return };
    if t[at].is("PRIMARY") { table.primary = columns } else { table.unique.push(columns) }
}

/// The columns of a key. An index on an expression is not a column key.
fn key(t: &[Token]) -> Option<Vec<String>> {
    let columns = split_top_level(t)
        .into_iter()
        .map(|part| match part {
            [name, rest @ ..] if name.kind != Kind::Punct && !rest.iter().any(|t| t.is_punct("(")) => Some(name.text.clone()),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    (!columns.is_empty()).then_some(columns)
}

/// The column type: every token up to the first constraint keyword.
fn type_text(t: &[Token]) -> String {
    const STOP: &[&str] = &[
        "NOT", "NULL", "DEFAULT", "PRIMARY", "REFERENCES", "UNIQUE", "CHECK", "CONSTRAINT", "COLLATE", "GENERATED", "USING",
    ];
    let mut text = String::new();
    let mut depth = 0usize;
    for token in t {
        if depth == 0 && (STOP.iter().any(|k| token.is(k)) || token.is_punct(",")) {
            break;
        }
        if token.is_punct("(") {
            depth += 1;
        } else if token.is_punct(")") {
            depth = depth.saturating_sub(1);
        }
        if token.kind != Kind::Punct && !text.is_empty() && !text.ends_with(['(', ',']) {
            text.push(' ');
        }
        text.push_str(&token.text);
    }
    text
}

fn on_delete(t: &[Token]) -> Option<String> {
    let at = t.windows(2).position(|w| w[0].is("ON") && w[1].is("DELETE"))?;
    let words: Vec<String> = t[at + 2..].iter().take(2).map(|t| t.text.to_ascii_uppercase()).collect();
    // RESTRICT and NO ACTION are the default: leave them out, as Prisma does.
    match words.first().map(String::as_str) {
        Some("CASCADE") => Some("Cascade".to_string()),
        Some("SET") if words.get(1).map(String::as_str) == Some("NULL") => Some("SetNull".to_string()),
        Some("SET") => Some("SetDefault".to_string()),
        _ => None,
    }
}

fn names(t: &[Token]) -> Vec<String> {
    t.iter().filter(|t| t.kind != Kind::Punct).map(|t| t.text.clone()).collect()
}

/// Splits on commas outside parentheses.
fn split_top_level(t: &[Token]) -> Vec<&[Token]> {
    let mut parts = Vec::new();
    let (mut depth, mut start) = (0usize, 0);
    for (i, token) in t.iter().enumerate() {
        if token.is_punct("(") {
            depth += 1;
        } else if token.is_punct(")") {
            depth = depth.saturating_sub(1);
        } else if token.is_punct(",") && depth == 0 {
            parts.push(&t[start..i]);
            start = i + 1;
        }
    }
    parts.push(&t[start..]);
    parts.into_iter().filter(|p| !p.is_empty()).collect()
}

pub(super) struct Cursor<'a> {
    pub t: &'a [Token],
    pub i: usize,
}

impl<'a> Cursor<'a> {
    pub fn eat(&mut self, keyword: &str) -> bool {
        let found = self.t.get(self.i).is_some_and(|t| t.is(keyword));
        if found {
            self.i += 1;
        }
        found
    }

    pub fn eat_all(&mut self, keywords: &[&str]) {
        let matches = keywords.iter().enumerate().all(|(k, word)| self.t.get(self.i + k).is_some_and(|t| t.is(word)));
        if matches {
            self.i += keywords.len();
        }
    }

    fn eat_punct(&mut self, punct: &str) -> bool {
        let found = self.peek_punct(punct);
        if found {
            self.i += 1;
        }
        found
    }

    pub fn peek_punct(&self, punct: &str) -> bool {
        self.t.get(self.i).is_some_and(|t| t.is_punct(punct))
    }

    fn peek_any(&self, keywords: &[&str]) -> bool {
        self.t.get(self.i).is_some_and(|t| keywords.iter().any(|k| t.is(k)))
    }

    /// A possibly schema-qualified name; returns its last part.
    pub fn name(&mut self) -> Option<String> {
        loop {
            let token = self.t.get(self.i).filter(|t| matches!(t.kind, Kind::Word | Kind::Quoted))?;
            self.i += 1;
            if !self.eat_punct(".") {
                return Some(token.text.clone());
            }
        }
    }

    /// The tokens inside the parenthesized group at the cursor.
    pub fn group(&mut self) -> &'a [Token] {
        if !self.peek_punct("(") {
            return &[];
        }
        let start = self.i + 1;
        let mut depth = 0;
        while let Some(token) = self.t.get(self.i) {
            if token.is_punct("(") {
                depth += 1;
            } else if token.is_punct(")") {
                depth -= 1;
                if depth == 0 {
                    self.i += 1;
                    return &self.t[start..self.i - 1];
                }
            }
            self.i += 1;
        }
        &self.t[start..]
    }
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::{model, rows};
    use super::*;

    fn columns(replay: &Replay, table: &str) -> Vec<(String, String, bool)> {
        replay.tables[table].columns.iter().map(|c| (c.name.clone(), c.ty.clone(), c.optional)).collect()
    }

    #[test]
    fn replays_migrations() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001/migration.sql",
            r#"
-- CreateTable
CREATE TABLE "User" ("id" SERIAL NOT NULL, "name" TEXT, CONSTRAINT "User_pkey" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS public."Post" (
    id integer PRIMARY KEY,
    author_id integer REFERENCES "User"(id) ON DELETE CASCADE,
    price numeric(10, 2) NOT NULL DEFAULT 0
);
CREATE TYPE "Role" AS ENUM ('A', 'B');
"#,
        );
        replay.apply(
            "m/0002/migration.sql",
            r#"ALTER TABLE "User" ADD COLUMN "role" "Role" NOT NULL DEFAULT 'A', ADD CONSTRAINT "u_fk" FOREIGN KEY ("id") REFERENCES "Post"("id");
ALTER TABLE "Post" RENAME COLUMN "price" TO "priceCents";
ALTER TABLE "User" ALTER COLUMN "name" SET NOT NULL;
ALTER TYPE "Role" ADD VALUE 'C';"#,
        );
        assert_eq!(
            columns(&replay, "User"),
            [("id".into(), "SERIAL".into(), false), ("name".into(), "TEXT".into(), false), ("role".into(), "Role".into(), false)]
        );
        assert_eq!(
            columns(&replay, "Post"),
            [
                ("id".into(), "integer".into(), false),
                ("author_id".into(), "integer".into(), true),
                ("priceCents".into(), "numeric(10,2)".into(), false)
            ]
        );
        assert_eq!(replay.enums["Role"], ["A", "B", "C"]);
        assert_eq!(
            replay.relations,
            [
                Relation { from: "Post.author_id".into(), to: "User.id".into(), on_delete: Some("Cascade".into()) },
                Relation { from: "User.id".into(), to: "Post.id".into(), on_delete: None },
            ]
        );
        assert_eq!(
            replay.renames,
            [Rename { table: "Post".into(), from: "price".into(), to: "priceCents".into(), evidence: "m/0002/migration.sql".into() }]
        );
    }

    #[test]
    fn rollback_sections_are_not_replayed() {
        for (up, down) in [
            ("-- +goose Up", "-- +goose Down"),
            ("-- +goose up", "-- +goose down"),
            ("-- +migrate Up", "-- +migrate Down notransaction"),
            ("-- migrate:up", "-- migrate:down transaction:false"),
            ("--migrate:up", "--migrate:down"),
        ] {
            for newline in ["\n", "\r\n"] {
                let mut replay = Replay::default();
                let first = [up, "CREATE TABLE users (id INT PRIMARY KEY);", down, "-- don't keep it", "DROP TABLE users;", ""];
                let second = [up, "ALTER TABLE users ADD COLUMN email TEXT;", down, "ALTER TABLE users DROP COLUMN email;"];
                replay.apply("m/001.sql", &first.join(newline));
                replay.apply("m/002.sql", &second.join(newline));
                assert_eq!(
                    columns(&replay, "users"),
                    [("id".into(), "INT".into(), false), ("email".into(), "TEXT".into(), true)],
                    "{down:?} with {newline:?}"
                );
            }
        }
    }

    #[test]
    fn an_up_section_after_a_rollback_is_replayed() {
        let mut replay = Replay::default();
        replay.apply(
            "m/001.sql",
            "-- migrate:up
CREATE TABLE a (id INT);
-- migrate:down
DROP TABLE a;
-- migrate:up
CREATE TABLE b (id INT);
-- migrate:down
DROP TABLE b;
",
        );
        assert_eq!(replay.tables.keys().collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(replay.tables["b"].line, 6);
    }

    #[test]
    fn other_comments_do_not_start_a_rollback() {
        let mut replay = Replay::default();
        replay.apply(
            "m/001.sql",
            "-- +goose Up
-- +goose StatementBegin
CREATE TABLE a (id INT);
-- +goose StatementEnd
-- down
-- To undo, see the section after migrate:down
CREATE TABLE b (id INT);
",
        );
        assert_eq!(replay.tables.keys().collect::<Vec<_>>(), ["a", "b"]);
    }

    #[test]
    fn keys_follow_migrations() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001.sql",
            r#"CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE, login TEXT);
CREATE TABLE user_tags (user_id INT NOT NULL REFERENCES users(id), tag INT, PRIMARY KEY (user_id, tag));
CREATE UNIQUE INDEX "login_key" ON "users"("login");
CREATE UNIQUE INDEX active ON users (tag) WHERE active;
CREATE UNIQUE INDEX folded ON users (lower(email));"#,
        );
        assert_eq!(replay.tables["users"].primary, ["id"]);
        assert_eq!(replay.tables["users"].unique, [["email"], ["login"]]);
        assert_eq!(replay.tables["users"].indexes, [["tag"]]);
        assert_eq!(replay.tables["user_tags"].primary, ["user_id", "tag"]);
        replay.apply(
            "m/0002.sql",
            "ALTER TABLE user_tags RENAME COLUMN tag TO tag_id; ALTER TABLE users DROP COLUMN login; ALTER TABLE users RENAME TO people;",
        );
        assert_eq!(replay.tables["user_tags"].primary, ["user_id", "tag_id"]);
        assert_eq!(replay.tables["people"].unique, [["email"]]);
        assert_eq!(replay.relations[0].to, "people.id");
    }

    #[test]
    fn columns_named_key_are_not_mysql_indexes() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001.sql",
            r#"CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE flags (key VARCHAR(255) NOT NULL UNIQUE, index INTEGER);
CREATE TABLE users (
    id INT PRIMARY KEY,
    email VARCHAR(255),
    name VARCHAR(255),
    2fa_code CHAR(6),
    KEY (email),
    KEY by_code (2fa_code),
    KEY `by_name` (`name`(10)),
    INDEX by_both USING BTREE (email, name),
    INDEX folded ((lower(email)))
);
ALTER TABLE users ADD INDEX by_email (email), ADD KEY USING HASH (name), ADD key ENUM('a', 'b');"#,
        );
        assert_eq!(
            columns(&replay, "settings"),
            [("key".into(), "TEXT".into(), false), ("value".into(), "TEXT".into(), false)]
        );
        assert_eq!(replay.tables["settings"].primary, ["key"]);
        assert_eq!(
            columns(&replay, "flags"),
            [("key".into(), "VARCHAR(255)".into(), false), ("index".into(), "INTEGER".into(), true)]
        );
        assert_eq!(replay.tables["flags"].unique, [["key"]]);
        let users: Vec<_> = replay.tables["users"].columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(users, ["id", "email", "name", "2fa_code", "key"]);
    }

    #[test]
    fn recognizes_schema_files() {
        assert!(is_schema_file("apps/api/prisma/migrations/0001_init/migration.sql"));
        assert!(is_schema_file("db/schema.sql"));
        assert!(!is_schema_file("scripts/seed.sql"));
    }

    #[test]
    fn doubled_apostrophes_stay_inside_enum_values() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001/migration.sql",
            r#"CREATE TYPE "Mood" AS ENUM ('can''t', 'say''--;''', 'ready');
CREATE TABLE "Log" (mood "Mood");"#,
        );
        assert_eq!(replay.enums["Mood"], ["can't", "say'--;'", "ready"]);
        assert_eq!(replay.tables["Log"].line, 2);
    }

    #[test]
    fn function_bodies_are_not_replayed() {
        for (open, close) in [("$$", "$$"), ("$body$", "$body$"), ("$$BEGIN", "$$"), ("$é_1$", "$é_1$"), ("'", "'")] {
            let mut replay = Replay::default();
            replay.apply(
                "m/001.sql",
                &format!(
                    "CREATE TABLE users (id INT PRIMARY KEY);
CREATE OR REPLACE FUNCTION reset() RETURNS void AS {open}
  -- don't run it now
  PERFORM $1;
  DROP TABLE users;
  CREATE TABLE scratch (id INT);
{close} LANGUAGE plpgsql;
CREATE TABLE posts (id INT PRIMARY KEY);"
                )
                .replace("don't", if open == "'" { "do not" } else { "don't" }),
            );
            assert_eq!(replay.tables.keys().collect::<Vec<_>>(), ["posts", "users"], "{open}");
            assert_eq!(replay.tables["posts"].line, 8, "{open}");
        }
    }

    #[test]
    fn anonymous_blocks_are_replayed() {
        for block in ["DO $$ BEGIN", "DO $do$BEGIN", "DO LANGUAGE plpgsql $$ BEGIN", "DO LANGUAGE plpgsql $do$ BEGIN"] {
            let mut replay = Replay::default();
            let tag = if block.contains("$do$") { "$do$" } else { "$$" };
            replay.apply(
                "m/001.sql",
                &format!(
                    "CREATE TABLE users (id INT PRIMARY KEY);
{block}
  PERFORM 1;
  CREATE TABLE posts (id INT PRIMARY KEY, user_id INT);
  ALTER TABLE posts ADD CONSTRAINT author FOREIGN KEY (user_id) REFERENCES users(id);
EXCEPTION WHEN duplicate_object THEN null;
END {tag};
ALTER TABLE posts ADD COLUMN title TEXT;"
                ),
            );
            assert_eq!(replay.tables["posts"].line, 4, "{block}");
            assert_eq!(replay.tables["posts"].columns.len(), 3, "{block}");
            assert_eq!(replay.relations, [Relation { from: "posts.user_id".into(), to: "users.id".into(), on_delete: None }], "{block}");
        }
    }

    #[test]
    fn dollar_signs_outside_postgres_bodies_do_not_hide_tables() {
        for sql in [
            // The MySQL client ends routines with the delimiter it was given.
            "DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT 1; END
$$
CREATE PROCEDURE q() BEGIN SELECT 1; END
$$
DELIMITER ;
CREATE TABLE a (id INT);
DELIMITER $$
CREATE PROCEDURE r() BEGIN SELECT 1; END
$$
DELIMITER ;
CREATE TABLE b (id INT);",
            "CREATE TABLE a (id$x INT, x$$ INT, y$$ INT); SELECT $1, $2; CREATE TABLE b (id INT);",
            "CREATE TABLE $schema$.a (id INT); CREATE TABLE $schema$.b (id INT);",
            "CREATE TABLE a (id INT); SELECT $$ ; CREATE TABLE b (id INT);",
            "CREATE TABLE a (note TEXT DEFAULT '$$'); CREATE TABLE b (note TEXT DEFAULT '$$');",
        ] {
            let mut replay = Replay::default();
            replay.apply("m/001.sql", sql);
            assert_eq!(replay.tables.keys().collect::<Vec<_>>(), ["a", "b"], "{sql}");
        }
    }

    #[test]
    fn double_dash_inside_string_literal_does_not_corrupt_following_statements() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001/migration.sql",
            r#"
CREATE TABLE "Setting" (
    "id" INT PRIMARY KEY,
    "placeholder" TEXT NOT NULL DEFAULT '--', -- ignore 'unclosed
    "label" TEXT NOT NULL
);
/* -- keep counting lines */
CREATE TABLE "Audit" ("id" INT PRIMARY KEY);
"#,
        );
        assert_eq!(
            columns(&replay, "Setting"),
            [
                ("id".into(), "INT".into(), false),
                ("placeholder".into(), "TEXT".into(), false),
                ("label".into(), "TEXT".into(), false),
            ]
        );
        assert_eq!(replay.tables["Audit"].line, 8);
    }

    #[test]
    fn table_rename_updates_existing_relations() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001/migration.sql",
            r#"
CREATE TABLE "Org" ("id" INT PRIMARY KEY);
CREATE TABLE "User" ("id" INT PRIMARY KEY, "org_id" INT REFERENCES "Org"("id"));
CREATE TABLE "Post" ("id" INT PRIMARY KEY, "author_id" INT REFERENCES "User"("id") ON DELETE CASCADE);
"#,
        );
        replay.apply("m/0002/migration.sql", r#"ALTER TABLE "User" RENAME TO "Account";"#);
        assert!(!replay.tables.contains_key("User"));
        assert!(replay.tables.contains_key("Account"));
        assert_eq!(
            replay.relations,
            [
                Relation { from: "Account.org_id".into(), to: "Org.id".into(), on_delete: None },
                Relation {
                    from: "Post.author_id".into(),
                    to: "Account.id".into(),
                    on_delete: Some("Cascade".into()),
                },
            ]
        );
    }

    #[test]
    fn numbered_migrations_are_replayed_in_numeric_order() {
        let order = |files: &[&str]| {
            let files: BTreeMap<String, String> = files.iter().map(|f| (f.to_string(), String::new())).collect();
            in_migration_order(files.iter()).into_iter().map(|(file, _)| file.clone()).collect::<Vec<_>>()
        };
        for expected in [
            &["m/1_a.up.sql", "m/2_b.up.sql", "m/10_c.up.sql"][..],
            &["m/0_a.sql", "m/01_b.sql", "m/2_c.sql", "m/010_d.sql"],
            &["m/V1__a.sql", "m/V1_1__b.sql", "m/V1.2__c.sql", "m/V1_10__d.sql", "m/V2__1st.sql", "m/V10__e.sql", "m/R__view.sql"],
            &["m/1.sql", "m/1.2.0.sql", "m/1.10.0.sql", "m/2.sql"],
            // The same version keeps the order of the names.
            &["m/2_a.down.sql", "m/2_a.up.sql", "m/10_b.down.sql", "m/10_b.up.sql"],
            // Dates already sort by name, with or without a time.
            &["m/7_a.sql", "m/20230102120000_b.sql", "m/20230103_c.sql", "m/20230103120000_d.sql"],
            &["m/V20230103__a.sql", "m/V20230102120000__b.sql", "m/V99999999999999999999999__c.sql"],
            // Other files and folders keep their place, such as a dump of the final schema.
            &["a/2_z.sql", "a/10_a.sql", "a/3/1.sql", "a/schema.sql", "b/1_x.sql", "b/view.sql"],
            &["m/10_a/migration.sql", "m/2_b/migration.sql"],
        ] {
            assert_eq!(order(expected), expected);
        }
    }

    #[test]
    fn a_tenth_migration_changes_the_table_of_the_second() {
        let folder = "src/main/resources/db/migration";
        let model = model(&[
            (&format!("{folder}/V1__orders.sql"), "CREATE TABLE orders (id INT PRIMARY KEY);"),
            (&format!("{folder}/V2__users.sql"), "CREATE TABLE users (id INT PRIMARY KEY, name TEXT);"),
            (&format!("{folder}/V10__email.sql"), "ALTER TABLE users ADD COLUMN email TEXT;"),
            (&format!("{folder}/V11__name.sql"), "ALTER TABLE users DROP COLUMN name;"),
        ]);
        assert_eq!(rows(&model, "users"), ["id INT", "email TEXT?"]);
    }
}
