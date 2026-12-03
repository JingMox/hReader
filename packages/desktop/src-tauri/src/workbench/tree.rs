//! Workspace directory-tree scan: recursively collects directories and `.html`/`.htm` documents, skipping hidden dirs and build artifacts.
//!
//! Asset folding (D10): a page's assets are its same-named `<name>_files/` or
//! `<name>.assets/` directory, and — when a directory contains exactly one HTML
//! file — every other entry in that directory. Asset-attaching only happens for
//! subdirectories that are `clean` (fully scanned and containing no HTML of
//! their own). A directory whose sole document is `index.html` collapses into a
//! single `page-folder` node.
//!
//! Symlinks are never followed (D29, same as the watcher's
//! `followSymlinks: false`): every link is a hidden non-document leaf.

use std::cmp::Ordering;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;

const MAX_TREE_DEPTH: usize = 8;
const MAX_TREE_NODES: usize = 2000;
/// `<title>` lives in `<head>`; a bounded prefix keeps scanning linear even
/// when every folded page-folder points at a multi-MB HTML file.
const TITLE_SCAN_LIMIT: u64 = 64 * 1024;

/// Node kinds of the left file tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TreeEntryKind {
    Dir,
    File,
    /// A directory that contains exactly `index.html` plus its assets; it is
    /// rendered as one page entry instead of an expandable folder.
    #[serde(rename = "page-folder")]
    PageFolder,
}

/// Left workspace directory-tree node (supports arbitrarily nested folders and HTML notes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    pub kind: TreeEntryKind,
    pub children: Vec<TreeNode>,
    /// Entries hidden in the default view: for a page/page-folder these are its
    /// resources, listed under the expandable marker; never openable documents.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<TreeNode>,
    /// `page-folder` display label: the index page's `<title>`, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// `page-folder`: workspace-relative path of the `index.html` it opens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// `true` = a non-HTML file node: shown only under "show all files" or inside
    /// an asset listing, and opens with the system default application.
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn should_skip_entry_name(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "target" | "dist")
}

fn join_rel(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_string()
    } else {
        format!("{prefix}/{name}")
    }
}

/// Traversal counters: `remaining` is the node budget; `dirs_read` and
/// `entries_seen` exist so tests can prove every directory is visited once.
#[derive(Debug, Default)]
struct ScanBudget {
    remaining: usize,
    dirs_read: usize,
    entries_seen: usize,
}

/// What a scanned directory contributes to its parent. `clean` means "fully
/// scanned and no HTML found anywhere inside" — the only condition under which
/// a directory may fold into a page's `assets` (unreadable or budget-truncated
/// directories are never claimed).
#[derive(Debug, Default)]
struct DirScan {
    node: Option<TreeNode>,
    clean: bool,
}

/// Recursively scan the workspace, returning a nested directory tree ordered "folders first, then alphabetical" (only directories and `.html`/`.htm` files).
pub fn scan_workspace_tree(workspace: &Path) -> Vec<TreeNode> {
    scan_workspace_tree_stats(workspace).0
}

fn scan_workspace_tree_stats(workspace: &Path) -> (Vec<TreeNode>, ScanBudget) {
    let mut budget = ScanBudget {
        remaining: MAX_TREE_NODES,
        ..ScanBudget::default()
    };
    let scan = scan_dir(workspace, "", 0, &mut budget);
    let tree = match scan.node {
        // A workspace root that is itself a foldable page directory collapses
        // to one entry; otherwise the root's contents are the top-level list.
        Some(node) if node.kind == TreeEntryKind::PageFolder => vec![node],
        Some(node) => node.children,
        None => Vec::new(),
    };
    (tree, budget)
}

fn dir_name_of(path: &Path, rel: &str) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| rel.to_string())
}

fn dir_node(name: String, rel: String, children: Vec<TreeNode>) -> TreeNode {
    TreeNode {
        name,
        path: rel,
        kind: TreeEntryKind::Dir,
        children,
        assets: Vec::new(),
        title: None,
        entry: None,
        hidden: false,
    }
}

fn file_node(name: String, rel: String, hidden: bool, assets: Vec<TreeNode>) -> TreeNode {
    TreeNode {
        name,
        path: rel,
        kind: TreeEntryKind::File,
        children: Vec::new(),
        assets,
        title: None,
        entry: None,
        hidden,
    }
}

fn is_index_page(name: &str) -> bool {
    name.eq_ignore_ascii_case("index.html") || name.eq_ignore_ascii_case("index.htm")
}

/// `<stem>_files` / `<stem>.assets` (case-insensitive) -> `<stem>`; the stem must
/// be non-empty, so `a_files` matches `a.html` but bare `_files` matches nothing.
fn asset_dir_stem(name: &str) -> Option<&str> {
    for suffix in ["_files", ".assets"] {
        if name.len() > suffix.len()
            && name[name.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
        {
            return Some(&name[..name.len() - suffix.len()]);
        }
    }
    None
}

fn file_stem_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(pos) => &name[..pos],
        None => name,
    }
}

fn find_ascii_ci(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    haystack
        .get(from..)?
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle))
        .map(|pos| pos + from)
}

/// Parse `&#[0-9]+;` or `&#[xX][0-9a-fA-F]+;` at `start` (the `&`), returning
/// the decoded character and the index right after the `;`. Malformed
/// references, digit overflow and non-scalar values (surrogates, above
/// U+10FFFF) fail — the caller then keeps the raw text, the same treatment
/// invalid decimal references get. NUL decodes to U+FFFD as in HTML itself.
fn parse_numeric_entity(bytes: &[u8], start: usize) -> Option<(char, usize)> {
    // The caller only checks bytes[start] == '&'; the '#' is required here.
    if bytes.get(start + 1) != Some(&b'#') {
        return None;
    }
    let mut i = start + 2;
    let radix = match bytes.get(i) {
        Some(b'x') | Some(b'X') => {
            i += 1;
            16
        }
        _ => 10,
    };
    let digit_start = i;
    while bytes.get(i).is_some_and(|b| {
        if radix == 16 {
            b.is_ascii_hexdigit()
        } else {
            b.is_ascii_digit()
        }
    }) {
        i += 1;
    }
    if i == digit_start || bytes.get(i) != Some(&b';') {
        return None;
    }
    let digits = std::str::from_utf8(&bytes[digit_start..i]).ok()?;
    let value = u32::from_str_radix(digits, radix).ok()?;
    let ch = if value == 0 {
        '\u{FFFD}'
    } else {
        char::from_u32(value)?
    };
    Some((ch, i + 1))
}

/// Parse `&name;` at `start` (the `&`) for the small named set the reader
/// decodes, returning the decoded character and the index right after `;`.
/// The `;` is required, matching the strictness numeric references get.
fn parse_named_entity(bytes: &[u8], start: usize) -> Option<(char, usize)> {
    const NAMED: [(&[u8], char); 6] = [
        (b"nbsp", ' '),
        (b"amp", '&'),
        (b"lt", '<'),
        (b"gt", '>'),
        (b"quot", '"'),
        (b"apos", '\''),
    ];
    for (name, ch) in NAMED {
        let end = start + 1 + name.len();
        if bytes.get(start + 1..end) == Some(name) && bytes.get(end) == Some(&b';') {
            return Some((ch, end + 1));
        }
    }
    None
}

