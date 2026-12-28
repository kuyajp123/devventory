use super::error::RemoteControlError;
use super::model::{CountdownView, RemoteControlStatus};
use super::window::COUNTDOWN_WINDOW_LABEL;
use crate::{app::state::AppState, shared::errors::command::CommandError};
use tauri::{State, WebviewWindow};
use uuid::Uuid;

fn only(window: &WebviewWindow, label: &str) -> Result<(), CommandError> {
    if window.label() != label {
        return Err(CommandError::operation_unavailable(
            "Remote shutdown is not available in this window.",
        ));
    }
    Ok(())
}
async fn answer(
    state: &AppState,
    result: Result<(), RemoteControlError>,
) -> Result<RemoteControlStatus, CommandError> {
    result?;
    Ok(state.remote_control_service().status().await?)
}

#[tauri::command]
pub(crate) async fn get_remote_control_status(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    answer(&state, Ok(())).await
}
#[tauri::command]
pub(crate) async fn set_remote_control_enabled(
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    let result = state.remote_control_service().set_enabled(enabled).await;
    answer(&state, result).await
}
#[tauri::command]
pub(crate) async fn start_phone_pairing(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    let result = state.remote_control_service().start_pairing().await;
    answer(&state, result).await
}
#[tauri::command]
pub(crate) async fn answer_phone_pairing(
    window: WebviewWindow,
    state: State<'_, AppState>,
    accepted: bool,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    let result = state
        .remote_control_service()
        .answer_pairing(accepted)
        .await;
    answer(&state, result).await
}
#[tauri::command]
pub(crate) async fn remove_paired_phone(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    let result = state.remote_control_service().remove_phone(id).await;
    answer(&state, result).await
}
/// Turning test mode off lets a paired phone really shut down this laptop.
#[tauri::command]
pub(crate) async fn set_remote_control_test_mode(
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    let result = state.remote_control_service().set_test_mode(enabled).await;
    answer(&state, result).await
}
#[tauri::command]
pub(crate) async fn set_remote_control_test_block(
    window: WebviewWindow,
    state: State<'_, AppState>,
    blocked: bool,
) -> Result<RemoteControlStatus, CommandError> {
    only(&window, "main")?;
    state.remote_control_service().set_test_block(blocked);
    answer(&state, Ok(())).await
}
#[tauri::command]
pub(crate) async fn get_shutdown_countdown(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<CountdownView>, CommandError> {
    only(&window, COUNTDOWN_WINDOW_LABEL)?;
    Ok(state.remote_control_service().countdown())
}
#[tauri::command]
pub(crate) async fn cancel_shutdown_countdown(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    only(&window, COUNTDOWN_WINDOW_LABEL)?;
    state.remote_control_service().cancel_countdown();
    Ok(())
}
