//! The desktop service against the real Worker code in Cloudflare's local runtime.
use super::error::RemoteControlError;
use super::power::{Power, Refused};
use super::protocol::{Mode, Reason, ReportState, ShutdownRequest};
use super::screen::Screen;
use super::service::{pause, RemoteControlService, Timings};
use crate::features::authentication::{tests::signed_in, AuthService};
use crate::features::cloud_sync::{tests::MemoryCredentials, CloudSyncService};
use crate::shared::database::{initialize_database, DatabasePaths};
use crate::shared::runtime_profile::RuntimeProfile;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ring::{
    hmac,
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::io::BufRead;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use uuid::Uuid;

const QUICK: Timings = Timings {
    countdown: Duration::from_millis(400),
    tick: Duration::from_millis(20),
    blocked_after: Duration::from_millis(100),
    ping: Duration::from_millis(200),
};
/// Long enough that a test always acts while the countdown is running.
const SLOW: Timings = Timings {
    countdown: Duration::from_secs(30),
    ..QUICK
};

struct Server {
    url: String,
    sign_in_url: String,
    // Closing this pipe when the tests end stops the server.
    _process: (Child, ChildStdin),
}
fn server() -> &'static Server {
    static SERVER: OnceLock<Server> = OnceLock::new();
    SERVER.get_or_init(|| {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap();
        let mut process = Command::new("node")
            .arg("cloud/tests/remote-server.mjs")
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        std::io::BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        let ready: Value = serde_json::from_str(&ready).expect("the local Worker must start");
        let input = process.stdin.take().unwrap();
        Server {
            url: ready["url"].as_str().unwrap().into(),
            sign_in_url: ready["signInUrl"].as_str().unwrap().into(),
            _process: (process, input),
        }
    })
}
async fn until<F: std::future::Future<Output = bool>>(what: &str, check: impl Fn() -> F) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !check().await {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Forwards to the Worker, and can go silent the way a lost network does.
struct Network {
    url: String,
    silenced: Arc<std::sync::atomic::AtomicUsize>,
    opened: Arc<std::sync::atomic::AtomicUsize>,
}
impl Network {
    async fn new() -> Self {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let network = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            silenced: Arc::default(),
            opened: Arc::default(),
        };
        let (silenced, opened) = (network.silenced.clone(), network.opened.clone());
        let target = server().url.replace("http://", "");
        tokio::spawn(async move {
            while let Ok((laptop, _)) = listener.accept().await {
                let number = opened.fetch_add(1, Ordering::SeqCst) + 1;
                let worker = tokio::net::TcpStream::connect(&target).await.unwrap();
                let (laptop_read, laptop_write) = laptop.into_split();
                let (worker_read, worker_write) = worker.into_split();
                for (mut from, mut to) in [(laptop_read, worker_write), (worker_read, laptop_write)]
                {
                    let silenced = silenced.clone();
                    tokio::spawn(async move {
                        let mut block = [0; 4096];
                        while let Ok(count @ 1..) = from.read(&mut block).await {
                            if number > silenced.load(Ordering::SeqCst)
                                && to.write_all(&block[..count]).await.is_err()
                            {
                                break;
                            }
                        }
                    });
                }
            }
        });
        network
    }
    /// Every connection open now stays open but carries nothing more.
    fn silence(&self) {
        self.silenced
            .store(self.opened.load(Ordering::SeqCst), Ordering::SeqCst);
    }
}

