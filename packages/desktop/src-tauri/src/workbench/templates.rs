//! HTML template assembly for the new blank document and the welcome guide page.

const STARTER_TEMPLATE: &str = include_str!("../../../templates/starter.html");
const WELCOME_TEMPLATE: &str = include_str!("../../../templates/welcome.html");

/// Produce escaped text for use inside HTML tags or body copy.
pub fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Template for a new blank typeset document (already carries a normalized `data-hr-id`, ready for the reader and the CLI).
pub fn starter_html(title: &str) -> String {
    let safe_title = escape_html(if title.trim().is_empty() {
        "未命名文档"
    } else {
        title.trim()
    });
    STARTER_TEMPLATE.replace("{{TITLE}}", &safe_title)
}

/// Welcome guide page for the first open when the workspace has no document (demos core capabilities and real components).
pub fn welcome_html() -> &'static str {
    WELCOME_TEMPLATE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welcome_and_starter_contain_normalized_article() {
        let welcome = welcome_html();
        assert!(welcome.contains("<article data-hr-id=\"doc-root\">"));
        assert!(welcome.contains("data-hr-component=\"kpi-bento\""));
        assert!(welcome.contains("data-hr-component=\"callout-insight\""));

        let starter = starter_html("测试<标题>");
        assert!(starter.contains("<article data-hr-id=\"doc-root\">"));
        assert!(starter.contains("测试&lt;标题&gt;"));
    }
}