/// Decode the entities a `<title>` may carry in one left-to-right pass: at
/// each `&`, try a numeric reference, then the named set; a match emits the
/// decoded character and scanning resumes after the `;`, so the output is
/// never rescanned — `&#38;lt;` stays `&lt;` (HTML semantics) rather than
/// collapsing to `<`, and `&amp;lt;` stays `&lt;` too. A reference without
/// its `;` (`&#65`, `&amp`) or a malformed/non-scalar numeric stays literal
/// on purpose — the same strictness the named entities have always had.
fn decode_title_entities(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let parsed = parse_numeric_entity(bytes, i).or_else(|| parse_named_entity(bytes, i));
            if let Some((ch, end)) = parsed {
                out.push_str(&raw[copied..i]);
                out.push(ch);
                copied = end;
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&raw[copied..]);
    out
}

/// Best-effort `<title>` extraction for a folded page directory: bounded read,
/// ASCII-case-insensitive tag scan, entity decode, whitespace collapse.
fn html_page_title(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(TITLE_SCAN_LIMIT).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let bytes = text.as_bytes();
    // `<title` may also prefix `<titlex>`; require a tag delimiter right after.
    let mut from = 0;
    let open = loop {
        let idx = find_ascii_ci(bytes, b"<title", from)?;
        match bytes.get(idx + 6) {
            None | Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')
            | Some(b'/') => break idx,
            _ => from = idx + 6,
        }
    };
    let open_end = find_ascii_ci(bytes, b">", open)?;
    let close = find_ascii_ci(bytes, b"</title", open_end + 1)?;
    let title = decode_title_entities(&text[open_end + 1..close])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        None
    } else {
        Some(title)
    }
}

fn scan_dir(dir: &Path, rel: &str, depth: usize, budget: &mut ScanBudget) -> DirScan {
    let truncated = || DirScan {
        node: Some(dir_node(dir_name_of(dir, rel), rel.to_string(), Vec::new())),
        clean: false,
    };
    if depth >= MAX_TREE_DEPTH || budget.remaining == 0 {
        return truncated();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return truncated();
    };
    budget.dirs_read += 1;

    let mut subdirs: Vec<(String, PathBuf, String)> = Vec::new();
    let mut html_files: Vec<(String, PathBuf, String)> = Vec::new();
    let mut other_files: Vec<(String, String)> = Vec::new();
    for entry in entries.flatten() {
        budget.entries_seen += 1;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if should_skip_entry_name(&name) {
            continue;
        }
        let path = entry.path();
        let entry_rel = join_rel(rel, &name);
        // Never follow symlinks (watcher parity: `followSymlinks: false`): a
        // link becomes a hidden leaf whatever it points at — neither a
        // directory to descend into nor a document to open.
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            other_files.push((name, entry_rel));
        } else if file_type.is_dir() {
            subdirs.push((name, path, entry_rel));
        } else if file_type.is_file() {
            if is_html_file(&path) {
                html_files.push((name, path, entry_rel));
            } else {
                other_files.push((name, entry_rel));
            }
        }
    }
    // Deterministic claim order: when two pages share a stem (a.html/a.htm),
    // the alphabetically-first page wins the named asset directory.
    html_files.sort_by(|a, b| {
        a.0.to_lowercase()
            .cmp(&b.0.to_lowercase())
            .then_with(|| a.0.cmp(&b.0))
    });

    let html_count = html_files.len();
    // A directory's own pages claim their nodes before ANY resource —
    // subdirectory or loose file — can take budget: claimed entries may fold
    // into a page's assets, so an asset flood truncates the listing, it must
    // not evict the documents. When the budget cannot fit every page, the
    // first pages in sort order survive and the scan is flagged incomplete.
    let pages_fit = html_count.min(budget.remaining);
    budget.remaining -= pages_fit;

    // Each subdirectory is scanned exactly once; the emitted node is then
    // either kept as a child or moved into a page's asset list.
    let mut scanned: Vec<DirScan> = Vec::with_capacity(subdirs.len());
    let mut sub_names: Vec<String> = Vec::with_capacity(subdirs.len());
    let mut complete = pages_fit == html_count;
    for (name, path, entry_rel) in subdirs {
        if budget.remaining == 0 {
            complete = false;
            break;
        }
        budget.remaining -= 1;
        sub_names.push(name);
        scanned.push(scan_dir(&path, &entry_rel, depth + 1, budget));
    }
    let all_subs_clean = scanned.iter().all(|s| s.clean);

    let mut children: Vec<TreeNode> = Vec::new();
    if html_count == 1 {
        // D10 rule 2: the sole HTML file claims every other entry, provided a
        // claimed subdirectory is `clean` (no HTML of its own, fully scanned).
        // Its node budget was already claimed before the subdirectory scans.
        let (name, path, entry_rel) = html_files.swap_remove(0);
        let mut page_assets: Vec<TreeNode> = Vec::new();
        for scan in scanned {
            match scan.node {
                Some(node) if scan.clean => page_assets.push(node),
                Some(node) => children.push(node),
                None => {}
            }
        }
        for (fname, frel) in other_files {
            if budget.remaining == 0 {
                complete = false;
                break;
            }
            budget.remaining -= 1;
            page_assets.push(file_node(fname, frel, true, Vec::new()));
        }
        page_assets.sort_by(compare_tree_nodes);
        if pages_fit < html_count {
            complete = false;
        } else if is_index_page(&name) && children.is_empty() {
            // The whole directory is one page plus its resources: collapse it.
            let page = file_node(name, entry_rel.clone(), false, Vec::new());
            return DirScan {
                node: Some(TreeNode {
                    name: dir_name_of(dir, rel),
                    path: rel.to_string(),
                    kind: TreeEntryKind::PageFolder,
                    children: vec![page],
                    assets: page_assets,
                    title: html_page_title(&path),
                    entry: Some(entry_rel),
                    hidden: false,
                }),
                clean: false,
            };
        } else {
            children.push(file_node(name, entry_rel, false, page_assets));
        }
    } else {
        // 0 or 2+ HTML files: named `<stem>_files`/`<stem>.assets` directories
        // still fold into their page; everything else keeps its place. The
        // page node budget was already claimed before the subdirectory
        // scans, so only the `pages_fit` survivors take part here — a dropped
        // page's named directory keeps its place like any other.
        let mut sub_owner: Vec<Option<usize>> = vec![None; scanned.len()];
        for (hidx, (name, _path, _rel)) in html_files.iter().take(pages_fit).enumerate() {
            let stem = file_stem_of(name);
            for (idx, scan) in scanned.iter().enumerate() {
                if sub_owner[idx].is_none()
                    && scan.clean
                    && asset_dir_stem(&sub_names[idx]).is_some_and(|s| s.eq_ignore_ascii_case(stem))
                {
                    sub_owner[idx] = Some(hidx);
                }
            }
        }
        for (hidx, (name, _path, entry_rel)) in html_files.iter().take(pages_fit).enumerate() {
            let mut page_assets: Vec<TreeNode> = Vec::new();
            for (idx, scan) in scanned.iter_mut().enumerate() {
                if sub_owner[idx] == Some(hidx) {
                    if let Some(node) = scan.node.take() {
                        page_assets.push(node);
                    }
                }
            }
            page_assets.sort_by(compare_tree_nodes);
            children.push(file_node(
                name.clone(),
                entry_rel.clone(),
                false,
                page_assets,
            ));
        }
        for scan in scanned {
            if let Some(node) = scan.node {
                children.push(node);
            }
        }
        for (fname, frel) in other_files {
            if budget.remaining == 0 {
                complete = false;
                break;
            }
            budget.remaining -= 1;
            children.push(file_node(fname, frel, true, Vec::new()));
        }
    }

    children.sort_by(compare_tree_nodes);
    let clean = complete && html_count == 0 && all_subs_clean;
    DirScan {
        node: Some(dir_node(dir_name_of(dir, rel), rel.to_string(), children)),
        clean,
    }
}

