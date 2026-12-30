//! Drizzle ORM PostgreSQL `pgTable` declarations: tables, columns, primary keys,
//! nullability, uniqueness and direct foreign keys.

use super::{
    data_links::Kind,
    js::{self, Source},
    model::{Column, Model, Table},
    orm::{self, Context, Draft, Reference},
};
use std::{collections::BTreeMap, ops::Range};

const MODULE: &str = "drizzle-orm/pg-core";

/// A direct `.references(() => otherTable.col)` link waiting until every table is known.
struct PendingFk {
    from: usize,
    file: String,
    field: String,
    target_var: String,
    target_prop: String,
    optional: bool,
    on_delete: Option<String>,
}

struct TableMeta {
    var_name: Option<String>,
    /// Property key in the `pgTable` columns object → database column name.
    prop_to_col: BTreeMap<String, String>,
}

pub(super) fn scan(context: &Context, model: &mut Model) {
    let mut drafts: Vec<Draft> = Vec::new();
    let mut metas: Vec<TableMeta> = Vec::new();
    let mut pending: Vec<PendingFk> = Vec::new();

    for (file, source) in context.scripts.mentioning(&[MODULE]) {
        if !source.imports.values().any(|&(module, _)| module == MODULE) {
            continue;
        }
        scan_file(file, source, context, &mut drafts, &mut metas, &mut pending);
    }

    for fk in pending {
        let Some(to) = orm::find(&drafts, &fk.file, |d| {
            let idx = drafts
                .iter()
                .position(|cand| std::ptr::eq(cand, d))
                .unwrap_or(usize::MAX);
            metas
                .get(idx)
                .and_then(|m| m.var_name.as_deref())
                .is_some_and(|v| v == fk.target_var)
                || d.name == fk.target_var
        }) else {
            continue;
        };
        let target_col = metas[to]
            .prop_to_col
            .get(&fk.target_prop)
            .cloned()
            .or_else(|| {
                drafts[to]
                    .table
                    .columns
                    .iter()
                    .find(|c| c.name == fk.target_prop)
                    .map(|c| c.name.clone())
            });
        let Some(target_col) = target_col else {
            continue;
        };
        drafts[fk.from].links.push(Reference {
            fields: vec![fk.field],
            to,
            references: vec![target_col],
            kind: Kind::Reference,
            cardinality: "N:1",
            optional: fk.optional,
            on_delete: fk.on_delete,
        });
    }

    orm::commit(drafts, model);
}

fn scan_file(
    file: &str,
    source: &Source,
    context: &Context,
    drafts: &mut Vec<Draft>,
    metas: &mut Vec<TableMeta>,
    pending: &mut Vec<PendingFk>,
) {
    let mut i = 0;
    while i < source.t.len() {
        // Look for `callee(` where `callee` resolves to `drizzle-orm/pg-core::pgTable`.
        let Some((path, open, call_line)) = call_at(source, i) else {
            i += 1;
            continue;
        };
        if source.origin(&path) != Some((MODULE, "pgTable".to_string())) {
            i += 1;
            continue;
        }
        let close = source.close(open);
        let args = source.arguments(open);
        if args.len() < 2 {
            i = close + 1;
            continue;
        }
        let Some(table_name) = source.string(&args[0]) else {
            i = close + 1;
            continue;
        };
        if table_name.is_empty() || !source.punct(args[1].start, "{") {
            i = close + 1;
            continue;
        }

        let var_name = assigned_variable(source, i);
        let store = (context.store)(file).or_else(|| Some("PostgreSQL".to_string()));
        let mut draft = Draft {
            name: table_name.to_string(),
            table: Table {
                source: "drizzle".to_string(),
                file: file.to_string(),
                line: call_line,
                store,
                ..Table::default()
            },
            ..Draft::default()
        };
        let mut prop_to_col = BTreeMap::new();
        let draft_idx = drafts.len();

        for entry in source.entries(args[1].start) {
            if entry.key == "..." {
                continue;
            }
            if let Some((col, col_meta)) = parse_column(source, entry.key, entry.line, &entry.value) {
                let col_name = col.name.clone();
                prop_to_col.insert(entry.key.to_string(), col_name.clone());
                if col_name != entry.key {
                    draft.table.aliases.insert(entry.key.to_string(), col_name.clone());
                }
                draft.add(col);
                if col_meta.primary && !draft.table.primary.contains(&col_name) {
                    draft.table.primary.push(col_name.clone());
                }
                if col_meta.unique {
                    draft.unique(vec![col_name.clone()]);
                }
                if let Some((target_var, target_prop, on_delete)) = col_meta.fk {
                    pending.push(PendingFk {
                        from: draft_idx,
                        file: file.to_string(),
                        field: col_name,
                        target_var,
                        target_prop,
                        optional: !col_meta.not_null && !col_meta.primary,
                        on_delete,
                    });
                }
            }
        }

        drafts.push(draft);
        metas.push(TableMeta { var_name, prop_to_col });
        i = close + 1;
    }
}

