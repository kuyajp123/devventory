//! The laptop's own checks. They need no network and never trust the Worker.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{hmac, signature};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) const PAIRING_LIFETIME_SECONDS: i64 = 300;
const REQUEST_LIFETIME_SECONDS: i64 = 120;
const CLOCK_SKEW_SECONDS: i64 = 30;
const MAX_NAME_LENGTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Shutdown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Normal,
    Force,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShutdownRequest {
    pub(crate) request_id: Uuid,
    pub(crate) phone_id: Uuid,
    pub(crate) device_id: Uuid,
    pub(crate) action: Action,
    pub(crate) mode: Mode,
    pub(crate) issued_at: i64,
    pub(crate) expires_at: i64,
    pub(crate) signature: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PhoneKey {
    pub(crate) phone_id: Uuid,
    pub(crate) phone_name: String,
    pub(crate) public_key: String,
    pub(crate) proof: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReportState {
    Countdown,
    Cancelled,
    ShuttingDown,
    Blocked,
    Expired,
    Rejected,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    InvalidSignature,
    UnknownPhone,
    AlreadyUsed,
    ClockSkew,
    Busy,
    Disabled,
    /// Comes with `Blocked`. The others come with `Rejected`.
    Locked,
}
impl Reason {
    pub(crate) fn explanation(self) -> &'static str {
        match self {
            Self::InvalidSignature => "the signature is not valid for this computer",
            Self::UnknownPhone => "the phone is not paired",
            Self::AlreadyUsed => "it was already used",
            Self::ClockSkew => "the phone's clock is wrong",
            Self::Busy => "another shutdown is in progress",
            Self::Disabled => "remote shutdown is turned off",
            Self::Locked => "this computer is locked",
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename = "state", rename_all = "camelCase")]
pub(crate) struct Report {
    pub(crate) request_id: Uuid,
    pub(crate) state: ReportState,
    pub(crate) test_mode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<Reason>,
    /// Set just before sending a countdown, so a delay does not make it wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) milliseconds_left: Option<i64>,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum ServerMessage {
    #[serde(rename_all = "camelCase")]
    Pairing {
        pairing_id: Uuid,
        phone: PhoneKey,
    },
    Request {
        request: ShutdownRequest,
    },
    /// Not signed, because it can only keep this computer on.
    #[serde(rename_all = "camelCase")]
    Cancel {
        request_id: Uuid,
    },
    // Reports are answered in order, so only the fact of an answer matters.
    Ack {},
    Error {},
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Timing {
    Current,
    Expired,
    ClockSkew,
}

impl Mode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Force => "force",
        }
    }
}
impl ShutdownRequest {
    /// Rebuilt from checked fields, so nothing unsigned can reach the laptop.
    pub(crate) fn signed_text(&self, workspace_id: Uuid) -> String {
        let action = match self.action {
            Action::Shutdown => "shutdown",
        };
        [
            "devventory-remote-v1",
            action,
            self.mode.as_str(),
            &workspace_id.to_string(),
            &self.device_id.to_string(),
            &self.phone_id.to_string(),
            &self.request_id.to_string(),
            &self.issued_at.to_string(),
            &self.expires_at.to_string(),
        ]
        .join("\n")
    }
    pub(crate) fn is_signed_by(&self, workspace_id: Uuid, public_key: &str) -> bool {
        let (Ok(key), Ok(signature)) = (
            URL_SAFE_NO_PAD.decode(public_key),
            URL_SAFE_NO_PAD.decode(&self.signature),
        ) else {
            return false;
        };
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, key)
            .verify(self.signed_text(workspace_id).as_bytes(), &signature)
            .is_ok()
    }
    pub(crate) fn timing(&self, now: i64) -> Timing {
        if self.issued_at > now + CLOCK_SKEW_SECONDS {
            Timing::ClockSkew
        } else if self.expires_at <= now
            || self.expires_at.checked_sub(self.issued_at) != Some(REQUEST_LIFETIME_SECONDS)
        {
            Timing::Expired
        } else {
            Timing::Current
        }
    }
}

/// The secret shown in the QR code. It is never sent to the Worker.
pub(crate) struct PairingCode {
    pub(crate) workspace_id: Uuid,
    pub(crate) device_id: Uuid,
    pub(crate) pairing_id: Uuid,
    pub(crate) secret: Zeroizing<[u8; 32]>,
}
impl PairingCode {
    pub(crate) fn text(&self) -> Zeroizing<String> {
        let secret = Zeroizing::new(URL_SAFE_NO_PAD.encode(*self.secret));
        Zeroizing::new(format!(
            "devventory-pair:1:{}:{}:{}",
            self.device_id,
            self.pairing_id,
            secret.as_str()
        ))
    }
    /// Shows that the phone read this QR code and that its key was not swapped.
    pub(crate) fn proves(&self, phone: &PhoneKey) -> bool {
        let name = &phone.phone_name;
        if name.is_empty()
            || name.trim() != name
            || name.encode_utf16().count() > MAX_NAME_LENGTH
            || name.chars().any(char::is_control)
        {
            return false;
        }
        let Some(proof) = decode_hex(&phone.proof) else {
            return false;
        };
        let text = [
            "devventory-pair-v1",
            &self.workspace_id.to_string(),
            &self.device_id.to_string(),
            &self.pairing_id.to_string(),
            &phone.phone_id.to_string(),
            name,
            &phone.public_key,
        ]
        .join("\n");
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.secret.as_slice());
        hmac::verify(&key, text.as_bytes(), &proof).is_ok()
    }
}
fn decode_hex(value: &str) -> Option<Vec<u8>> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).ok())
        .collect()
}
