use super::protocol::{Mode, ReportState};
use serde::Serialize;

/// Why the laptop is, or is not, ready to receive requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Connection {
    Off,
    SetupRequired,
    SignInRequired,
    NoPhones,
    Connecting,
    Connected,
    Offline,
    NotDeployed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PairingState {
    Waiting,
    Confirm,
    Failed,
    Expired,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PairingView {
    pub(crate) state: PairingState,
    /// An SVG image. The secret is not sent to the page as text.
    pub(crate) qr_code: String,
    pub(crate) expires_at: i64,
    pub(crate) phone_name: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PhoneView {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) paired_at: i64,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Activity {
    pub(crate) id: u64,
    pub(crate) at: i64,
    pub(crate) message: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteControlStatus {
    pub(crate) enabled: bool,
    pub(crate) test_mode: bool,
    pub(crate) test_mode_available: bool,
    pub(crate) connection: Connection,
    pub(crate) phones: Vec<PhoneView>,
    pub(crate) pairing: Option<PairingView>,
    pub(crate) test_block: bool,
    pub(crate) activity: Vec<Activity>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CountdownView {
    pub(crate) phone_name: String,
    pub(crate) mode: Mode,
    pub(crate) state: ReportState,
    /// Why Windows refused, if it did.
    pub(crate) refusal: Option<String>,
    /// Milliseconds since 1970, for the page's own clock.
    pub(crate) ends_at: i64,
    pub(crate) test_mode: bool,
}
