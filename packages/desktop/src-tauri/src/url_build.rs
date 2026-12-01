//! Bootstrap URL assembly: docId goes in a path segment, token goes in the query, both RFC3986-escaped.

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

// RFC 3986 unreserved = ALPHA / DIGIT / "-" / "." / "_" / "~"
const RFC3986_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

const PATH_ENCODE_SET: &AsciiSet = &RFC3986_ENCODE_SET.remove(b'/');

/// `docId` is a workspace-relative path: `/` stays as the path separator, every other
/// non-unreserved character is escaped.
/// `#` especially must not slip through — it is the fragment separator, and letting it through
/// means `?t=` gets cut off into a fragment.
///
/// `.`/`..`/empty segments are all rejected: the daemon side's `isInside`+`realpath`
/// (`packages/core/src/io/paths.ts`) already blocks escapes, but the URL layer should not be
/// encoding such paths anyway. Errors are return values, not panics.
pub fn encode_path(doc_id: &str) -> Result<String, PathError> {
    for segment in doc_id.split('/') {
        if segment.is_empty() {
            return Err(PathError::EmptySegment);
        }
        if segment == "." || segment == ".." {
            return Err(PathError::DotSegment);
        }
    }
    Ok(utf8_percent_encode(doc_id, PATH_ENCODE_SET).to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathError {
    EmptySegment,
    DotSegment,
}

impl std::fmt::Display for PathError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptySegment => write!(formatter, "文档路径里有空路径段"),
            Self::DotSegment => write!(formatter, "文档路径里不允许 `.` / `..` 路径段"),
        }
    }
}

pub fn encode_query(value: &str) -> String {
    utf8_percent_encode(value, RFC3986_ENCODE_SET).to_string()
}

/// The shell's **only** authentication entry: the webview loads this URL itself, the server 302s
/// to the same path with `Set-Cookie`, and only then does the cookie land in the webview's jar
/// (fetching the cookie on the Rust side does not work). So this must never be changed to `/?t=`.
pub fn bootstrap_url(port: u16, doc_id: &str, token: &str) -> Result<String, PathError> {
    Ok(format!(
        "http://127.0.0.1:{port}/s/{}?t={}",
        encode_path(doc_id)?,
        encode_query(token)
    ))
}

/// First-hop entry of the three-pane reader (works with `--app-dir`): `/` plants the cookie at the cookie+token layer, then 302s to `/?doc=<docId>`.
pub fn reader_url(port: u16, token: &str) -> String {
    format!("http://127.0.0.1:{port}/?t={}", encode_query(token))
}

/// Document-switch URL for after the cookie is held (stays inside the `/` three-pane reader).
pub fn doc_reader_url(port: u16, doc_id: &str) -> Result<String, PathError> {
    encode_path(doc_id)?;
    Ok(format!(
        "http://127.0.0.1:{port}/?doc={}",
        encode_query(doc_id)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use percent_encoding::percent_decode_str;

    fn decode(text: &str) -> String {
        percent_decode_str(text)
            .decode_utf8()
            .expect("UTF-8")
            .into_owned()
    }

    const DOC_IDS: [&str; 4] = ["a/b.html", "空格 x.html", "a#b", "a?b"];
    const TOKENS: [&str; 3] = [
        "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF-AB",
        "a&b=c",
        "a+b",
    ];

    #[test]
    fn slash_survives_and_reserved_bytes_are_escaped() {
        assert_eq!(encode_path("a/b.html"), Ok("a/b.html".to_string()));
        assert_eq!(encode_path("a#b"), Ok("a%23b".to_string()));
        assert_eq!(encode_path("a?b"), Ok("a%3Fb".to_string()));
        assert_eq!(encode_path("100%"), Ok("100%25".to_string()));
        assert_eq!(encode_query("a&b=c"), "a%26b%3Dc");
        assert_eq!(encode_query("a+b"), "a%2Bb");
    }

    #[test]
    fn dot_segments_are_rejected_at_the_url_layer() {
        assert_eq!(encode_path("../x.html"), Err(PathError::DotSegment));
        assert_eq!(encode_path("a/../x.html"), Err(PathError::DotSegment));
        assert_eq!(encode_path("./x.html"), Err(PathError::DotSegment));
        assert_eq!(encode_path("a/./x.html"), Err(PathError::DotSegment));
        assert_eq!(encode_path("a//b.html"), Err(PathError::EmptySegment));
        assert_eq!(encode_path(""), Err(PathError::EmptySegment));
        // A file name containing dots (`a..b.html`) is legal — after segmentation it does not equal `..`.
        assert_eq!(encode_path("a..b.html"), Ok("a..b.html".to_string()));
        assert_eq!(
            bootstrap_url(8123, "../x.html", "tok"),
            Err(PathError::DotSegment)
        );
    }

    #[test]
    fn round_trip_for_every_doc_id_and_token() {
        for doc_id in DOC_IDS {
            for token in TOKENS {
                let url = bootstrap_url(8123, doc_id, token).expect("doc path is valid");
                let (path, query) = url.split_once("?t=").expect("bootstrap URL must carry ?t=");
                assert_eq!(
                    path,
                    format!(
                        "http://127.0.0.1:8123/s/{}",
                        encode_path(doc_id).expect("valid")
                    )
                );
                assert!(path.starts_with("http://127.0.0.1:8123/s/"));
                assert_eq!(decode(&path["http://127.0.0.1:8123/s/".len()..]), doc_id);
                assert_eq!(decode(query), token);
                assert!(!query.is_empty());
            }
        }
    }

    #[test]
    fn hash_in_doc_id_cannot_swallow_the_token() {
        let url = bootstrap_url(9000, "a#b.html", "tok")
            .expect("a#b.html is not illegal inside a segment");
        assert!(!url.contains('#'));
        assert!(url.ends_with("?t=tok"));
    }

    #[test]
    fn reader_and_doc_urls_escape_query_properly() {
        assert_eq!(reader_url(8123, "a+b"), "http://127.0.0.1:8123/?t=a%2Bb");
        assert_eq!(
            doc_reader_url(8123, "a/b c.html"),
            Ok("http://127.0.0.1:8123/?doc=a%2Fb%20c.html".to_string())
        );
        assert_eq!(
            doc_reader_url(8123, "../x.html"),
            Err(PathError::DotSegment)
        );
    }
}
