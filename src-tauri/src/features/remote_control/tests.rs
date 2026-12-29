use super::power::{flags, prepare, Refused};
use super::protocol::{
    Mode, PairingCode, PhoneKey, Reason, Report, ReportState, ServerMessage, ShutdownRequest,
    Timing,
};
use super::repository::RemoteControlRepository;
use crate::shared::database::{initialize_database, DatabasePaths};
use crate::shared::errors::command::CommandError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use tempfile::TempDir;
use uuid::Uuid;
use zeroize::Zeroizing;

async fn database() -> (TempDir, SqlitePool) {
    let directory = tempfile::tempdir().unwrap();
    let init = initialize_database(&DatabasePaths::new(directory.path()))
        .await
        .unwrap();
    (directory, init.database.pool().clone())
}
fn examples() -> Value {
    serde_json::from_str(include_str!(
        "../../../../cloud/contracts/fixtures/remote-v1.json"
    ))
    .unwrap()
}
fn id(value: &Value) -> Uuid {
    value.as_str().unwrap().parse().unwrap()
}
fn request(value: &Value) -> ShutdownRequest {
    serde_json::from_value(value.clone()).unwrap()
}

#[test]
fn agrees_with_the_worker_on_every_signed_request_example() {
    let examples = examples();
    let key = examples["publicKey"].as_str().unwrap();
    for example in examples["requests"].as_array().unwrap() {
        let request = request(&example["request"]);
        let workspace = id(&example["workspaceId"]);
        assert_eq!(request.signed_text(workspace), example["signedText"]);
        assert_eq!(
            request.is_signed_by(workspace, key),
            example["valid"].as_bool().unwrap(),
            "{}",
            example["name"]
        );
    }
}

#[test]
fn a_damaged_key_or_signature_is_refused_without_a_crash() {
    let examples = examples();
    let example = &examples["requests"][0];
    let workspace = id(&example["workspaceId"]);
    let valid = request(&example["request"]);
    for key in ["", "not base64!", "BFuR"] {
        assert!(!valid.is_signed_by(workspace, key));
    }
    let mut damaged = valid;
    for signature in ["", "not base64!", "MEYC"] {
        damaged.signature = signature.into();
        assert!(!damaged.is_signed_by(workspace, examples["publicKey"].as_str().unwrap()));
    }
}

