//! `--open <file>` / the document path handed over by LaunchServices → action (pure functions, never touches the filesystem).

use std::path::{Component, Path, PathBuf};

use crate::options::VALUE_FLAGS;

const HTML_EXTENSIONS: [&str; 2] = ["html", "htm"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// `doc_id` is a workspace-relative path, handed straight to `hr serve <file>`.
    OpenDocument { doc_id: String },
    /// No document argument: no error — just open an empty window.
    NoAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenArgError {
    MissingValue,
    OutsideWorkspace { path: String },
    NotHtmlDocument { path: String },
}

/// Look at `--open <path>` first, then the first real positional argument (on a Finder double-click argv carries exactly that path).
fn document_argument(argv: &[String]) -> Result<Option<&str>, OpenArgError> {
    if let Some(index) = argv.iter().position(|token| token == "--open") {
        return argv
            .get(index + 1)
            .map(|value| Some(value.as_str()))
            .ok_or(OpenArgError::MissingValue);
    }
    let mut index = 0;
    while index < argv.len() {
        let token = argv[index].as_str();
        if VALUE_FLAGS.contains(&token) {
            index += 2;
            continue;
        }
        if !token.starts_with('-') {
            return Ok(Some(token));
        }
        index += 1;
    }
    Ok(None)
}

pub fn action_of(argv: &[String], workspace: &Path) -> Result<Action, OpenArgError> {
    match document_argument(argv)? {
        None => Ok(Action::NoAction),
        Some(raw) => doc_id_of(raw, workspace).map(|doc_id| Action::OpenDocument { doc_id }),
    }
}

fn doc_id_of(raw: &str, workspace: &Path) -> Result<String, OpenArgError> {
    let outside = || OpenArgError::OutsideWorkspace {
        path: raw.to_string(),
    };
    let not_html = || OpenArgError::NotHtmlDocument {
        path: raw.to_string(),
    };
    let absolute = absolutize(raw, workspace);
    let relative = absolute.strip_prefix(workspace).map_err(|_| outside())?;
    // When the workspace is the filesystem root, strip_prefix also lets residual `..` segments through — this is the backstop.
    if relative
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(outside());
    }
    let doc_id = relative.to_string_lossy().replace('\\', "/");
    if doc_id.is_empty() {
        return Err(not_html());
    }
    match Path::new(&doc_id).extension() {
        Some(extension)
            if HTML_EXTENSIONS
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known)) => {}
        _ => return Err(not_html()),
    }
    Ok(doc_id)
}

fn absolutize(raw: &str, workspace: &Path) -> PathBuf {
    let candidate = Path::new(raw);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        workspace.join(candidate)
    };
    let mut parts: Vec<Component> = Vec::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(parts.last(), Some(Component::Normal(_))) {
                    parts.pop();
                } else {
                    parts.push(component);
                }
            }
            other => parts.push(other),
        }
    }
    parts.iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    const WORKSPACE: &str = "/ws";

    fn ws() -> &'static Path {
        Path::new(WORKSPACE)
    }

    fn doc_id_of_arg(raw: &str) -> Result<Action, OpenArgError> {
        action_of(&argv(&["--open", raw]), ws())
    }

    #[test]
    fn absolute_path_inside_workspace_maps_to_relative_doc_id() {
        assert_eq!(
            doc_id_of_arg("/ws/a.html"),
            Ok(Action::OpenDocument {
                doc_id: "a.html".to_string()
            })
        );
    }

    #[test]
    fn nested_relative_path_keeps_its_directories() {
        assert_eq!(
            doc_id_of_arg("a/b.html"),
            Ok(Action::OpenDocument {
                doc_id: "a/b.html".to_string()
            })
        );
    }

    #[test]
    fn escaping_the_workspace_is_an_error() {
        assert_eq!(
            doc_id_of_arg("../x.html"),
            Err(OpenArgError::OutsideWorkspace {
                path: "../x.html".to_string()
            })
        );
        assert_eq!(
            doc_id_of_arg("/etc/x.html"),
            Err(OpenArgError::OutsideWorkspace {
                path: "/etc/x.html".to_string()
            })
        );
    }

    #[test]
    fn non_html_and_directory_inputs_are_named_errors() {
        assert_eq!(
            doc_id_of_arg("/ws/a.txt"),
            Err(OpenArgError::NotHtmlDocument {
                path: "/ws/a.txt".to_string()
            })
        );
        assert_eq!(
            doc_id_of_arg("/ws"),
            Err(OpenArgError::NotHtmlDocument {
                path: "/ws".to_string()
            })
        );
    }

    #[test]
    fn percent_escaped_input_is_literal_not_decoded() {
        assert_eq!(
            doc_id_of_arg("/ws/a%2Fb.html"),
            Ok(Action::OpenDocument {
                doc_id: "a%2Fb.html".to_string()
            })
        );
    }

    #[test]
    fn missing_value_and_no_argument() {
        assert_eq!(
            action_of(&argv(&["--open"]), ws()),
            Err(OpenArgError::MissingValue)
        );
        assert_eq!(action_of(&argv(&[]), ws()), Ok(Action::NoAction));
        assert_eq!(action_of(&argv(&["--smoke"]), ws()), Ok(Action::NoAction));
    }

    #[test]
    fn launch_services_positional_path_is_accepted() {
        assert_eq!(
            action_of(&argv(&["/ws/dir/doc.html"]), ws()),
            Ok(Action::OpenDocument {
                doc_id: "dir/doc.html".to_string()
            })
        );
    }

    #[test]
    fn values_of_other_flags_are_not_mistaken_for_a_document() {
        assert_eq!(
            action_of(
                &argv(&["--home", "/tmp/h", "--workspace", "/ws", "--port", "8123"]),
                ws()
            ),
            Ok(Action::NoAction)
        );
    }

    /// When the workspace is the filesystem root, `strip_prefix("/")` also succeeds on `/../x.html` —
    /// a residual `..` segment would let doc_id escape the workspace boundary. Any residual ParentDir is treated as an escape.
    #[test]
    fn residual_parent_segments_at_root_workspace_are_rejected() {
        let root = Path::new("/");
        assert_eq!(
            action_of(&["--open".to_string(), "../x.html".to_string()], root),
            Err(OpenArgError::OutsideWorkspace {
                path: "../x.html".to_string()
            })
        );
        assert_eq!(
            action_of(&["--open".to_string(), "/a/../../x.html".to_string()], root),
            Err(OpenArgError::OutsideWorkspace {
                path: "/a/../../x.html".to_string()
            })
        );
    }

    #[test]
    fn uppercase_extension_is_accepted() {
        assert_eq!(
            doc_id_of_arg("A.HTML"),
            Ok(Action::OpenDocument {
                doc_id: "A.HTML".to_string()
            })
        );
    }
}