struct TestScreen(AtomicBool);
impl Screen for TestScreen {
    fn changed(&self) {}
    fn show_countdown(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}
/// Stands in for Windows, and never turns off.
#[derive(Default)]
struct PretendWindows {
    asked: Mutex<Vec<Mode>>,
    /// The error number to refuse with. Zero accepts.
    refuses: AtomicU32,
}
impl PretendWindows {
    fn asked(&self) -> Vec<Mode> {
        self.asked.lock().unwrap().clone()
    }
}
impl Power for PretendWindows {
    fn shut_down(&self, mode: Mode) -> Result<(), Refused> {
        self.asked.lock().unwrap().push(mode);
        match self.refuses.load(Ordering::SeqCst) {
            0 => Ok(()),
            error => Err(Refused(error)),
        }
    }
}
struct Laptop {
    service: RemoteControlService,
    cloud: CloudSyncService,
    authentication: AuthService,
    pool: SqlitePool,
    screen: Arc<TestScreen>,
    windows: Arc<PretendWindows>,
    uid: String,
    _directory: TempDir,
}
impl Drop for Laptop {
    fn drop(&mut self) {
        self.service.stop();
    }
}
impl Laptop {
    async fn new(name: &str, timings: Timings) -> Self {
        let uid = format!("{name}-{}", Uuid::new_v4().simple());
        Self::on(&server().url, uid, timings, false).await
    }
    async fn on(worker_url: &str, uid: String, timings: Timings, replacing: bool) -> Self {
        let profile = RuntimeProfile::Development;
        Self::running_as(profile, worker_url, uid, timings, replacing).await
    }
    async fn running_as(
        profile: RuntimeProfile,
        worker_url: &str,
        uid: String,
        timings: Timings,
        replacing: bool,
    ) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let init = initialize_database(&DatabasePaths::new(directory.path()))
            .await
            .unwrap();
        let pool = init.database.pool().clone();
        let authentication = signed_in(worker_url, &server().sign_in_url, &uid).await;
        let cloud = CloudSyncService::with_account(
            pool.clone(),
            Arc::new(MemoryCredentials::default()),
            authentication.clone(),
        );
        cloud
            .connect_account("link this local database", false, replacing)
            .await
            .unwrap();
        let service = RemoteControlService::with_timings(
            pool.clone(),
            cloud.clone(),
            authentication.clone(),
            profile,
            timings,
        );
        assert!(!service.status().await.unwrap().enabled, "off by default");
        let screen = Arc::new(TestScreen(AtomicBool::new(true)));
        let windows = Arc::new(PretendWindows::default());
        service.start(screen.clone(), windows.clone());
        service.set_enabled(true).await.unwrap();
        Self {
            service,
            cloud,
            authentication,
            pool,
            screen,
            windows,
            uid,
            _directory: directory,
        }
    }
    async fn status(&self) -> Value {
        serde_json::to_value(self.service.status().await.unwrap()).unwrap()
    }
    async fn connection(&self, expected: &str) {
        until(expected, || async {
            self.status().await["connection"] == expected
        })
        .await;
    }
    async fn paired(&self) -> Phone {
        let phone = self.offer(|_| {}).await;
        until("the phone to appear", || async {
            self.status().await["pairing"]["phoneName"] == "Test phone"
        })
        .await;
        self.service.answer_pairing(true).await.unwrap();
        self.connection("connected").await;
        phone
    }
    /// Scans the QR code with a new phone, optionally tampering on the way.
    async fn offer(&self, tamper: impl FnOnce(&mut Value)) -> Phone {
        self.service.start_pairing().await.unwrap();
        let code = self.service.pairing_text();
        let phone = Phone::new(self).await;
        let parts: Vec<&str> = code.split(':').collect();
        assert_eq!(parts[..3], ["devventory-pair", "1", &phone.device_id]);
        let (pairing_id, secret) = (parts[3], URL_SAFE_NO_PAD.decode(parts[4]).unwrap());
        let public_key = URL_SAFE_NO_PAD.encode(phone.key.public_key());
        let text = format!(
            "devventory-pair-v1\n{}\n{}\n{pairing_id}\n{}\nTest phone\n{public_key}",
            phone.workspace_id, phone.device_id, phone.id
        );
        let proof: String =
            hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &secret), text.as_bytes())
                .as_ref()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
        let mut body = json!({"phoneId": phone.id, "phoneName": "Test phone", "publicKey": public_key, "proof": proof});
        tamper(&mut body);
        let path = format!("/v1/remote/pairings/{pairing_id}/phone");
        assert_eq!(phone.post(&path, &body).await["state"], "submitted");
        *phone.pairing_id.lock().unwrap() = pairing_id.into();
        phone
    }
    async fn log(&self) -> String {
        self.status().await["activity"].to_string()
    }
}
struct Phone {
    id: Uuid,
    key: EcdsaKeyPair,
    workspace_id: String,
    device_id: String,
    pairing_id: Mutex<String>,
    token: String,
}
impl Phone {
    async fn new(laptop: &Laptop) -> Self {
        let random = SystemRandom::new();
        let document =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &random).unwrap();
        let claims = json!({"sub": laptop.uid, "exp": chrono::Utc::now().timestamp() + 3600});
        let token = ["header", &claims.to_string(), "signature"]
            .map(|part| STANDARD.encode(part))
            .join(".");
        let mut phone = Self {
            id: Uuid::new_v4(),
            key: EcdsaKeyPair::from_pkcs8(
                &ECDSA_P256_SHA256_ASN1_SIGNING,
                document.as_ref(),
                &random,
            )
            .unwrap(),
            workspace_id: String::new(),
            device_id: String::new(),
            pairing_id: Default::default(),
            token,
        };
        let workspace = phone.get("/v1/workspaces").await;
        phone.workspace_id = workspace["workspaceId"].as_str().unwrap().into();
        phone.device_id = workspace["deviceId"].as_str().unwrap().into();
        phone
    }
    async fn get(&self, path: &str) -> Value {
        let url = format!("{}{path}", server().url);
        let request = reqwest::Client::new().get(url).bearer_auth(&self.token);
        request.send().await.unwrap().json().await.unwrap()
    }
    async fn post(&self, path: &str, body: &Value) -> Value {
        let url = format!("{}{path}", server().url);
        let request = reqwest::Client::new().post(url).bearer_auth(&self.token);
        request
            .json(body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    fn sign(&self, mode: &str) -> Value {
        let id = Uuid::new_v4();
        let issued_at = chrono::Utc::now().timestamp();
        let expires_at = issued_at + 120;
        let text = format!(
            "devventory-remote-v1\nshutdown\n{mode}\n{}\n{}\n{}\n{id}\n{issued_at}\n{expires_at}",
            self.workspace_id, self.device_id, self.id
        );
        let signature = self
            .key
            .sign(&SystemRandom::new(), text.as_bytes())
            .unwrap();
        json!({"requestId": id, "phoneId": self.id, "deviceId": self.device_id, "action": "shutdown", "mode": mode, "issuedAt": issued_at, "expiresAt": expires_at, "signature": URL_SAFE_NO_PAD.encode(signature)})
    }
    async fn send(&self, mode: &str) -> String {
        let request = self.sign(mode);
        let created = self.post("/v1/remote/requests", &request).await;
        assert_eq!(created["state"], "waiting", "{created}");
        request["requestId"].as_str().unwrap().into()
    }
    async fn cancel(&self, id: &str) {
        let path = format!("/v1/remote/requests/{id}/cancel");
        self.post(&path, &json!({})).await;
    }
    async fn sees(&self, id: &str, state: &str) -> Value {
        let path = format!("/v1/remote/requests/{id}");
        until(state, || async { self.get(&path).await["state"] == state }).await;
        self.get(&path).await
    }
}
fn parsed(value: &Value) -> ShutdownRequest {
    serde_json::from_value(value.clone()).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn pairs_a_phone_and_simulates_its_shutdown_without_shutting_down() {
    let laptop = Laptop::new("full", QUICK).await;
    laptop.connection("noPhones").await;
    let phone = laptop.paired().await;
    let pairing_id = phone.pairing_id.lock().unwrap().clone();
    let answered = phone
        .get(&format!("/v1/remote/pairings/{pairing_id}"))
        .await;
    assert_eq!(answered["state"], "accepted");
    let status = laptop.status().await;
    assert_eq!(status["testMode"], true);
    assert_eq!(status["testModeAvailable"], true);
    assert_eq!(status["pairing"], Value::Null);
    assert_eq!(status["phones"][0]["name"], "Test phone");
    assert!(!status.to_string().contains("publicKey"));

    let id = phone.send("normal").await;
    let counting = phone.sees(&id, "countdown").await;
    assert_eq!(counting["testMode"], true);
    assert_eq!(phone.sees(&id, "shutting_down").await["testMode"], true);
    let log = laptop.log().await;
    assert!(
        log.contains("[TEST MODE] Request accepted from 'Test phone' (normal)"),
        "{log}"
    );
    assert!(
        log.contains("Windows would shut down now. Nothing was shut down."),
        "{log}"
    );
    assert_eq!(laptop.windows.asked(), []);
}

#[tokio::test(flavor = "multi_thread")]
async fn asks_windows_to_shut_down_once_test_mode_is_off() {
    let laptop = Laptop::new("real", QUICK).await;
    let phone = laptop.paired().await;
    laptop.service.set_test_mode(false).await.unwrap();
    assert_eq!(laptop.status().await["testMode"], false);
    // It must not affect a real shutdown.
    laptop.service.set_test_block(true);

    let id = phone.send("normal").await;
    assert_eq!(phone.sees(&id, "countdown").await["testMode"], false);
    let view = serde_json::to_value(laptop.service.countdown()).unwrap();
    assert_eq!(view["testMode"], false);
    // Still running after a while means that something blocked it.
    assert_eq!(phone.sees(&id, "blocked").await["testMode"], false);
    assert_eq!(laptop.windows.asked(), [Mode::Normal]);
    let view = serde_json::to_value(laptop.service.countdown()).unwrap();
    assert_eq!(view["refusal"], Value::Null);

    let forced = phone.send("force").await;
    phone.sees(&forced, "blocked").await;
    assert_eq!(laptop.windows.asked(), [Mode::Normal, Mode::Force]);
    let log = laptop.log().await;
    assert!(
        log.contains("\"Request accepted from 'Test phone' (force)\""),
        "{log}"
    );
    assert!(!log.contains("Nothing was shut down"), "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_installed_app_has_no_test_mode() {
    let uid = format!("installed-{}", Uuid::new_v4().simple());
    let profile = RuntimeProfile::Installed;
    let laptop = Laptop::running_as(profile, &server().url, uid, QUICK, false).await;
    let error = laptop.service.set_test_mode(true).await.unwrap_err();
    assert_eq!(error, RemoteControlError::TestModeUnavailable);
    let phone = laptop.paired().await;
    let status = laptop.status().await;
    assert_eq!(status["testModeAvailable"], false);
    assert_eq!(status["testMode"], false);

    let id = phone.send("normal").await;
    assert_eq!(phone.sees(&id, "countdown").await["testMode"], false);
    phone.sees(&id, "blocked").await;
    assert_eq!(laptop.windows.asked(), [Mode::Normal]);
    assert!(!laptop.log().await.contains("TEST MODE"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_shutdown_that_was_stopped_never_reaches_windows() {
    let countdown = Duration::from_secs(3);
    let laptop = Laptop::new("stopped", Timings { countdown, ..QUICK }).await;
    let phone = laptop.paired().await;
    laptop.service.set_test_mode(false).await.unwrap();
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    laptop.service.cancel_countdown();
    phone.sees(&id, "cancelled").await;

    // The countdown window says which mode it is, so changing it must cancel.
    for test_mode in [true, false] {
        let id = phone.send("force").await;
        phone.sees(&id, "countdown").await;
        laptop.service.set_test_mode(test_mode).await.unwrap();
        assert_eq!(phone.sees(&id, "cancelled").await["testMode"], !test_mode);
    }
    tokio::time::sleep(countdown + Duration::from_millis(500)).await;
    assert_eq!(laptop.windows.asked(), []);
}

#[tokio::test(flavor = "multi_thread")]
async fn says_at_once_when_windows_refuses_to_shut_down() {
    let blocked_after = Duration::from_secs(60);
    let laptop = Laptop::new(
        "refused",
        Timings {
            blocked_after,
            ..QUICK
        },
    )
    .await;
    let phone = laptop.paired().await;
    laptop.service.set_test_mode(false).await.unwrap();
    laptop.windows.refuses.store(1191, Ordering::SeqCst);
    let id = phone.send("normal").await;
    assert_eq!(phone.sees(&id, "blocked").await["reason"], Value::Null);
    let log = laptop.log().await;
    assert!(log.contains("another user is signed in"), "{log}");
    assert!(!log.contains("unsaved work"), "{log}");
    let view = serde_json::to_value(laptop.service.countdown()).unwrap();
    assert_eq!(view["refusal"], "another user is signed in");

    // The user can do something about a lock, so the phone says it. Devventory
    // never forces on its own, because that could lose unsaved work.
    laptop.windows.refuses.store(1271, Ordering::SeqCst);
    let locked = phone.send("normal").await;
    assert_eq!(phone.sees(&locked, "blocked").await["reason"], "locked");
    assert_eq!(laptop.windows.asked(), [Mode::Normal, Mode::Normal]);
    let log = laptop.log().await;
    assert!(log.contains("this computer is locked"), "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn remembers_after_a_restart_that_test_mode_is_off() {
    let laptop = Laptop::new("remember", QUICK).await;
    laptop.service.set_test_mode(false).await.unwrap();
    laptop.service.stop();
    let restarted = RemoteControlService::with_timings(
        laptop.pool.clone(),
        laptop.cloud.clone(),
        laptop.authentication.clone(),
        RuntimeProfile::Development,
        QUICK,
    );
    assert!(restarted.status().await.unwrap().test_mode);
    restarted.start(laptop.screen.clone(), laptop.windows.clone());
    until("the saved choice", || async {
        !restarted.status().await.unwrap().test_mode
    })
    .await;
    restarted.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_swapped_on_the_way_is_refused_without_asking_the_user() {
    let laptop = Laptop::new("swap", QUICK).await;
    let phone = laptop
        .offer(|body| {
            let other =
                EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &SystemRandom::new())
                    .unwrap();
            let other = EcdsaKeyPair::from_pkcs8(
                &ECDSA_P256_SHA256_ASN1_SIGNING,
                other.as_ref(),
                &SystemRandom::new(),
            )
            .unwrap();
            body["publicKey"] = URL_SAFE_NO_PAD.encode(other.public_key()).into();
        })
        .await;
    let path = format!("/v1/remote/pairings/{}", phone.pairing_id.lock().unwrap());
    until("the rejection", || async {
        phone.get(&path).await["state"] == "rejected"
    })
    .await;
    let status = laptop.status().await;
    assert_eq!(status["pairing"]["state"], "failed");
    assert_eq!(status["pairing"]["phoneName"], Value::Null);
    assert_eq!(status["phones"], json!([]));
    assert!(laptop.service.answer_pairing(true).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_the_countdown_and_tells_the_phone() {
    let laptop = Laptop::new("cancel", SLOW).await;
    let phone = laptop.paired().await;
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    assert_eq!(
        serde_json::to_value(laptop.service.countdown()).unwrap()["phoneName"],
        "Test phone"
    );
    laptop.service.cancel_countdown();
    phone.sees(&id, "cancelled").await;
    let next = phone.send("normal").await;
    phone.sees(&next, "countdown").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_sees_the_time_left_and_can_cancel_a_real_shutdown() {
    let countdown = Duration::from_secs(3);
    let laptop = Laptop::new("remote-cancel", Timings { countdown, ..QUICK }).await;
    let phone = laptop.paired().await;
    laptop.service.set_test_mode(false).await.unwrap();
    let id = phone.send("force").await;
    let counting = phone.sees(&id, "countdown").await;
    assert_eq!(counting["canCancel"], true);
    let left = counting["millisecondsLeft"].as_i64().unwrap();
    assert!((1..=3000).contains(&left), "{left}");

    phone.cancel(&Uuid::new_v4().to_string()).await;
    laptop.service.cancel_from_phone(Uuid::new_v4());
    assert_eq!(phone.sees(&id, "countdown").await["active"], true);

    phone.cancel(&id).await;
    phone.sees(&id, "cancelled").await;
    let log = laptop.log().await;
    assert!(
        log.contains("Shutdown cancelled: cancelled from a phone"),
        "{log}"
    );
    let view = serde_json::to_value(laptop.service.countdown()).unwrap();
    assert_eq!(view["state"], "cancelled");
    tokio::time::sleep(countdown + Duration::from_millis(500)).await;
    assert_eq!(laptop.windows.asked(), []);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_arrives_even_if_the_connection_was_lost() {
    let network = Network::new().await;
    let uid = format!("lost-{}", Uuid::new_v4().simple());
    let laptop = Laptop::on(&network.url, uid, SLOW, false).await;
    let phone = laptop.paired().await;
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    network.silence();
    phone.cancel(&id).await;
    phone.sees(&id, "cancelled").await;
}

/// The report can wait for a connection while the countdown goes on.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_countdown_report_has_the_time_left_when_it_is_sent() {
    let laptop = Laptop::new("late", SLOW).await;
    let phone = laptop.paired().await;
    let session = laptop.cloud.device_session().await.unwrap();
    // It has no connection, so its report stays unsent.
    let offline = RemoteControlService::with_timings(
        laptop.pool.clone(),
        laptop.cloud.clone(),
        laptop.authentication.clone(),
        RuntimeProfile::Development,
        SLOW,
    );
    offline.show_on(laptop.screen.clone());
    let request = parsed(&phone.sign("normal"));
    offline.receive_request(request, &session).await;
    let left = || offline.reports()[0].milliseconds_left.unwrap();
    let first = left();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let second = left();
    assert!(first <= 30_000 && second <= first - 300, "{first} {second}");

    offline.cancel_from_phone(offline.reports()[0].request_id);
    let last = offline.reports().pop().unwrap();
    assert_eq!(last.state, ReportState::Cancelled);
    assert_eq!(last.milliseconds_left, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pretend_block_is_reported_and_allows_a_force_request() {
    let laptop = Laptop::new("block", QUICK).await;
    let phone = laptop.paired().await;
    laptop.service.set_test_block(true);
    let id = phone.send("normal").await;
    phone.sees(&id, "blocked").await;
    laptop.service.set_test_block(false);
    let forced = phone.send("force").await;
    phone.sees(&forced, "shutting_down").await;
    assert!(laptop.log().await.contains("(force)"));
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_the_phone_or_turning_the_feature_off_stops_its_countdown() {
    let laptop = Laptop::new("off", SLOW).await;
    let phone = laptop.paired().await;
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    laptop.service.set_enabled(false).await.unwrap();
    phone.sees(&id, "cancelled").await;
    assert_eq!(laptop.status().await["connection"], "off");

    laptop.service.set_enabled(true).await.unwrap();
    laptop.connection("connected").await;
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    laptop.service.remove_phone(phone.id).await.unwrap();
    phone.sees(&id, "cancelled").await;
    assert_eq!(laptop.status().await["phones"], json!([]));
    until("the Worker to forget the phone", || async {
        phone
            .post("/v1/remote/requests", &phone.sign("normal"))
            .await["error"]["code"]
            == "PHONE_NOT_PAIRED"
    })
    .await;
    laptop.connection("noPhones").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_stops_the_countdown_and_the_connection() {
    let laptop = Laptop::new("signout", SLOW).await;
    let phone = laptop.paired().await;
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    laptop.authentication.sign_out().await.unwrap();
    laptop.connection("signInRequired").await;
    let view = serde_json::to_value(laptop.service.countdown()).unwrap();
    assert_eq!(view["state"], "cancelled");
    until("the connection to close", || async {
        phone.get(&format!("/v1/remote/requests/{id}")).await["laptopConnected"] == false
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_countdown_that_cannot_be_shown_never_runs() {
    let laptop = Laptop::new("hidden", QUICK).await;
    let phone = laptop.paired().await;
    laptop.service.set_test_mode(false).await.unwrap();
    laptop.screen.0.store(false, Ordering::SeqCst);
    let id = phone.send("normal").await;
    phone.sees(&id, "cancelled").await;
    tokio::time::sleep(QUICK.countdown * 2).await;
    assert_eq!(laptop.windows.asked(), []);
}

#[tokio::test(flavor = "multi_thread")]
async fn catches_up_after_being_away_and_recovers_from_a_lost_connection() {
    let laptop = Laptop::new("away", SLOW).await;
    let phone = laptop.paired().await;
    laptop.service.set_enabled(false).await.unwrap();
    until("the laptop to disconnect", || async {
        let id = Uuid::new_v4();
        phone.get(&format!("/v1/remote/requests/{id}")).await["error"]["code"]
            == "REQUEST_NOT_FOUND"
    })
    .await;
    let id = phone.send("normal").await;
    laptop.service.set_enabled(true).await.unwrap();
    phone.sees(&id, "countdown").await;
    laptop.service.cancel_countdown();
    phone.sees(&id, "cancelled").await;

    // The Worker closes the old connection when another one replaces it.
    let session = laptop.cloud.device_session().await.unwrap();
    let client = super::connection::client().unwrap();
    let other = super::connection::open(&client, &session).await.unwrap();
    drop(other);
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn renews_its_sign_in_before_it_expires() {
    let laptop = Laptop::new("short", QUICK).await;
    let phone = laptop.paired().await;
    let refreshes = || async {
        let url = format!("{}/test/refreshes?uid={}", server().sign_in_url, laptop.uid);
        let value: Value = reqwest::get(url).await.unwrap().json().await.unwrap();
        value["count"].as_u64().unwrap()
    };
    let before = refreshes().await;
    until("a renewal", || async { refreshes().await > before }).await;
    laptop.connection("connected").await;
    let id = phone.send("normal").await;
    phone.sees(&id, "shutting_down").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn notices_a_silent_connection_and_reconnects() {
    let network = Network::new().await;
    let uid = format!("silent-{}", Uuid::new_v4().simple());
    let laptop = Laptop::on(&network.url, uid, SLOW, false).await;
    let phone = laptop.paired().await;
    // Answered pings keep one connection open.
    let opened = network.opened.load(Ordering::SeqCst);
    tokio::time::sleep(SLOW.ping * 5).await;
    assert_eq!(network.opened.load(Ordering::SeqCst), opened);

    network.silence();
    let id = phone.send("normal").await;
    phone.sees(&id, "countdown").await;
    laptop.connection("connected").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_it_on_again_changes_nothing() {
    let laptop = Laptop::new("twice", SLOW).await;
    laptop.paired().await;
    laptop.service.set_enabled(true).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(laptop.status().await["connection"], "connected");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_laptop_is_disconnected_and_receives_nothing() {
    let old = Laptop::new("replaced", SLOW).await;
    let phone = old.paired().await;
    let new = Laptop::on(&server().url, old.uid.clone(), SLOW, true).await;
    let answer = phone
        .post("/v1/remote/requests", &phone.sign("normal"))
        .await;
    assert_eq!(answer["error"]["code"], "LAPTOP_REPLACED");
    old.connection("setupRequired").await;
    assert!(old.service.countdown().is_none());
    assert_eq!(new.status().await["phones"], json!([]));
}

#[test]
fn a_server_that_keeps_refusing_is_asked_less_and_less() {
    use RemoteControlError::{NotDeployed, Offline, SetupRequired, SignInRequired};
    for error in [SetupRequired, SignInRequired, NotDeployed, Offline] {
        assert!(pause(error, true, 0) <= Duration::from_secs(1));
        for failures in [9, 100] {
            let delay = pause(error, true, failures).as_secs();
            assert!((150..=300).contains(&delay), "{error}: {delay}");
        }
    }
    // Signing in again is noticed quickly, because checking it is free.
    for error in [SetupRequired, SignInRequired] {
        assert_eq!(pause(error, false, 100), Duration::from_secs(5));
    }
    assert!(pause(Offline, false, 100) >= Duration::from_secs(150));
}

/// A compromised Worker can deliver anything, so these skip its own checks.
#[tokio::test(flavor = "multi_thread")]
async fn refuses_untrusted_requests_even_if_the_worker_delivers_them() {
    let laptop = Laptop::new("evil", SLOW).await;
    let phone = laptop.paired().await;
    let session = laptop.cloud.device_session().await.unwrap();
    // A second service on the same database is what a restart looks like. It has
    // no connection, so its reports stay readable.
    let restarted = || {
        let service = RemoteControlService::with_timings(
            laptop.pool.clone(),
            laptop.cloud.clone(),
            laptop.authentication.clone(),
            RuntimeProfile::Development,
            SLOW,
        );
        service.show_on(laptop.screen.clone());
        service
    };
    let outcome = |service: &RemoteControlService| {
        let report = service.reports().pop().unwrap();
        (report.state, report.reason)
    };
    let refused = |reason| (ReportState::Rejected, Some(reason));

    let service = restarted();
    let mut forced = phone.sign("normal");
    forced["mode"] = "force".into();
    service.receive_request(parsed(&forced), &session).await;
    assert_eq!(outcome(&service), refused(Reason::InvalidSignature));

    let mut elsewhere = phone.sign("normal");
    elsewhere["deviceId"] = Uuid::new_v4().to_string().into();
    service.receive_request(parsed(&elsewhere), &session).await;
    assert_eq!(outcome(&service), refused(Reason::InvalidSignature));

    let stranger = Phone::new(&laptop).await;
    let request = parsed(&stranger.sign("normal"));
    service.receive_request(request, &session).await;
    assert_eq!(outcome(&service), refused(Reason::UnknownPhone));
    assert!(service.countdown().is_none());

    let request = phone.sign("normal");
    service.receive_request(parsed(&request), &session).await;
    assert_eq!(outcome(&service), (ReportState::Countdown, None));
    let reports = service.reports().len();
    service.receive_request(parsed(&request), &session).await;
    assert_eq!(service.reports().len(), reports, "a repeat is harmless");
    let second = parsed(&phone.sign("normal"));
    service.receive_request(second.clone(), &session).await;
    assert_eq!(outcome(&service), refused(Reason::Busy));
    service.stop();

    let service = restarted();
    for used in [parsed(&request), second] {
        service.receive_request(used, &session).await;
        assert_eq!(outcome(&service), refused(Reason::AlreadyUsed));
    }
    assert!(service.countdown().is_none());

    laptop.service.remove_phone(phone.id).await.unwrap();
    let removed = parsed(&phone.sign("normal"));
    service.receive_request(removed, &session).await;
    assert_eq!(outcome(&service), refused(Reason::UnknownPhone));
}