fn compare_tree_nodes(a: &TreeNode, b: &TreeNode) -> Ordering {
    let rank = |k: TreeEntryKind| match k {
        TreeEntryKind::Dir => 0u8,
        // A folded page directory renders as a document entry, not a folder.
        TreeEntryKind::PageFolder | TreeEntryKind::File => 1u8,
    };
    rank(a.kind)
        .cmp(&rank(b.kind))
        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        .then_with(|| a.name.cmp(&b.name))
}

fn collect_files_from_tree(nodes: &[TreeNode], out: &mut Vec<String>) {
    for node in nodes {
        if node.hidden {
            continue;
        }
        match node.kind {
            TreeEntryKind::Dir | TreeEntryKind::PageFolder => {
                collect_files_from_tree(&node.children, out);
            }
            TreeEntryKind::File => out.push(node.path.clone()),
        }
        // Pages carry resources in `assets`; an HTML file must never hide there,
        // but recurse defensively so a contract slip cannot drop a document.
        collect_files_from_tree(&node.assets, out);
    }
}

/// Enumerate the relative paths of every `.html`/`.htm` document in the workspace's nested subdirectories (sorted output).
pub fn list_html_files(workspace: &Path) -> Vec<String> {
    let tree = scan_workspace_tree(workspace);
    let mut files = Vec::new();
    collect_files_from_tree(&tree, &mut files);
    files.sort();
    files
}

