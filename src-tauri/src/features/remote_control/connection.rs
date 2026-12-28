//! Outgoing requests and the WebSocket. Nothing here can accept a connection.
use super::error::RemoteControlError;
use crate::features::cloud_sync::DeviceSession;
use reqwest::{header, Client, Method, StatusCode, Upgraded};
use serde_json::Value;
use std::time::Duration;
use tokio_tungstenite::{
    tungstenite::{
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
    },
    WebSocketStream,
};

const TIMEOUT: Duration = Duration::from_secs(20);
const MAX_MESSAGE_BYTES: usize = 16 * 1024;

pub(super) type Socket = WebSocketStream<Upgraded>;

pub(super) fn client() -> Result<Client, RemoteControlError> {
    Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|_| RemoteControlError::Offline)
}
/// Credentials travel only in headers, which are marked so they are never logged.
fn request(
    client: &Client,
    session: &DeviceSession,
    method: Method,
    path: &str,
) -> Result<reqwest::RequestBuilder, RemoteControlError> {
    let mut device = header::HeaderValue::from_str(&session.device_token)
        .map_err(|_| RemoteControlError::SetupRequired)?;
    device.set_sensitive(true);
    Ok(client
        .request(method, format!("{}{path}", session.device.api_url))
        .bearer_auth(session.sign_in_token.as_str())
        .header("X-Devventory-Device", device))
}
async fn failure(response: reqwest::Response) -> RemoteControlError {
    let status = response.status();
    let body: Value = response.json().await.unwrap_or_default();
    match (status, body["error"]["code"].as_str().unwrap_or_default()) {
        (StatusCode::UNAUTHORIZED, _) => RemoteControlError::SignInRequired,
        (StatusCode::FORBIDDEN, _) | (_, "WORKSPACE_REQUIRED" | "LAPTOP_REQUIRED") => {
            RemoteControlError::SetupRequired
        }
        (_, "PHONE_LIMIT") => RemoteControlError::PhoneLimit,
        (_, code) if code.starts_with("PAIRING_") => RemoteControlError::PairingEnded,
        (_, "NOT_FOUND" | "NOT_CONFIGURED") => RemoteControlError::NotDeployed,
        _ => RemoteControlError::Offline,
    }
}
pub(super) async fn call(
    client: &Client,
    session: &DeviceSession,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<(), RemoteControlError> {
    let mut request = request(client, session, method, path)?.timeout(TIMEOUT);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| RemoteControlError::Offline)?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(failure(response).await)
    }
}
pub(super) async fn open(
    client: &Client,
    session: &DeviceSession,
) -> Result<Socket, RemoteControlError> {
    let key = generate_key();
    let request = request(client, session, Method::GET, "/v1/remote/connect")?
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, &key);
    // Not a request timeout, which would also end the connection later.
    let response = tokio::time::timeout(TIMEOUT, request.send())
        .await
        .map_err(|_| RemoteControlError::Offline)?
        .map_err(|_| RemoteControlError::Offline)?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return Err(failure(response).await);
    }
    let accepted = response
        .headers()
        .get(header::SEC_WEBSOCKET_ACCEPT)
        .is_some_and(|value| value.as_bytes() == derive_accept_key(key.as_bytes()).as_bytes());
    if !accepted {
        return Err(RemoteControlError::Offline);
    }
    let upgraded = response
        .upgrade()
        .await
        .map_err(|_| RemoteControlError::Offline)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    Ok(WebSocketStream::from_raw_socket(upgraded, Role::Client, Some(config)).await)
}