#[test]
fn agrees_with_the_worker_on_every_pairing_example_and_the_qr_text() {
    let examples = examples();
    let secret: [u8; 32] = URL_SAFE_NO_PAD
        .decode(examples["pairingSecret"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    for example in examples["pairings"].as_array().unwrap() {
        let code = PairingCode {
            workspace_id: id(&example["pairing"]["workspaceId"]),
            device_id: id(&example["pairing"]["deviceId"]),
            pairing_id: id(&example["pairing"]["pairingId"]),
            secret: Zeroizing::new(secret),
        };
        let phone: PhoneKey = serde_json::from_value(example["phone"].clone()).unwrap();
        assert_eq!(
            code.proves(&phone),
            example["valid"].as_bool().unwrap(),
            "{}",
            example["name"]
        );
        if example["valid"] == true {
            assert_eq!(code.text().as_str(), examples["pairingCode"]);
        }
    }
}

#[test]
fn a_phone_name_that_could_mislead_the_user_is_refused() {
    let examples = examples();
    let example = &examples["pairings"][0];
    let secret = [7; 32];
    let code = PairingCode {
        workspace_id: id(&example["pairing"]["workspaceId"]),
        device_id: id(&example["pairing"]["deviceId"]),
        pairing_id: id(&example["pairing"]["pairingId"]),
        secret: Zeroizing::new(secret),
    };
    for (name, accepted) in [
        ("Paul's phone", true),
        ("", false),
        (" ", false),
        ("Phone\nAllowed by Windows", false),
        (&"a".repeat(65), false),
    ] {
        let mut phone: PhoneKey = serde_json::from_value(example["phone"].clone()).unwrap();
        phone.phone_name = name.into();
        let text = format!(
            "devventory-pair-v1\n{}\n{}\n{}\n{}\n{name}\n{}",
            code.workspace_id, code.device_id, code.pairing_id, phone.phone_id, phone.public_key
        );
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &secret);
        phone.proof = ring::hmac::sign(&key, text.as_bytes())
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(code.proves(&phone), accepted, "{name:?}");
    }
}

#[test]
fn requests_are_current_for_two_minutes_with_a_small_clock_allowance() {
    let request = request(&examples()["requests"][0]["request"]);
    let issued = request.issued_at;
    for (now, expected) in [
        (issued - 31, Timing::ClockSkew),
        (issued - 30, Timing::Current),
        (issued, Timing::Current),
        (issued + 119, Timing::Current),
        (issued + 120, Timing::Expired),
        (issued + 86_400, Timing::Expired),
    ] {
        assert_eq!(request.timing(now), expected, "{}", now - issued);
    }
}

#[test]
fn a_longer_life_is_refused_even_with_a_valid_signature() {
    let mut request = request(&examples()["requests"][0]["request"]);
    request.expires_at += 1;
    assert_eq!(request.timing(request.issued_at), Timing::Expired);
}

#[test]
fn only_known_messages_and_actions_are_understood() {
    let examples = examples();
    let valid = json!({"type": "request", "request": examples["requests"][0]["request"]});
    assert!(serde_json::from_value::<ServerMessage>(valid.clone()).is_ok());
    for (field, value) in [
        ("action", json!("restart")),
        ("mode", json!("silent")),
        ("command", json!("shutdown /s")),
    ] {
        let mut changed = valid.clone();
        changed["request"][field] = value;
        assert!(
            serde_json::from_value::<ServerMessage>(changed).is_err(),
            "{field}"
        );
    }
    assert!(serde_json::from_value::<ServerMessage>(json!({"type": "run"})).is_err());
    for answer in [
        json!({"type": "ack", "requestId": Uuid::new_v4(), "state": "countdown"}),
        json!({"type": "error", "code": "STATE_CONFLICT"}),
    ] {
        assert!(serde_json::from_value::<ServerMessage>(answer).is_ok());
    }
}

#[test]
fn reports_match_the_worker_contract() {
    let request_id = Uuid::new_v4();
    let mut report = Report {
        request_id,
        state: ReportState::ShuttingDown,
        test_mode: true,
        reason: None,
        milliseconds_left: None,
    };
    assert_eq!(
        serde_json::to_value(&report).unwrap(),
        json!({"type": "state", "requestId": request_id, "state": "shutting_down", "testMode": true})
    );
    report.state = ReportState::Rejected;
    report.reason = Some(Reason::AlreadyUsed);
    assert_eq!(
        serde_json::to_value(&report).unwrap()["reason"],
        "already_used"
    );
    report.milliseconds_left = Some(42_000);
    assert_eq!(
        serde_json::to_value(&report).unwrap()["millisecondsLeft"],
        42_000
    );
}

#[tokio::test]
async fn phones_are_trusted_only_for_the_laptop_they_were_paired_with() {
    let (_directory, pool) = database().await;
    let repository = RemoteControlRepository::new(pool);
    let phone: PhoneKey =
        serde_json::from_value(examples()["pairings"][0]["phone"].clone()).unwrap();
    let (workspace, device) = (Uuid::new_v4(), Uuid::new_v4());
    repository
        .save_phone(workspace, device, &phone)
        .await
        .unwrap();
    let saved = repository
        .phone(workspace, device, phone.phone_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.name, "Paul's phone");
    assert_eq!(saved.public_key, phone.public_key);
    for (workspace, device) in [(Uuid::new_v4(), device), (workspace, Uuid::new_v4())] {
        assert!(repository
            .phone(workspace, device, phone.phone_id)
            .await
            .unwrap()
            .is_none());
        assert!(repository
            .phones(workspace, device)
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn a_removed_phone_loses_trust_at_once_and_is_remembered_for_the_worker() {
    let (_directory, pool) = database().await;
    let repository = RemoteControlRepository::new(pool);
    let phone: PhoneKey =
        serde_json::from_value(examples()["pairings"][0]["phone"].clone()).unwrap();
    let (workspace, device) = (Uuid::new_v4(), Uuid::new_v4());
    let save = || repository.save_phone(workspace, device, &phone);
    save().await.unwrap();
    repository.remove_phone(phone.phone_id).await.unwrap();
    assert!(repository
        .phone(workspace, device, phone.phone_id)
        .await
        .unwrap()
        .is_none());
    let removed = repository.removed_phones(workspace, device).await.unwrap();
    assert_eq!(removed, [phone.phone_id.to_string()]);

    // Pairing again before the Worker hears about it must not be undone later.
    save().await.unwrap();
    repository.forget_removed_phone(&removed[0]).await.unwrap();
    assert_eq!(repository.phones(workspace, device).await.unwrap().len(), 1);
    repository.remove_phone(phone.phone_id).await.unwrap();
    repository.forget_removed_phone(&removed[0]).await.unwrap();
    assert!(repository
        .removed_phones(workspace, device)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn a_request_can_be_used_once_even_after_a_restart() {
    let (directory, pool) = database().await;
    let id = Uuid::new_v4();
    let repository = RemoteControlRepository::new(pool.clone());
    let (one, two) = tokio::join!(repository.use_request(id), repository.use_request(id));
    assert_ne!(one.unwrap(), two.unwrap());
    pool.close().await;
    let init = initialize_database(&DatabasePaths::new(directory.path()))
        .await
        .unwrap();
    let restarted = RemoteControlRepository::new(init.database.pool().clone());
    assert!(!restarted.use_request(id).await.unwrap());
    assert!(restarted.use_request(Uuid::new_v4()).await.unwrap());
}

#[test]
fn only_a_forced_shutdown_closes_apps_that_object() {
    use windows_sys::Win32::System::Shutdown::{
        SHUTDOWN_FORCE_OTHERS, SHUTDOWN_FORCE_SELF, SHUTDOWN_POWEROFF,
    };
    assert_eq!(flags(Mode::Normal), SHUTDOWN_POWEROFF);
    assert_eq!(
        flags(Mode::Force),
        SHUTDOWN_POWEROFF | SHUTDOWN_FORCE_SELF | SHUTDOWN_FORCE_OTHERS
    );
}

/// Everything except the shutdown itself, which test builds do not contain.
#[test]
fn may_shut_down_windows_and_closes_after_other_apps() {
    use windows_sys::Win32::System::Threading::GetProcessShutdownParameters;
    prepare().unwrap();
    let (mut order, mut options) = (0, 0);
    // SAFETY: both pointers are to live local values.
    assert_ne!(
        unsafe { GetProcessShutdownParameters(&mut order, &mut options) },
        0
    );
    assert_eq!(order, 0x100, "the last position an app can have");
}

#[test]
fn explains_why_windows_refused() {
    assert_eq!(Refused(1191).to_string(), "another user is signed in");
    assert_eq!(
        Refused(1115).to_string(),
        "an earlier shutdown is still waiting"
    );
    assert_eq!(Refused(1271).to_string(), "this computer is locked");
    assert_eq!(Refused(5).to_string(), "Windows error 5");
}

#[test]
fn every_failure_has_its_own_code_for_the_page() {
    use super::error::RemoteControlError::*;
    let codes = [
        (Disabled, "REMOTE_CONTROL_DISABLED"),
        (SetupRequired, "REMOTE_CONTROL_SETUP_REQUIRED"),
        (SignInRequired, "AUTH_SESSION_EXPIRED"),
        (NotDeployed, "REMOTE_CONTROL_NOT_DEPLOYED"),
        (Offline, "REMOTE_CONTROL_OFFLINE"),
        (PairingEnded, "REMOTE_CONTROL_PAIRING_ENDED"),
        (PhoneLimit, "REMOTE_CONTROL_PHONE_LIMIT"),
        (TestModeUnavailable, "OPERATION_UNAVAILABLE"),
        (Storage, "STORAGE_UNAVAILABLE"),
    ];
    for (error, code) in codes {
        let answer = serde_json::to_value(CommandError::from(error)).unwrap();
        assert_eq!(answer["code"], code);
    }
}

#[test]
fn a_garbled_sign_in_reply_is_retried_slowly_and_does_not_ask_to_sign_in() {
    use super::error::RemoteControlError;
    use crate::features::{authentication::AuthError, cloud_sync::SyncError};
    // Wi-Fi with its own login page answers for every server.
    for error in [
        AuthError::InvalidResponse,
        AuthError::Offline,
        AuthError::RateLimited,
    ] {
        let error = RemoteControlError::from(SyncError::Authentication(error));
        assert_eq!(error, RemoteControlError::Offline);
    }
    for error in [AuthError::SessionExpired, AuthError::VerificationRequired] {
        let error = RemoteControlError::from(SyncError::Authentication(error));
        assert_eq!(error, RemoteControlError::SignInRequired);
    }
}