pub fn is_html_file(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        extension.eq_ignore_ascii_case("html") || extension.eq_ignore_ascii_case("htm")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_ws(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hr-wb-tree-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write(path: &Path) {
        fs::write(path, "<p>x</p>").expect("write file");
    }

    fn tree_names(nodes: &[TreeNode]) -> Vec<&str> {
        nodes.iter().map(|n| n.name.as_str()).collect()
    }

    #[test]
    fn list_html_files_filters_hidden_and_sorts() {
        let dir = temp_ws("files");
        fs::create_dir_all(dir.join(".hreader")).expect("dot dir");
        fs::create_dir_all(dir.join("notes")).expect("notes dir");
        fs::write(dir.join(".hreader/internal.html"), "").expect("write dot");
        fs::write(dir.join("b.html"), "").expect("write b");
        fs::write(dir.join("a.htm"), "").expect("write a");
        fs::write(dir.join("ignore.txt"), "").expect("write txt");
        fs::write(dir.join("notes/sub.html"), "").expect("write sub");

        let found = list_html_files(&dir);
        assert_eq!(found, vec!["a.htm", "b.html", "notes/sub.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// D10 rule 2: a directory with a single HTML file folds every other entry
    /// (HTML-free subdirectories included) into that page's assets.
    #[test]
    fn single_html_dir_folds_siblings_into_page_assets() {
        let dir = temp_ws("tree");
        fs::create_dir_all(dir.join("system/paper/deep")).expect("deep dir");
        fs::create_dir_all(dir.join("empty_folder")).expect("empty dir");
        fs::create_dir_all(dir.join(".hidden_dir")).expect("hidden dir");
        fs::create_dir_all(dir.join("node_modules/pkg")).expect("node_modules dir");
        fs::write(dir.join("root.html"), "").expect("root html");
        fs::write(dir.join("readme.txt"), "").expect("txt");
        fs::write(dir.join("system/paper/deep/note.html"), "").expect("deep note");
        fs::write(dir.join("node_modules/pkg/skip.html"), "").expect("skip nm");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["system", "root.html"]);
        // `system` still holds an HTML page -> normal directory child.
        assert_eq!(tree[0].kind, TreeEntryKind::Dir);
        assert_eq!(tree[0].children[0].name, "paper");
        assert_eq!(tree[0].children[0].children[0].name, "deep");
        assert_eq!(
            tree[0].children[0].children[0].children[0].path,
            "system/paper/deep/note.html"
        );
        // `empty_folder` and `readme.txt` are HTML-free -> page assets.
        assert_eq!(tree[1].kind, TreeEntryKind::File);
        assert_eq!(
            tree_names(&tree[1].assets),
            vec!["empty_folder", "readme.txt"]
        );
        assert_eq!(tree[1].assets[0].kind, TreeEntryKind::Dir);
        assert!(tree[1].assets[1].hidden);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn browser_save_as_dir_folds_into_matching_page() {
        let dir = temp_ws("save-as");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        fs::create_dir_all(dir.join("a_files/img")).expect("a_files");
        fs::write(dir.join("a_files/style.css"), "css").expect("css");
        fs::write(dir.join("a_files/img/logo.png"), "png").expect("png");
        fs::create_dir_all(dir.join("b_files")).expect("b_files");
        fs::write(dir.join("b_files/x.css"), "css").expect("b css");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["a.html", "b.html"]);
        let (a, b) = (&tree[0], &tree[1]);
        assert_eq!(tree_names(&a.assets), vec!["a_files"]);
        assert_eq!(a.assets[0].kind, TreeEntryKind::Dir);
        assert_eq!(tree_names(&a.assets[0].children), vec!["img", "style.css"]);
        assert!(a.assets[0].children[1].hidden);
        assert_eq!(tree_names(&b.assets), vec!["b_files"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dot_assets_dir_folds_into_matching_page() {
        let dir = temp_ws("dot-assets");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        fs::create_dir_all(dir.join("a.assets")).expect("a.assets");
        fs::write(dir.join("a.assets/app.js"), "js").expect("js");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["a.html", "b.html"]);
        assert_eq!(tree_names(&tree[0].assets), vec!["a.assets"]);
        assert!(tree[1].assets.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unclaimed_named_dir_stays_a_normal_child() {
        let dir = temp_ws("unclaimed");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        // `c_files` belongs to no page; it remains a visible directory.
        fs::create_dir_all(dir.join("c_files")).expect("c_files");
        fs::write(dir.join("c_files/x.css"), "css").expect("css");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["c_files", "a.html", "b.html"]);
        assert_eq!(tree[0].kind, TreeEntryKind::Dir);
        assert!(tree[1].assets.is_empty());
        assert!(tree[2].assets.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A directory whose only document is `index.html` collapses to one
    /// page-folder entry titled by `<title>`; the rest are its assets.
    #[test]
    fn index_only_dir_collapses_into_page_folder() {
        let dir = temp_ws("page-folder");
        fs::create_dir_all(dir.join("site/assets/css")).expect("nested assets");
        fs::write(
            dir.join("site/index.html"),
            "<html><head><title>  My&nbsp;Page &amp; More </title></head></html>",
        )
        .expect("index");
        fs::write(dir.join("site/assets/css/main.css"), "css").expect("css");
        fs::write(dir.join("site/pic.png"), "png").expect("png");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::PageFolder);
        assert_eq!(node.name, "site");
        assert_eq!(node.path, "site");
        assert_eq!(node.title.as_deref(), Some("My Page & More"));
        assert_eq!(node.entry.as_deref(), Some("site/index.html"));
        assert_eq!(tree_names(&node.assets), vec!["assets", "pic.png"]);
        assert_eq!(node.children.len(), 1);
        assert_eq!(node.children[0].path, "site/index.html");
        assert_eq!(list_html_files(&dir), vec!["site/index.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn index_htm_also_collapses_and_missing_title_falls_back() {
        let dir = temp_ws("index-htm");
        fs::create_dir_all(dir.join("bare")).expect("bare");
        // No <title> in the file -> the page-folder label is the directory name.
        fs::write(dir.join("bare/INDEX.HTM"), "<p>no title</p>").expect("index");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        assert_eq!(tree[0].kind, TreeEntryKind::PageFolder);
        assert_eq!(tree[0].name, "bare");
        assert_eq!(tree[0].title, None);
        assert_eq!(tree[0].entry.as_deref(), Some("bare/INDEX.HTM"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dir_with_single_non_index_html_does_not_collapse() {
        let dir = temp_ws("no-fold");
        fs::create_dir_all(dir.join("doc/img")).expect("img dir");
        fs::write(dir.join("doc/note.html"), "<title>T</title>").expect("note");
        fs::write(dir.join("doc/img/p.png"), "png").expect("png");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["doc"]);
        let doc = &tree[0];
        assert_eq!(doc.kind, TreeEntryKind::Dir);
        assert_eq!(doc.children.len(), 1);
        let page = &doc.children[0];
        assert_eq!(page.kind, TreeEntryKind::File);
        assert_eq!(page.path, "doc/note.html");
        assert_eq!(tree_names(&page.assets), vec!["img"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A subdirectory that itself contains HTML blocks folding: the parent can
    /// no longer prove "everything else is resources", so it stays a directory.
    #[test]
    fn index_dir_with_html_bearing_subdir_stays_expanded() {
        let dir = temp_ws("mixed");
        fs::create_dir_all(dir.join("d/sub")).expect("sub");
        fs::write(dir.join("d/index.html"), "<title>T</title>").expect("index");
        fs::write(dir.join("d/sub/other.html"), "").expect("other");
        fs::write(dir.join("d/logo.png"), "png").expect("png");

        let tree = scan_workspace_tree(&dir);
        let d = &tree[0];
        assert_eq!(d.kind, TreeEntryKind::Dir);
        assert_eq!(tree_names(&d.children), vec!["sub", "index.html"]);
        let index = &d.children[1];
        // `logo.png` still folds into the page's own assets.
        assert_eq!(tree_names(&index.assets), vec!["logo.png"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A `_files` directory containing HTML is not an asset dir: its document
    /// stays reachable in the tree.
    #[test]
    fn files_dir_containing_html_is_not_folded_as_asset() {
        let dir = temp_ws("files-html");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        fs::create_dir_all(dir.join("a_files")).expect("a_files");
        fs::write(dir.join("a_files/inner.html"), "<title>I</title>").expect("inner");

        let tree = scan_workspace_tree(&dir);
        // Directories sort before files: a_files, then the two pages.
        assert_eq!(tree_names(&tree), vec!["a_files", "a.html", "b.html"]);
        assert!(tree[1].assets.is_empty());
        // `a_files` holds only inner.html (non-index) -> normal directory.
        assert_eq!(tree[0].kind, TreeEntryKind::Dir);
        assert_eq!(tree_names(&tree[0].children), vec!["inner.html"]);
        assert_eq!(
            list_html_files(&dir),
            vec!["a.html", "a_files/inner.html", "b.html"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Case-insensitive matching covers macOS's case-insensitive filesystem:
    /// `Report_Files` belongs to `report.html`, `A.ASSETS` to `a.html`.
    #[test]
    fn asset_dir_matching_is_case_insensitive() {
        let dir = temp_ws("case");
        write(&dir.join("a.html"));
        write(&dir.join("report.html"));
        fs::create_dir_all(dir.join("Report_Files")).expect("Report_Files");
        fs::write(dir.join("Report_Files/x.png"), "png").expect("png");
        fs::create_dir_all(dir.join("A.ASSETS")).expect("A.ASSETS");
        fs::write(dir.join("A.ASSETS/y.css"), "css").expect("css");

        let tree = scan_workspace_tree(&dir);
        let by_name = |n: &str| tree.iter().find(|t| t.name == n).expect(n);
        assert_eq!(
            tree_names(&by_name("report.html").assets),
            vec!["Report_Files"]
        );
        assert_eq!(tree_names(&by_name("a.html").assets), vec!["A.ASSETS"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unicode_and_spaced_names_fold_normally() {
        let dir = temp_ws("unicode");
        fs::write(dir.join("中文 页面 🚀.html"), "").expect("page");
        fs::write(dir.join("另一页.html"), "").expect("other");
        fs::create_dir_all(dir.join("中文 页面 🚀_files")).expect("assets dir");
        fs::write(dir.join("中文 页面 🚀_files/图片 📷.png"), "png").expect("png");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["中文 页面 🚀.html", "另一页.html"]);
        let page = &tree[0];
        assert_eq!(tree_names(&page.assets), vec!["中文 页面 🚀_files"]);
        assert_eq!(page.assets[0].children[0].name, "图片 📷.png");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_directories_and_empty_workspace_scan_cleanly() {
        let dir = temp_ws("empty");
        fs::create_dir_all(dir.join("empty_folder")).expect("empty");
        fs::create_dir_all(dir.join("pages")).expect("pages");
        fs::write(dir.join("pages/a.html"), "").expect("a");
        fs::write(dir.join("pages/b.html"), "").expect("b");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["empty_folder", "pages"]);
        assert_eq!(tree[0].kind, TreeEntryKind::Dir);
        assert!(tree[0].children.is_empty());
        let _ = fs::remove_dir_all(&dir);

        let bare = temp_ws("bare");
        assert!(scan_workspace_tree(&bare).is_empty());
        let _ = fs::remove_dir_all(&bare);
    }

    #[test]
    fn depth_cap_truncates_deep_directories() {
        let dir = temp_ws("depth");
        // 10-level chain; an HTML file at level 7 (visible) and 9 (beyond cap).
        let mut p = dir.clone();
        for i in 1..=10 {
            p = p.join(format!("d{i}"));
        }
        fs::create_dir_all(&p).expect("deep chain");
        fs::write(dir.join("d1/d2/d3/d4/d5/d6/d7/visible.html"), "").expect("visible");
        fs::write(dir.join("d1/d2/d3/d4/d5/d6/d7/d8/d9/too_deep.html"), "").expect("deep");

        let tree = scan_workspace_tree(&dir);
        let mut node = &tree[0];
        assert_eq!(node.name, "d1");
        for expected in ["d2", "d3", "d4", "d5", "d6", "d7"] {
            let next = node
                .children
                .iter()
                .find(|n| n.kind == TreeEntryKind::Dir)
                .expect("next level");
            assert_eq!(next.name, expected);
            node = next;
        }
        // d7 carries the visible page plus the capped d8 directory.
        assert_eq!(tree_names(&node.children), vec!["d8", "visible.html"]);
        assert!(node.children[0].children.is_empty());
        assert_eq!(
            list_html_files(&dir),
            vec!["d1/d2/d3/d4/d5/d6/d7/visible.html"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn node_budget_truncates_flat_file_lists() {
        let dir = temp_ws("budget");
        for i in 0..2100 {
            fs::write(dir.join(format!("f{i:04}.html")), "").expect("html");
        }
        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), MAX_TREE_NODES);
        let _ = fs::remove_dir_all(&dir);
    }

    /// The node budget truncates a page's asset listing, never the page
    /// itself: a single-HTML directory with more non-HTML entries than the
    /// budget allows must still emit its document.
    #[test]
    fn index_page_survives_when_assets_exceed_node_budget() {
        let dir = temp_ws("page-budget");
        let site = dir.join("big");
        fs::create_dir_all(&site).expect("site dir");
        fs::write(site.join("index.html"), "<title>T</title>").expect("index");
        for i in 0..2001 {
            fs::write(site.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::PageFolder);
        assert_eq!(node.entry.as_deref(), Some("big/index.html"));
        // Budget: 1 for the dir, 1 for the page, the rest on asset leaves.
        assert_eq!(node.assets.len(), MAX_TREE_NODES - 2);
        assert_eq!(list_html_files(&dir), vec!["big/index.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Same budget rule for a non-index page: the file node stays a visible
    /// child of its directory with a truncated asset list underneath.
    #[test]
    fn single_page_survives_when_assets_exceed_node_budget() {
        let dir = temp_ws("page-budget-nonindex");
        let site = dir.join("big");
        fs::create_dir_all(&site).expect("site dir");
        write(&site.join("note.html"));
        for i in 0..2001 {
            fs::write(site.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::Dir);
        assert_eq!(node.children.len(), 1);
        let page = &node.children[0];
        assert_eq!(page.kind, TreeEntryKind::File);
        assert!(!page.hidden);
        assert_eq!(page.path, "big/note.html");
        assert_eq!(page.assets.len(), MAX_TREE_NODES - 2);
        assert_eq!(list_html_files(&dir), vec!["big/note.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A claimed subdirectory is part of the page's assets too: its scan must
    /// not drain the node budget before the page claims its own node, or the
    /// document would drop out of the tree while its assets remain.
    #[test]
    fn page_survives_when_asset_subdir_drains_node_budget() {
        let dir = temp_ws("page-budget-subdir");
        let site = dir.join("big");
        let flood = site.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&site.join("note.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::Dir);
        // The flood listing truncates, but the page must still be emitted.
        assert_eq!(tree_names(&node.children), vec!["flood", "note.html"]);
        let page = &node.children[1];
        assert_eq!(page.kind, TreeEntryKind::File);
        assert!(!page.hidden);
        assert_eq!(page.path, "big/note.html");
        assert_eq!(list_html_files(&dir), vec!["big/note.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Same rule one level down: a page nested inside another page's
    /// directory still claims budget before the flood subdirectory beside it.
    #[test]
    fn nested_page_survives_when_asset_subdir_drains_node_budget() {
        let dir = temp_ws("page-budget-nested");
        let outer = dir.join("outer");
        let mid = outer.join("mid");
        let flood = mid.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&outer.join("outer.html"));
        write(&mid.join("mid.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let outer_node = &tree[0];
        assert_eq!(tree_names(&outer_node.children), vec!["mid", "outer.html"]);
        let mid_node = &outer_node.children[0];
        assert_eq!(tree_names(&mid_node.children), vec!["flood", "mid.html"]);
        assert_eq!(mid_node.children[1].path, "outer/mid/mid.html");
        assert_eq!(
            list_html_files(&dir),
            vec!["outer/mid/mid.html", "outer/outer.html"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A folder with several HTML files gets the same guarantee as #123's
    /// single-page folder: every page claims its node before the
    /// subdirectory scans, so a flood inside a subdirectory truncates the
    /// listing but cannot evict the documents.
    #[test]
    fn two_pages_survive_when_asset_subdir_drains_node_budget() {
        let dir = temp_ws("page-budget-subdir-multi2");
        let site = dir.join("big");
        let flood = site.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&site.join("a.html"));
        write(&site.join("b.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::Dir);
        // The flood listing truncates, but both pages must still be emitted.
        assert_eq!(
            tree_names(&node.children),
            vec!["flood", "a.html", "b.html"]
        );
        let (a, b) = (&node.children[1], &node.children[2]);
        assert_eq!(a.path, "big/a.html");
        assert_eq!(b.path, "big/b.html");
        assert!(!a.hidden && !b.hidden);
        assert_eq!(list_html_files(&dir), vec!["big/a.html", "big/b.html"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Same rule with three pages: the flood claims whatever budget the
    /// pages leave, never the pages themselves.
    #[test]
    fn three_pages_survive_when_asset_subdir_drains_node_budget() {
        let dir = temp_ws("page-budget-subdir-multi3");
        let site = dir.join("big");
        let flood = site.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&site.join("a.html"));
        write(&site.join("b.html"));
        write(&site.join("c.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let node = &tree[0];
        assert_eq!(node.kind, TreeEntryKind::Dir);
        assert_eq!(
            tree_names(&node.children),
            vec!["flood", "a.html", "b.html", "c.html"]
        );
        assert_eq!(
            list_html_files(&dir),
            vec!["big/a.html", "big/b.html", "big/c.html"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Boundary: when the remaining budget exactly covers a folder's pages,
    /// every page still fits — and nothing else does, not even the flood
    /// directory's own node.
    #[test]
    fn pages_fill_remaining_budget_exactly() {
        let dir = temp_ws("page-budget-exact");
        // Root pages consume the budget down to victim's dir node + 3 slots.
        for i in 0..(MAX_TREE_NODES - 4) {
            write(&dir.join(format!("r{i:04}.html")));
        }
        let victim = dir.join("victim");
        let flood = victim.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&victim.join("a.html"));
        write(&victim.join("b.html"));
        write(&victim.join("c.html"));
        for i in 0..100 {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        let victim_node = tree.iter().find(|n| n.name == "victim").expect("victim");
        assert_eq!(
            tree_names(&victim_node.children),
            vec!["a.html", "b.html", "c.html"]
        );
        let files = list_html_files(&dir);
        assert_eq!(files.len(), MAX_TREE_NODES - 1);
        for page in ["victim/a.html", "victim/b.html", "victim/c.html"] {
            assert!(files.contains(&page.to_string()), "{page}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// One slot short: only the first pages in sort order survive; the scan
    /// is flagged incomplete, same as a flood-truncated listing today.
    #[test]
    fn first_pages_in_sort_order_survive_when_budget_runs_short() {
        let dir = temp_ws("page-budget-short");
        // Root pages consume the budget down to victim's dir node + 2 slots.
        for i in 0..(MAX_TREE_NODES - 3) {
            write(&dir.join(format!("r{i:04}.html")));
        }
        let victim = dir.join("victim");
        fs::create_dir_all(&victim).expect("victim dir");
        write(&victim.join("a.html"));
        write(&victim.join("b.html"));
        write(&victim.join("c.html"));

        let tree = scan_workspace_tree(&dir);
        let victim_node = tree.iter().find(|n| n.name == "victim").expect("victim");
        // The first two pages in sort order keep their nodes; c.html drops.
        assert_eq!(tree_names(&victim_node.children), vec!["a.html", "b.html"]);
        let files = list_html_files(&dir);
        assert_eq!(files.len(), MAX_TREE_NODES - 1);
        assert!(files.contains(&"victim/a.html".to_string()));
        assert!(files.contains(&"victim/b.html".to_string()));
        assert!(!files.contains(&"victim/c.html".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    /// Multi-page folders keep their pages at every level of nesting: each
    /// folder claims its own documents before descending into children.
    #[test]
    fn nested_multi_page_dirs_survive_when_subdir_drains_node_budget() {
        let dir = temp_ws("page-budget-nested-multi");
        let outer = dir.join("outer");
        let mid = outer.join("mid");
        let flood = mid.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&outer.join("o1.html"));
        write(&outer.join("o2.html"));
        write(&mid.join("m1.html"));
        write(&mid.join("m2.html"));
        write(&mid.join("m3.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree.len(), 1);
        let outer_node = &tree[0];
        assert_eq!(
            tree_names(&outer_node.children),
            vec!["mid", "o1.html", "o2.html"]
        );
        let mid_node = &outer_node.children[0];
        assert_eq!(
            tree_names(&mid_node.children),
            vec!["flood", "m1.html", "m2.html", "m3.html"]
        );
        assert_eq!(
            list_html_files(&dir),
            vec![
                "outer/mid/m1.html",
                "outer/mid/m2.html",
                "outer/mid/m3.html",
                "outer/o1.html",
                "outer/o2.html"
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A pre-claimed page node is still emitted exactly once: the emitted
    /// node count equals the spent budget, never double counted.
    #[test]
    fn emitted_node_count_matches_spent_budget() {
        let dir = temp_ws("budget-accounting");
        let site = dir.join("big");
        let flood = site.join("flood");
        fs::create_dir_all(&flood).expect("flood dir");
        write(&site.join("a.html"));
        write(&site.join("b.html"));
        write(&site.join("c.html"));
        for i in 0..MAX_TREE_NODES {
            fs::write(flood.join(format!("res{i:04}.dat")), "x").expect("dat");
        }

        let (tree, stats) = scan_workspace_tree_stats(&dir);
        fn count_nodes(nodes: &[TreeNode]) -> usize {
            nodes
                .iter()
                .map(|n| 1 + count_nodes(&n.children) + count_nodes(&n.assets))
                .sum()
        }
        assert_eq!(stats.remaining, 0);
        assert_eq!(count_nodes(&tree), MAX_TREE_NODES);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Symlinks are never followed (watcher parity: `followSymlinks: false`):
    /// a link pointing outside the workspace becomes a hidden leaf, never a
    /// directory the scan descends into.
    #[cfg(unix)]
    #[test]
    fn symlinked_dirs_are_not_followed() {
        let dir = temp_ws("symlink-out");
        let outside = std::env::temp_dir().join(format!("hr-wb-out-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).expect("outside");
        fs::write(outside.join("external.html"), "").expect("external");
        fs::write(outside.join("res.png"), "png").expect("png");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        std::os::unix::fs::symlink(&outside, dir.join("linked")).expect("symlink");

        let tree = scan_workspace_tree(&dir);
        // `linked` is a non-document leaf: hidden by default, no children, and
        // the outside directory's HTML never enters the tree.
        assert_eq!(tree_names(&tree), vec!["a.html", "b.html", "linked"]);
        let linked = &tree[2];
        assert_eq!(linked.kind, TreeEntryKind::File);
        assert!(linked.hidden);
        assert!(linked.children.is_empty());
        assert_eq!(list_html_files(&dir), vec!["a.html", "b.html"]);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    /// A symlink loop cannot recurse at all: the link is a leaf, so the scan
    /// terminates immediately instead of chasing the cycle to the depth cap.
    #[cfg(unix)]
    #[test]
    fn symlink_cycle_is_a_leaf_not_a_recursion() {
        let dir = temp_ws("symlink-loop");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        std::os::unix::fs::symlink(".", dir.join("loop")).expect("symlink loop");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["a.html", "b.html", "loop"]);
        let node = &tree[2];
        assert_eq!(node.kind, TreeEntryKind::File);
        assert!(node.hidden);
        assert!(node.children.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Even a link pointing back *inside* the workspace is not followed: the
    /// rule is uniform (the bridge re-verifies the real path at open time).
    #[cfg(unix)]
    #[test]
    fn inside_pointing_symlink_is_also_a_leaf() {
        let dir = temp_ws("symlink-in");
        fs::create_dir_all(dir.join("real")).expect("real dir");
        fs::write(dir.join("real/doc.html"), "").expect("doc");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        std::os::unix::fs::symlink(dir.join("real"), dir.join("alias")).expect("link");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["real", "a.html", "alias", "b.html"]);
        let alias = &tree[2];
        assert_eq!(alias.kind, TreeEntryKind::File);
        assert!(alias.hidden);
        assert!(alias.children.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A directory literally named `assets:<path>` is legal on Unix
    /// filesystems (Windows forbids `:` in names, so this is unix-gated). The
    /// scanner must emit it as an ordinary directory keyed by its real path so
    /// the webview can keep it apart from a page's asset-expansion state.
    #[cfg(unix)]
    #[test]
    fn dir_named_like_asset_state_key_scans_normally() {
        let dir = temp_ws("assets-colon");
        fs::create_dir_all(dir.join("assets:note.html")).expect("colon dir");
        fs::write(dir.join("assets:note.html/inside.txt"), "x").expect("inside");
        write(&dir.join("note.html"));
        write(&dir.join("b.html"));

        let tree = scan_workspace_tree(&dir);
        assert_eq!(
            tree_names(&tree),
            vec!["assets:note.html", "b.html", "note.html"]
        );
        let named = &tree[0];
        assert_eq!(named.kind, TreeEntryKind::Dir);
        assert_eq!(named.path, "assets:note.html");
        assert_eq!(named.children.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A symlinked `.html` file is a leaf too — it must not appear as an
    /// openable document (the watcher would not follow it either).
    #[cfg(unix)]
    #[test]
    fn symlinked_html_file_is_not_a_document() {
        let dir = temp_ws("symlink-html");
        let outside = std::env::temp_dir().join(format!("hr-wb-outhtml-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).expect("outside");
        fs::write(outside.join("external.html"), "").expect("external");
        write(&dir.join("a.html"));
        write(&dir.join("b.html"));
        std::os::unix::fs::symlink(outside.join("external.html"), dir.join("linked.html"))
            .expect("html link");

        let tree = scan_workspace_tree(&dir);
        assert_eq!(tree_names(&tree), vec!["a.html", "b.html", "linked.html"]);
        let node = &tree[2];
        assert_eq!(node.kind, TreeEntryKind::File);
        assert!(node.hidden);
        assert_eq!(list_html_files(&dir), vec!["a.html", "b.html"]);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn every_directory_is_scanned_exactly_once() {
        let dir = temp_ws("linear");
        // Three foldable page-folders plus a plain multi-HTML directory.
        for i in 0..3 {
            let site = dir.join(format!("site{i}"));
            fs::create_dir_all(site.join("assets")).expect("assets");
            fs::write(site.join("index.html"), "<title>T</title>").expect("index");
            fs::write(site.join("assets/a.css"), "css").expect("css");
        }
        fs::create_dir_all(dir.join("multi")).expect("multi");
        fs::write(dir.join("multi/a.html"), "").expect("a");
        fs::write(dir.join("multi/b.html"), "").expect("b");
        write(&dir.join("root1.html"));
        write(&dir.join("root2.html"));

        let (tree, stats) = scan_workspace_tree_stats(&dir);
        // dirs read: root + 3 page dirs + 3 asset dirs + multi = 8.
        assert_eq!(stats.dirs_read, 8);
        // entries: root(6) + 3*2 + 3*1 + multi(2) = 17.
        assert_eq!(stats.entries_seen, 17);
        assert_eq!(
            tree_names(&tree),
            vec![
                "multi",
                "root1.html",
                "root2.html",
                "site0",
                "site1",
                "site2"
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Scale test: ~3000 files across 100 dirs plus a 30-level chain.
    /// Node output stays capped and traversal counters prove linearity —
    /// every directory is read at most once, never revisited.
    #[test]
    fn large_workspace_stays_capped_and_scans_each_dir_once() {
        let dir = temp_ws("large");
        for i in 0..90 {
            let d = dir.join(format!("pack{i:02}"));
            fs::create_dir_all(&d).expect("pack dir");
            for j in 0..15 {
                let name = if j == 0 {
                    format!("p{i:02}-doc{j}.html")
                } else {
                    format!("f{i:02}-{j}.dat")
                };
                fs::write(d.join(name), "x").expect("file");
            }
        }
        for i in 0..10 {
            let site = dir.join(format!("site{i:02}"));
            fs::create_dir_all(site.join("res")).expect("site res");
            fs::write(site.join("index.html"), "<title>x</title>").expect("index");
            for j in 0..14 {
                fs::write(site.join(format!("res/r{j}.png")), "png").expect("png");
            }
        }
        // 30-level chain; only levels within the depth cap are scanned.
        let mut chain = dir.clone();
        for i in 1..=30 {
            chain = chain.join(format!("l{i}"));
        }
        fs::create_dir_all(&chain).expect("chain");
        fs::write(dir.join("l1/l2/l3/l4/l5/l6/l7/deep.html"), "").expect("deep");

        let (tree, stats) = scan_workspace_tree_stats(&dir);
        fn count_nodes(nodes: &[TreeNode]) -> usize {
            nodes
                .iter()
                .map(|n| 1 + count_nodes(&n.children) + count_nodes(&n.assets))
                .sum()
        }
        let total = count_nodes(&tree);
        assert!(total <= MAX_TREE_NODES, "node cap exceeded: {total}");
        // Linearity: a directory is read at most once; entries are counted per
        // single visit, so both counters stay below the created filesystem size.
        //   dirs:  root 1 + packs 90 + sites/res 20 + chain 30 = 141 max
        //   items: root 101 + packs 1350 + sites 20 + res 140 + chain 8 = 1619
        assert!(stats.dirs_read <= 141, "dirs_read={}", stats.dirs_read);
        assert!(
            stats.entries_seen <= 1619,
            "entries_seen={}",
            stats.entries_seen
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn medium_tree_reads_each_dir_and_entry_exactly_once() {
        let dir = temp_ws("medium");
        // 100 dirs x 15 files = 1600 nodes: everything fits the budget, so the
        // counters must equal the created filesystem shape exactly.
        for i in 0..100 {
            let d = dir.join(format!("g{i:03}"));
            fs::create_dir_all(&d).expect("group dir");
            for j in 0..15 {
                fs::write(d.join(format!("f{j}.dat")), "x").expect("dat");
            }
        }
        let (tree, stats) = scan_workspace_tree_stats(&dir);
        assert_eq!(tree.len(), 100);
        // 100 group dirs + root.
        assert_eq!(stats.dirs_read, 101);
        // root sees 100 entries; each group sees 15.
        assert_eq!(stats.entries_seen, 100 + 100 * 15);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_title_extraction_handles_variants() {
        let dir = temp_ws("title");
        let cases: [(&str, &str, Option<&str>); 10] = [
            ("plain", "<title>Hello</title>", Some("Hello")),
            ("attrs", "<title lang=\"en\">Hi</title>", Some("Hi")),
            ("upper", "<TITLE>UP</TITLE>", Some("UP")),
            ("entity", "<title>a &amp; b</title>", Some("a & b")),
            ("nbsp", "<title>x&nbsp;y</title>", Some("x y")),
            ("ws", "<title>  a\n  b\t c  </title>", Some("a b c")),
            ("empty", "<title>   </title>", None),
            ("none", "<p>no title</p>", None),
            ("unclosed", "<title>never", None),
            (
                "prefix",
                "<titlex>not</titlex><title>ok</title>",
                Some("ok"),
            ),
        ];
        for (name, html, expected) in cases {
            let p = dir.join(format!("{name}.html"));
            fs::write(&p, html).expect("write");
            assert_eq!(html_page_title(&p).as_deref(), expected, "{name}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_title_handles_non_utf8_and_skips_late_titles() {
        let dir = temp_ws("title-edge");
        let bad = dir.join("bad.html");
        fs::write(&bad, b"<title>caf\xE9</title>").expect("latin1");
        // Invalid UTF-8 degrades to a replacement char but still yields a title.
        assert!(html_page_title(&bad).is_some());

        // A title beyond the 64 KiB scan window falls back to the dir name.
        let late = dir.join("late.html");
        let pad = " ".repeat((TITLE_SCAN_LIMIT + 16) as usize);
        fs::write(&late, format!("{pad}<title>too late</title>")).expect("late");
        assert_eq!(html_page_title(&late), None);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Numeric character references decode in both bases: `&#x41;`/`&#X41;`
    /// yield `A` just like `&#65;`. Malformed references and non-scalar values
    /// (surrogates, above U+10FFFF, digit overflow) stay literal — the same
    /// treatment invalid decimal references get; NUL maps to U+FFFD as in
    /// HTML itself.
    #[test]
    fn html_title_decodes_numeric_entities() {
        let dir = temp_ws("title-entities");
        let cases: [(&str, &str, Option<&str>); 19] = [
            ("dec", "<title>&#65; B</title>", Some("A B")),
            ("dec-amp", "<title>a &#38; b</title>", Some("a & b")),
            ("hex", "<title>&#x41; B</title>", Some("A B")),
            ("hex-cap-x", "<title>&#X41;</title>", Some("A")),
            ("hex-mixed", "<title>&#x6a;&#x4A;</title>", Some("jJ")),
            ("hex-astro", "<title>&#x1F680;</title>", Some("🚀")),
            ("hex-apos", "<title>it&#x27;s</title>", Some("it's")),
            ("nul", "<title>a&#0;b</title>", Some("a\u{FFFD}b")),
            ("hex-nul", "<title>a&#x0;b</title>", Some("a\u{FFFD}b")),
            ("empty", "<title>&#;x</title>", Some("&#;x")),
            ("hex-empty", "<title>&#x;y</title>", Some("&#x;y")),
            ("hex-bad", "<title>&#xZZ;</title>", Some("&#xZZ;")),
            ("surrogate", "<title>&#xD800;</title>", Some("&#xD800;")),
            ("dec-surrogate", "<title>&#55296;</title>", Some("&#55296;")),
            ("too-big", "<title>&#x110000;</title>", Some("&#x110000;")),
            (
                "dec-too-big",
                "<title>&#1114112;</title>",
                Some("&#1114112;"),
            ),
            ("no-semi", "<title>&#x41</title>", Some("&#x41")),
            ("amp-then-dec", "<title>&amp;#65;</title>", Some("&#65;")),
            (
                "overflow",
                "<title>&#999999999999;</title>",
                Some("&#999999999999;"),
            ),
        ];
        for (name, html, expected) in cases {
            let p = dir.join(format!("{name}.html"));
            fs::write(&p, html).expect("write");
            assert_eq!(html_page_title(&p).as_deref(), expected, "{name}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// Decoding is a single left-to-right pass: a character produced by one
    /// reference never starts another. `&#38;lt;` is the literal text `&lt;`
    /// (HTML semantics), not `<`; `&amp;lt;` stays `&lt;` for the same reason.
    #[test]
    fn html_title_entities_do_not_decode_twice() {
        let dir = temp_ws("title-single-pass");
        let cases: [(&str, &str, Option<&str>); 8] = [
            ("num-lt", "<title>&#38;lt;</title>", Some("&lt;")),
            ("hex-amp", "<title>&#x26;amp;</title>", Some("&amp;")),
            ("num-nbsp", "<title>&#38;nbsp;</title>", Some("&nbsp;")),
            ("amp-lt", "<title>&amp;lt;</title>", Some("&lt;")),
            ("amp-hex", "<title>&amp;#x41;</title>", Some("&#x41;")),
            ("num-gt", "<title>&#38;gt;x</title>", Some("&gt;x")),
            ("lt-tail", "<title>&lt;&#38;lt;</title>", Some("<&lt;")),
            ("bare-digits", "<title>&49;</title>", Some("&49;")),
        ];
        for (name, html, expected) in cases {
            let p = dir.join(format!("{name}.html"));
            fs::write(&p, html).expect("write");
            assert_eq!(html_page_title(&p).as_deref(), expected, "{name}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// Differential check against an independent single-pass reference
    /// decoder (numeric reference first, then the named set; anything else
    /// literal) over random soup heavy in entity syntax.
    #[test]
    fn html_title_entity_decoding_matches_reference() {
        fn reference_decode(raw: &str) -> String {
            const NAMED: [(&str, char); 6] = [
                ("nbsp", ' '),
                ("amp", '&'),
                ("lt", '<'),
                ("gt", '>'),
                ("quot", '"'),
                ("apos", '\''),
            ];
            let mut out = String::with_capacity(raw.len());
            let mut rest = raw;
            while !rest.is_empty() {
                if let Some(tail) = rest.strip_prefix("&#") {
                    let (radix, digit_src) = match tail.strip_prefix(['x', 'X']) {
                        Some(hex_tail) => (16, hex_tail),
                        None => (10, tail),
                    };
                    let n = digit_src
                        .bytes()
                        .take_while(|b| {
                            if radix == 16 {
                                b.is_ascii_hexdigit()
                            } else {
                                b.is_ascii_digit()
                            }
                        })
                        .count();
                    if n > 0 && digit_src[n..].starts_with(';') {
                        if let Ok(value) = u32::from_str_radix(&digit_src[..n], radix) {
                            let ch = if value == 0 {
                                Some('\u{FFFD}')
                            } else {
                                char::from_u32(value)
                            };
                            if let Some(ch) = ch {
                                out.push(ch);
                                rest = &digit_src[n + 1..];
                                continue;
                            }
                        }
                    }
                } else if let Some(body) = rest.strip_prefix('&') {
                    let mut matched = false;
                    for (name, ch) in NAMED {
                        if body.starts_with(name) && body[name.len()..].starts_with(';') {
                            out.push(ch);
                            rest = &rest[name.len() + 2..];
                            matched = true;
                            break;
                        }
                    }
                    if matched {
                        continue;
                    }
                }
                let ch = rest.chars().next().expect("non-empty");
                out.push(ch);
                rest = &rest[ch.len_utf8()..];
            }
            out
        }

        let tokens: [&str; 20] = [
            "&", "#", "x", "X", ";", "0", "9", "4", "1", "amp", "lt", "gt", "quot", "nbsp", "apos",
            "&#", "&#x", "&amp;", "&#38;", "é",
        ];
        // Fixed-seed xorshift64: deterministic on every platform.
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for case in 0..4000 {
            let len = (next() % 24) as usize;
            let mut input = String::new();
            for _ in 0..len {
                input.push_str(tokens[(next() as usize) % tokens.len()]);
            }
            assert_eq!(
                decode_title_entities(&input),
                reference_decode(&input),
                "case {case} input {input:?}"
            );
        }
    }
}
