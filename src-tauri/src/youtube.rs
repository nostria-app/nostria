use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Url, Wry,
};
#[cfg(windows)]
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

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

#[cfg(windows)]
fn allow_sign_in_navigation(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "www.youtube.com"
                    | "accounts.google.com"
                    | "accounts.youtube.com"
                    | "consent.youtube.com"
                    | "consent.google.com"
            )
        )
}

#[cfg(windows)]
fn open_sign_in(app: &AppHandle, features: NewWindowFeatures) -> tauri::Result<()> {
    const LABEL: &str = "youtube-sign-in";
    if let Some(window) = app.get_webview_window(LABEL) {
        window.unminimize()?;
        return window.set_focus();
    }

    let main = app
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)?;
    // Share WebView2's profile without giving the remote site an opener or main-window
    // capabilities. Always start at YouTube itself, never a caller-provided redirect.
    let url =
        Url::parse("https://www.youtube.com/signin?next=%2F").map_err(tauri::Error::InvalidUrl)?;
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .with_environment(features.opener().environment.clone())
        .owner(&main)?
        .title("YouTube")
        .inner_size(560.0, 760.0)
        .center()
        .devtools(false)
        .on_navigation(allow_sign_in_navigation)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()?;

    // Closing is only a request to retry playback, not proof of authentication.
    let _ = main.emit_to("main", "youtube-sign-in-window", true);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = main.emit_to("main", "youtube-sign-in-window", false);
        }
    });
    Ok(())
}

pub fn handle_popup(
    _app: &AppHandle,
    url: Url,
    _features: NewWindowFeatures,
) -> NewWindowResponse<Wry> {
    if !is_youtube_popup(&url) {
        return NewWindowResponse::Deny;
    }
    #[cfg(windows)]
    if url.path() != "/watch" && open_sign_in(_app, _features).is_ok() {
        return NewWindowResponse::Deny;
    }
    if tauri_plugin_opener::open_url(url.as_str(), None::<&str>).is_err() {
        eprintln!("Failed to open YouTube in the default browser");
    }
    NewWindowResponse::Deny
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn sign_in_only_allows_first_party_https_navigation() {
        for url in [
            "https://www.youtube.com/signin?next=%2F",
            "https://accounts.google.com/v3/signin/identifier",
            "https://accounts.youtube.com/accounts/SetSID",
            "https://consent.youtube.com/",
        ] {
            assert!(allow_sign_in_navigation(&Url::parse(url).unwrap()), "{url}");
        }
        for url in [
            "http://accounts.google.com/",
            "https://accounts.google.com.evil.test/",
            "https://accounts.google.com:444/",
            "https://user@accounts.google.com/",
            "https://drive.google.com/",
            "http://tauri.localhost/",
            "tauri://localhost/",
            "file:///signin",
        ] {
            assert!(
                !allow_sign_in_navigation(&Url::parse(url).unwrap()),
                "{url}"
            );
        }
    }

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