struct ColMeta {
    primary: bool,
    not_null: bool,
    unique: bool,
    fk: Option<(String, String, Option<String>)>,
}

/// Parses `ident` or `ns.ident` immediately followed by `(`.
fn call_at(source: &Source, start: usize) -> Option<(String, usize, usize)> {
    let first = source.t.get(start)?;
    if first.kind != js::Kind::Word || first.text.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    if start > 0 && source.punct(start - 1, ".") {
        return None;
    }
    let mut path = first.text.to_string();
    let mut cur = start + 1;
    while source.punct(cur, ".") {
        let next = source.t.get(cur + 1)?;
        if next.kind != js::Kind::Word {
            return None;
        }
        path.push('.');
        path.push_str(next.text);
        cur += 2;
    }
    if source.punct(cur, "(") {
        Some((path, cur, first.line))
    } else {
        None
    }
}

/// Finds `const users = pgTable(...)` variable name before `call_start`.
fn assigned_variable(source: &Source, call_start: usize) -> Option<String> {
    if call_start < 2 || !source.punct(call_start - 1, "=") {
        return None;
    }
    let var = source.t.get(call_start - 2)?;
    if var.kind == js::Kind::Word && !var.text.starts_with(|c: char| c.is_ascii_digit()) {
        Some(var.text.to_string())
    } else {
        None
    }
}

fn parse_column(source: &Source, prop_key: &str, line: usize, value: &Range<usize>) -> Option<(Column, ColMeta)> {
    let (builder_path, open, _) = call_at(source, value.start)?;
    let (module, builder_name) = source.origin(&builder_path)?;
    if module != MODULE {
        return None;
    }
    let args = source.arguments(open);
    let col_name = match args.first() {
        None => prop_key.to_string(),
        Some(first) if source.punct(first.start, "{") => prop_key.to_string(),
        Some(first) => {
            let name = source.string(first)?;
            if name.is_empty() {
                return None;
            }
            name.to_string()
        }
    };

    let mut primary = false;
    let mut not_null = false;
    let mut unique = false;
    let mut fk: Option<(String, String, Option<String>)> = None;

    let mut cur = source.close(open) + 1;
    while cur < value.end {
        if !source.punct(cur, ".") {
            break;
        }
        let Some(method) = source.t.get(cur + 1) else {
            break;
        };
        if method.kind != js::Kind::Word {
            break;
        }
        let method_open = cur + 2;
        if !source.punct(method_open, "(") {
            break;
        }
        let method_close = source.close(method_open);
        let method_args = source.arguments(method_open);
        match method.text {
            "primaryKey" => primary = true,
            "notNull" => not_null = true,
            "unique" => unique = true,
            "references" => {
                if let Some(first_arg) = method_args.first()
                    && let Some((target_var, target_prop)) = parse_reference_target(source, first_arg)
                {
                    let on_delete = method_args
                        .get(1)
                        .filter(|a| source.punct(a.start, "{"))
                        .and_then(|opts| source.entry(opts, "onDelete"))
                        .and_then(|v| source.string(&v))
                        .and_then(orm::on_delete);
                    fk = Some((target_var, target_prop, on_delete));
                }
            }
            _ => {}
        }
        cur = method_close + 1;
    }

    let col = Column {
        name: col_name,
        ty: builder_name,
        optional: !not_null && !primary,
        line,
        object_id: false,
    };
    Some((
        col,
        ColMeta {
            primary,
            not_null,
            unique,
            fk,
        },
    ))
}

/// Parses `() => users.id` into `("users", "id")`.
fn parse_reference_target(source: &Source, range: &Range<usize>) -> Option<(String, String)> {
    let start = range
        .clone()
        .rfind(|&i| source.punct(i, "=>"))
        .map_or(range.start, |i| i + 1);
    let body = start..range.end;
    let path = source.path(&body)?;
    let (var, prop) = path.split_once('.')?;
    if prop.contains('.') || var.is_empty() || prop.is_empty() {
        return None;
    }
    Some((var.to_string(), prop.to_string()))
}
