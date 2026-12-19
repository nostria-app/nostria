use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    Url, Wry,
};

// Popup requests can come from any embedded site. Only hand off YouTube's
// sign-in and playback destinations, never arbitrary URLs or custom schemes.
fn is_youtube_popup(url: &Url) -> bool {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }

    match url.host_str() {
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com") => {
            matches!(url.path(), "/signin" | "/watch")
        }
        Some("accounts.google.com") => {
            matches!(
                url.path(),
                "/ServiceLogin" | "/signin/v2/identifier" | "/v3/signin/identifier"
            ) && url
                .query_pairs()
                .any(|(key, value)| key == "service" && value == "youtube")
        }
        _ => false,
    }
}

pub fn handle_popup(url: Url, _: NewWindowFeatures) -> NewWindowResponse<Wry> {
    if is_youtube_popup(&url) && tauri_plugin_opener::open_url(url.as_str(), None::<&str>).is_err()
    {
        eprintln!("Failed to open YouTube in the default browser");
    }
    NewWindowResponse::Deny
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_youtube_login_and_watch_links() {
        for url in [
            "https://www.youtube.com/signin?next=%2Fwatch%3Fv%3DdQw4w9WgXcQ",
            "https://accounts.google.com/ServiceLogin?service=youtube&hl=en",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        ] {
            assert!(is_youtube_popup(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn blocks_unrelated_or_misleading_popup_targets() {
        for url in [
            "http://www.youtube.com/signin",
            "https://www.youtube.com.evil.test/signin",
            "https://user@www.youtube.com/signin",
            "https://www.youtube.com:8443/signin",
            "https://www.youtube.com/redirect?q=https://example.org",
            "https://accounts.google.com/ServiceLogin?service=mail",
            "https://accounts.google.com/o/oauth2/auth?service=youtube",
            "file:///watch",
            "about:blank",
        ] {
            assert!(!is_youtube_popup(&Url::parse(url).unwrap()), "{url}");
        }
    }
}
