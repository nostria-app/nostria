// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
mod android_signer;
mod billing;
mod image_thumbnail;
mod media_session;
mod storekit;
#[cfg(desktop)]
mod youtube;

#[cfg(desktop)]
use tauri::Manager;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateContext {
    platform: &'static str,
    linux_install_kind: Option<&'static str>,
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
fn log_js(message: String) {
    eprintln!("[js] {}", message);
}

#[tauri::command]
fn desktop_update_context() -> DesktopUpdateContext {
    #[cfg(target_os = "linux")]
    {
        let appimage_env = std::env::var_os("APPIMAGE");
        let current_exe = std::env::current_exe().ok();
        let is_appimage = appimage_env.is_some()
            || current_exe
                .as_ref()
                .and_then(|path| path.file_name())
                .and_then(|name| name.to_str())
                .map(|name| name.ends_with(".AppImage"))
                .unwrap_or(false);

        return DesktopUpdateContext {
            platform: "linux",
            linux_install_kind: Some(if is_appimage { "appimage" } else { "system" }),
        };
    }

    #[cfg(target_os = "windows")]
    {
        return DesktopUpdateContext {
            platform: "windows",
            linux_install_kind: None,
        };
    }

    #[cfg(target_os = "macos")]
    {
        return DesktopUpdateContext {
            platform: "macos",
            linux_install_kind: None,
        };
    }

    #[allow(unreachable_code)]
    DesktopUpdateContext {
        platform: "unknown",
        linux_install_kind: None,
    }
}

fn install_rustls_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_rustls_crypto_provider();

    let context = tauri::generate_context!();
    // Attach the desktop popup handler before the main webview is created.
    #[cfg(desktop)]
    let context = {
        let mut context = context;
        context.config_mut().app.windows[0].create = false;
        context
    };

    let builder = tauri::Builder::default();

    // Native inline-image thumbnailing (custom `thumbimg://` URI scheme). Used only by the
    // frontend when running inside Tauri to cap WebKit's decoded-bitmap memory in feeds.
    let builder = image_thumbnail::register(builder);

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    builder
        .plugin(android_signer::init())
        .plugin(billing::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(media_session::init())
        .plugin(storekit::init())
        // WebView2 also injects the opener's click interceptor into remote frames,
        // where IPC is denied. ExternalLinkService handles links in the app itself.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(!cfg!(windows))
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            #[cfg(desktop)]
            {
                let handle = app.handle().clone();
                tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                    .on_new_window(move |url, features| youtube::handle_popup(&handle, url, features))
                    .build()?;
            }

            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;

                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("failed to register deep link schemes: {error}");
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![greet, log_js, desktop_update_context])
        .run(context)
        .expect("error while running tauri application");
}
