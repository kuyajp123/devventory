use super::screen::Screen;
use crate::app::state::AppState;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub(crate) const COUNTDOWN_WINDOW_LABEL: &str = "remote-shutdown";
const CHANGED_EVENT: &str = "remote-control://changed";
const COUNTDOWN_SIZE: (f64, f64) = (420.0, 320.0);

/// However the window closes, a countdown nobody can see must not finish.
pub(crate) fn handle_countdown_window_event(app: &AppHandle, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed = event {
        if let Some(state) = app.try_state::<AppState>() {
            state.remote_control_service().cancel_countdown();
        }
    }
}

/// Shows remote control on the desktop.
pub(crate) struct DesktopScreen(pub(crate) AppHandle);

impl Screen for DesktopScreen {
    fn changed(&self) {
        if let Err(error) = self.0.emit(CHANGED_EVENT, ()) {
            tracing::warn!(%error, "Could not refresh the remote control windows");
        }
    }
    /// Must not run on the main thread: building a webview there can deadlock.
    fn show_countdown(&self) -> bool {
        if let Some(window) = self.0.get_webview_window(COUNTDOWN_WINDOW_LABEL) {
            let _ = window.unminimize();
            return window.show().is_ok();
        }
        let built = WebviewWindowBuilder::new(
            &self.0,
            COUNTDOWN_WINDOW_LABEL,
            WebviewUrl::App("index.html".into()),
        )
        .title("Devventory remote shutdown")
        .inner_size(COUNTDOWN_SIZE.0, COUNTDOWN_SIZE.1)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        // Typing in another app must not press Cancel by accident.
        .focused(false)
        .center()
        .build();
        if let Err(error) = &built {
            tracing::error!(%error, "Could not show the shutdown countdown");
        }
        built.is_ok()
    }
}
