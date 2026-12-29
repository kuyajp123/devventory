use super::connection::{self, Socket};
use super::error::RemoteControlError;
use super::model::{
    Activity, Connection, CountdownView, PairingState, PairingView, PhoneView, RemoteControlStatus,
};
use super::power::Power;
use super::protocol::{
    Mode, PairingCode, PhoneKey, Reason, Report, ReportState, ServerMessage, ShutdownRequest,
    Timing, PAIRING_LIFETIME_SECONDS,
};
use super::repository::RemoteControlRepository;
use super::screen::Screen;
use crate::features::authentication::AuthService;
use crate::features::cloud_sync::{CloudSyncService, DeviceSession, RegisteredDevice};
use crate::features::settings::repository::{SettingsRepository, SqliteSettingsRepository};
use crate::shared::runtime_profile::RuntimeProfile;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use reqwest::Method;
use ring::rand::{SecureRandom, SystemRandom};
use sqlx::SqlitePool;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;
use zeroize::Zeroizing;

const ENABLED_KEY: &str = "settings.remote_control.enabled";
/// Only "false" turns test mode off, which lets requests really shut down Windows.
/// The installed app has no test mode and ignores this.
const TEST_MODE_KEY: &str = "settings.remote_control.test_mode";
const MAX_ACTIVITY: usize = 30;
/// A longer gap between ticks means the laptop slept.
const SLEEP_GAP_SECONDS: i64 = 10;
/// A connection that ended sooner counts as a failure.
const STABLE_AFTER: Duration = Duration::from_secs(60);
/// Sign-in tokens are refreshed in their last minute, so renewal waits for it.
const RENEW_BEFORE_EXPIRY_SECONDS: i64 = 45;
const CHECK_SETUP_EVERY: Duration = Duration::from_secs(5);
const LONGEST_RETRY_SECONDS: u64 = 300;

#[derive(Debug, Clone, Copy)]
pub(crate) struct Timings {
    pub(crate) countdown: Duration,
    pub(crate) tick: Duration,
    pub(crate) blocked_after: Duration,
    pub(crate) ping: Duration,
}
impl Default for Timings {
    fn default() -> Self {
        Self {
            countdown: Duration::from_secs(60),
            tick: Duration::from_secs(1),
            blocked_after: Duration::from_secs(30),
            ping: Duration::from_secs(60),
        }
    }
}
struct Pairing {
    code: PairingCode,
    qr_code: String,
    expires_at: i64,
    phone: Option<PhoneKey>,
    failed: bool,
}
impl Pairing {
    fn state(&self) -> PairingState {
        if self.failed {
            PairingState::Failed
        } else if self.expires_at <= now() {
            PairingState::Expired
        } else if self.phone.is_some() {
            PairingState::Confirm
        } else {
            PairingState::Waiting
        }
    }
    fn is_active(&self) -> bool {
        matches!(self.state(), PairingState::Waiting | PairingState::Confirm)
    }
}
struct Countdown {
    request_id: Uuid,
    phone_id: Uuid,
    phone_name: String,
    mode: Mode,
    /// Fixed when it starts, because its window tells the user.
    test_mode: bool,
    state: ReportState,
    /// Why Windows refused, if it did.
    refusal: Option<String>,
    ends_at: i64,
    /// Whether it still keeps other requests out.
    active: bool,
}
struct State {
    connection: Connection,
    pairing: Option<Pairing>,
    countdown: Option<Countdown>,
    /// Reports the Worker has not answered yet, oldest first.
    reports: VecDeque<Report>,
    activity: VecDeque<Activity>,
    next_activity: u64,
    test_mode: bool,
    test_block: bool,
}
struct Inner {
    repository: RemoteControlRepository,
    settings: SqliteSettingsRepository,
    cloud: CloudSyncService,
    authentication: AuthService,
    profile: RuntimeProfile,
    timings: Timings,
    state: Mutex<State>,
    screen: OnceLock<Arc<dyn Screen>>,
    power: OnceLock<Arc<dyn Power>>,
    wake: Notify,
    stopped: AtomicBool,
}
/// Why a connection ended.
enum Ended {
    /// Reconnect or stop as the current settings require.
    Changed,
    Failed(RemoteControlError),
}
#[derive(Clone)]
pub(crate) struct RemoteControlService {
    inner: Arc<Inner>,
}
impl std::fmt::Debug for RemoteControlService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RemoteControlService")
            .finish_non_exhaustive()
    }
}
fn now() -> i64 {
    Utc::now().timestamp()
}
/// How long to wait before trying to connect again.
pub(super) fn pause(error: RemoteControlError, asked_server: bool, failures: u32) -> Duration {
    let missing_setup = matches!(
        error,
        RemoteControlError::SetupRequired | RemoteControlError::SignInRequired
    );
    if missing_setup && !asked_server {
        return CHECK_SETUP_EVERY;
    }
    let longest = (1_u64 << failures.min(9)).min(LONGEST_RETRY_SECONDS) * 1000;
    // Between half and all of it, so many laptops never retry together.
    let random = u64::from(u16::from_le_bytes([
        Uuid::new_v4().as_bytes()[0],
        Uuid::new_v4().as_bytes()[1],
    ]));
    Duration::from_millis(longest / 2 + longest / 2 * random / u64::from(u16::MAX))
}

impl RemoteControlService {
    pub(crate) fn new(
        pool: SqlitePool,
        cloud: CloudSyncService,
        authentication: AuthService,
    ) -> Self {
        Self::with_timings(
            pool,
            cloud,
            authentication,
            RuntimeProfile::current(),
            Timings::default(),
        )
    }
    pub(crate) fn with_timings(
        pool: SqlitePool,
        cloud: CloudSyncService,
        authentication: AuthService,
        profile: RuntimeProfile,
        timings: Timings,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                repository: RemoteControlRepository::new(pool.clone()),
                settings: SqliteSettingsRepository::new(pool),
                cloud,
                authentication,
                profile,
                timings,
                state: Mutex::new(State {
                    connection: Connection::Off,
                    pairing: None,
                    countdown: None,
                    reports: VecDeque::new(),
                    activity: VecDeque::new(),
                    next_activity: 0,
                    test_mode: profile == RuntimeProfile::Development,
                    test_block: false,
                }),
                screen: OnceLock::new(),
                power: OnceLock::new(),
                wake: Notify::new(),
                stopped: AtomicBool::new(false),
            }),
        }
    }
    pub(crate) fn start(&self, screen: Arc<dyn Screen>, power: Arc<dyn Power>) {
        let _ = self.inner.power.set(power);
        if self.inner.screen.set(screen).is_ok() {
            tauri::async_runtime::spawn(self.clone().run());
        }
    }
    #[cfg(test)]
    pub(super) fn show_on(&self, screen: Arc<dyn Screen>) {
        let _ = self.inner.screen.set(screen);
    }
    pub(crate) fn stop(&self) {
        self.inner.stopped.store(true, Ordering::Release);
        self.cancel_if("Devventory closed", |_| true);
        self.inner.wake.notify_one();
    }

    pub(crate) async fn status(&self) -> Result<RemoteControlStatus, RemoteControlError> {
        let enabled = self.is_enabled().await?;
        let phones = match self.inner.cloud.registered_device().await? {
            Some(device) => {
                self.inner
                    .repository
                    .phones(device.workspace_id, device.device_id)
                    .await?
            }
            None => Vec::new(),
        };
        let state = self.state();
        Ok(RemoteControlStatus {
            enabled,
            test_mode: state.test_mode,
            test_mode_available: self.has_test_mode(),
            connection: if enabled {
                state.connection
            } else {
                Connection::Off
            },
            phones: phones
                .into_iter()
                .map(|phone| PhoneView {
                    id: phone.id,
                    name: phone.name,
                    paired_at: phone.paired_at,
                })
                .collect(),
            pairing: state.pairing.as_ref().map(|pairing| PairingView {
                state: pairing.state(),
                qr_code: pairing.qr_code.clone(),
                expires_at: pairing.expires_at,
                phone_name: pairing.phone.as_ref().map(|phone| phone.phone_name.clone()),
            }),
            test_block: state.test_block,
            activity: state.activity.iter().rev().cloned().collect(),
        })
    }
    pub(crate) async fn set_enabled(&self, enabled: bool) -> Result<(), RemoteControlError> {
        self.inner
            .settings
            .upsert(ENABLED_KEY, if enabled { "true" } else { "false" })
            .await
            .map_err(|_| RemoteControlError::Storage)?;
        if enabled {
            let mut state = self.state();
            if state.connection == Connection::Off {
                state.connection = Connection::Connecting;
            }
        } else {
            self.cancel_if("remote shutdown was turned off", |_| true);
            self.state().pairing = None;
        }
        self.changed();
        self.inner.wake.notify_one();
        Ok(())
    }
    fn has_test_mode(&self) -> bool {
        self.inner.profile == RuntimeProfile::Development
    }
    pub(crate) async fn set_test_mode(&self, enabled: bool) -> Result<(), RemoteControlError> {
        if !self.has_test_mode() {
            return Err(RemoteControlError::TestModeUnavailable);
        }
        self.inner
            .settings
            .upsert(TEST_MODE_KEY, if enabled { "true" } else { "false" })
            .await
            .map_err(|_| RemoteControlError::Storage)?;
        self.state().test_mode = enabled;
        self.cancel_if("test mode was turned on or off", |countdown| {
            countdown.test_mode != enabled
        });
        self.changed();
        Ok(())
    }
    pub(crate) fn set_test_block(&self, blocked: bool) {
        self.state().test_block = blocked;
        self.changed();
    }

    pub(crate) async fn start_pairing(&self) -> Result<(), RemoteControlError> {
        if !self.is_enabled().await? {
            return Err(RemoteControlError::Disabled);
        }
        let session = self.inner.cloud.device_session().await?;
        let mut secret = Zeroizing::new([0; 32]);
        SystemRandom::new()
            .fill(secret.as_mut_slice())
            .map_err(|_| RemoteControlError::Storage)?;
        let code = PairingCode {
            workspace_id: session.device.workspace_id,
            device_id: session.device.device_id,
            pairing_id: Uuid::new_v4(),
            secret,
        };
        let qr_code = qrcode::QrCode::new(code.text().as_bytes())
            .map_err(|_| RemoteControlError::Storage)?
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(240, 240)
            .build();
        connection::call(
            &connection::client()?,
            &session,
            Method::POST,
            "/v1/remote/pairings",
            Some(serde_json::json!({"pairingId": code.pairing_id})),
        )
        .await?;
        self.state().pairing = Some(Pairing {
            code,
            qr_code,
            expires_at: now() + PAIRING_LIFETIME_SECONDS,
            phone: None,
            failed: false,
        });
        self.changed();
        self.inner.wake.notify_one();
        Ok(())
    }
    /// Allows or refuses the waiting phone. Refusing also closes the QR code.
    pub(crate) async fn answer_pairing(&self, accepted: bool) -> Result<(), RemoteControlError> {
        let waiting = {
            let mut state = self.state();
            let waiting = state
                .pairing
                .as_ref()
                .filter(|pairing| pairing.state() == PairingState::Confirm)
                .and_then(|pairing| Some((pairing.code.pairing_id, pairing.phone.clone()?)));
            if !accepted {
                state.pairing = None;
            }
            waiting
        };
        self.changed();
        let Some((pairing_id, phone)) = waiting else {
            self.inner.wake.notify_one();
            return if accepted {
                Err(RemoteControlError::PairingEnded)
            } else {
                Ok(())
            };
        };
        let session = self.inner.cloud.device_session().await?;
        self.send_pairing_result(&session, pairing_id, accepted)
            .await?;
        if accepted {
            let RegisteredDevice {
                workspace_id,
                device_id,
                ..
            } = session.device;
            self.inner
                .repository
                .save_phone(workspace_id, device_id, &phone)
                .await?;
            self.log(format!("'{}' was paired", phone.phone_name));
            // A newer QR code may have replaced this one while the Worker answered.
            let mut state = self.state();
            if state
                .pairing
                .as_ref()
                .is_some_and(|pairing| pairing.code.pairing_id == pairing_id)
            {
                state.pairing = None;
            }
        }
        self.changed();
        self.inner.wake.notify_one();
        Ok(())
    }
    pub(crate) async fn remove_phone(&self, id: Uuid) -> Result<(), RemoteControlError> {
        self.inner.repository.remove_phone(id).await?;
        self.cancel_if("the phone was removed", |countdown| {
            countdown.phone_id == id
        });
        self.changed();
        self.inner.wake.notify_one();
        Ok(())
    }

    pub(crate) fn countdown(&self) -> Option<CountdownView> {
        self.state()
            .countdown
            .as_ref()
            .map(|countdown| CountdownView {
                phone_name: countdown.phone_name.clone(),
                mode: countdown.mode,
                state: countdown.state,
                refusal: countdown.refusal.clone(),
                ends_at: countdown.ends_at,
                test_mode: countdown.test_mode,
            })
    }
    pub(crate) fn cancel_countdown(&self) {
        self.cancel_if("cancelled on this computer", |_| true);
    }

    pub(super) fn cancel_from_phone(&self, request_id: Uuid) {
        self.cancel_if("cancelled from a phone", |countdown| {
            countdown.request_id == request_id
        });
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
    fn changed(&self) {
        if let Some(screen) = self.inner.screen.get() {
            screen.changed();
        }
    }
    fn is_stopped(&self) -> bool {
        self.inner.stopped.load(Ordering::Acquire)
    }
    async fn is_enabled(&self) -> Result<bool, RemoteControlError> {
        Ok(self
            .inner
            .settings
            .find_by_key(ENABLED_KEY)
            .await
            .map_err(|_| RemoteControlError::Storage)?
            .is_some_and(|setting| setting.value == "true"))
    }
    fn set_connection(&self, connection: Connection) {
        let previous = std::mem::replace(&mut self.state().connection, connection);
        if previous != connection {
            self.changed();
        }
    }
    /// Stays in test mode unless the user's choice can be read.
    async fn load_test_mode(&self) {
        match self.inner.settings.find_by_key(TEST_MODE_KEY).await {
            Ok(setting) => {
                self.state().test_mode = setting.is_none_or(|setting| setting.value != "false");
                self.changed();
            }
            Err(error) => tracing::warn!(%error, "Remote shutdown stays in test mode"),
        }
    }
    fn log(&self, message: String) {
        let test_mode = self.state().test_mode;
        self.log_as(test_mode, message);
    }
    fn log_as(&self, test_mode: bool, message: String) {
        let message = if test_mode {
            format!("[TEST MODE] {message}")
        } else {
            message
        };
        tracing::info!("{message}");
        let mut state = self.state();
        let id = state.next_activity;
        state.next_activity += 1;
        state.activity.push_back(Activity {
            id,
            at: now(),
            message,
        });
        if state.activity.len() > MAX_ACTIVITY {
            state.activity.pop_front();
        }
    }
    fn report(&self, request_id: Uuid, state: ReportState, reason: Option<Reason>) {
        {
            let mut current = self.state();
            let test_mode = current
                .countdown
                .as_ref()
                .filter(|countdown| countdown.request_id == request_id)
                .map_or(current.test_mode, |countdown| countdown.test_mode);
            current.reports.push_back(Report {
                request_id,
                state,
                test_mode,
                reason,
                milliseconds_left: None,
            });
        }
        self.inner.wake.notify_one();
        self.changed();
    }
    fn countdown_milliseconds(&self) -> i64 {
        i64::try_from(self.inner.timings.countdown.as_millis()).unwrap_or(0)
    }
    /// The unanswered reports as they should be sent now, oldest first.
    pub(super) fn reports(&self) -> Vec<Report> {
        let state = self.state();
        let now = Utc::now().timestamp_millis();
        let mut reports: Vec<Report> = state.reports.iter().cloned().collect();
        if let Some(countdown) = &state.countdown {
            for report in &mut reports {
                if report.state == ReportState::Countdown
                    && report.request_id == countdown.request_id
                {
                    let left = countdown.ends_at - now;
                    report.milliseconds_left = Some(left.clamp(0, self.countdown_milliseconds()));
                }
            }
        }
        reports
    }
    #[cfg(test)]
    pub(super) fn pairing_text(&self) -> String {
        let state = self.state();
        state.pairing.as_ref().unwrap().code.text().to_string()
    }

    async fn send_pairing_result(
        &self,
        session: &DeviceSession,
        pairing_id: Uuid,
        accepted: bool,
    ) -> Result<(), RemoteControlError> {
        connection::call(
            &connection::client()?,
            session,
            Method::POST,
            &format!("/v1/remote/pairings/{pairing_id}/result"),
            Some(serde_json::json!({"accepted": accepted})),
        )
        .await
    }
    pub(super) async fn receive_phone(
        &self,
        pairing_id: Uuid,
        phone: PhoneKey,
        session: &DeviceSession,
    ) {
        let proven = {
            let mut state = self.state();
            let Some(pairing) = state.pairing.as_mut().filter(|pairing| {
                pairing.code.pairing_id == pairing_id && pairing.state() == PairingState::Waiting
            }) else {
                return;
            };
            let proven = pairing.code.proves(&phone);
            if proven {
                pairing.phone = Some(phone);
            } else {
                pairing.failed = true;
            }
            proven
        };
        if !proven {
            self.log("A phone was refused because it did not scan this QR code".into());
            if let Err(error) = self.send_pairing_result(session, pairing_id, false).await {
                tracing::warn!(%error, "Could not tell the server about a refused phone");
            }
        }
        self.changed();
    }

    /// The only way a shutdown can start.
    pub(super) async fn receive_request(&self, request: ShutdownRequest, session: &DeviceSession) {
        let id = request.request_id;
        {
            // It can arrive again after reconnecting, before its report does.
            let state = self.state();
            let counting = state
                .countdown
                .as_ref()
                .is_some_and(|countdown| countdown.request_id == id);
            if counting || state.reports.iter().any(|report| report.request_id == id) {
                return;
            }
        }
        match self.judge(&request, session).await {
            Ok(Ok(phone_name)) => self.start_countdown(request, phone_name, session.generation),
            Ok(Err((state, reason))) => {
                self.log(match reason {
                    Some(reason) => format!("Request rejected: {}", reason.explanation()),
                    None => "Request expired before it reached this computer".into(),
                });
                self.report(id, state, reason);
            }
            // It cannot be recorded as used, so it must not run.
            Err(error) => tracing::error!(%error, "Ignored a shutdown request"),
        }
    }
    /// Returns the phone's name, or how to answer a request that must not run.
    async fn judge(
        &self,
        request: &ShutdownRequest,
        session: &DeviceSession,
    ) -> Result<Result<String, (ReportState, Option<Reason>)>, RemoteControlError> {
        let rejected = |reason| Ok(Err((ReportState::Rejected, Some(reason))));
        let RegisteredDevice {
            workspace_id,
            device_id,
            ..
        } = session.device;
        if !self.is_enabled().await? {
            return rejected(Reason::Disabled);
        }
        let repository = &self.inner.repository;
        let Some(phone) = repository
            .phone(workspace_id, device_id, request.phone_id)
            .await?
        else {
            return rejected(Reason::UnknownPhone);
        };
        if request.device_id != device_id || !request.is_signed_by(workspace_id, &phone.public_key)
        {
            return rejected(Reason::InvalidSignature);
        }
        // Recorded before anything else happens, whatever the outcome.
        if !repository.use_request(request.request_id).await? {
            return rejected(Reason::AlreadyUsed);
        }
        Ok(match request.timing(now()) {
            Timing::Current => Ok(phone.name),
            Timing::Expired => Err((ReportState::Expired, None)),
            Timing::ClockSkew => return rejected(Reason::ClockSkew),
        })
    }
    fn start_countdown(&self, request: ShutdownRequest, phone_name: String, generation: u64) {
        let id = request.request_id;
        let started = {
            let mut state = self.state();
            let test_mode = state.test_mode;
            let busy = state
                .countdown
                .as_ref()
                .is_some_and(|countdown| countdown.active);
            if !busy {
                state.countdown = Some(Countdown {
                    request_id: id,
                    phone_id: request.phone_id,
                    phone_name: phone_name.clone(),
                    mode: request.mode,
                    test_mode,
                    state: ReportState::Countdown,
                    refusal: None,
                    ends_at: Utc::now().timestamp_millis() + self.countdown_milliseconds(),
                    active: true,
                });
            }
            (!busy).then_some(test_mode)
        };
        let Some(test_mode) = started else {
            self.log(format!("Request rejected: {}", Reason::Busy.explanation()));
            return self.report(id, ReportState::Rejected, Some(Reason::Busy));
        };
        self.log_as(
            test_mode,
            format!(
                "Request accepted from '{phone_name}' ({})",
                request.mode.as_str()
            ),
        );
        self.report(id, ReportState::Countdown, None);
        let shown = self
            .inner
            .screen
            .get()
            .is_some_and(|screen| screen.show_countdown());
        if shown {
            tauri::async_runtime::spawn(self.clone().count_down(id, generation));
        } else {
            self.cancel_if("the countdown could not be shown", |_| true);
        }
    }
    async fn count_down(self, id: Uuid, generation: u64) {
        let timings = self.inner.timings;
        let ends = Instant::now() + timings.countdown;
        let mut previous = now();
        loop {
            tokio::time::sleep(timings.tick).await;
            if !self.is_counting(id) {
                return;
            }
            let current = now();
            if current - previous > SLEEP_GAP_SECONDS {
                return self.cancel_if("the computer slept", |_| true);
            }
            previous = current;
            if self.inner.authentication.generation() != generation {
                return self.cancel_if("the account signed out", |_| true);
            }
            if Instant::now() >= ends {
                break;
            }
        }
        // Checked again last, so nothing revoked during the countdown can run.
        if !self.is_still_allowed().await {
            return self.cancel_if("it is no longer allowed", |_| true);
        }
        // From here on, cancelling no longer works.
        let (mode, test_mode, test_block) = {
            let mut state = self.state();
            let test_block = state.test_block;
            let Some(countdown) = state.countdown.as_mut().filter(|countdown| {
                countdown.request_id == id && countdown.state == ReportState::Countdown
            }) else {
                return;
            };
            countdown.state = ReportState::ShuttingDown;
            countdown.active = !countdown.test_mode || test_block;
            (countdown.mode, countdown.test_mode, test_block)
        };
        let answer = if test_mode {
            self.log_as(
                true,
                "Countdown finished. Windows would shut down now. Nothing was shut down.".into(),
            );
            Ok(())
        } else {
            self.shut_down(mode).await
        };
        self.report(id, ReportState::ShuttingDown, None);
        if test_mode && !test_block {
            return;
        }
        if answer.is_ok() {
            tokio::time::sleep(timings.blocked_after).await;
            self.log_as(
                test_mode,
                if test_mode {
                    "Pretending that an app with unsaved work blocked the shutdown".into()
                } else {
                    "This computer is still on. An app may have unsaved work".into()
                },
            );
        }
        if let Some(countdown) = self.state().countdown.as_mut() {
            countdown.state = ReportState::Blocked;
            countdown.active = false;
        }
        self.report(id, ReportState::Blocked, answer.err().flatten());
    }
    /// Returns whether Windows accepted, or a reason that the phone can explain.
    /// Windows closes apps after answering.
    async fn shut_down(&self, mode: Mode) -> Result<(), Option<Reason>> {
        let Some(power) = self.inner.power.get().cloned() else {
            return Err(None);
        };
        let answer = tauri::async_runtime::spawn_blocking(move || power.shut_down(mode)).await;
        let (result, message) = match answer {
            Ok(Ok(())) => (
                Ok(()),
                "Countdown finished. Windows is shutting down".into(),
            ),
            Ok(Err(refused)) => {
                if let Some(countdown) = self.state().countdown.as_mut() {
                    countdown.refusal = Some(refused.to_string());
                }
                (
                    Err(refused.is_locked().then_some(Reason::Locked)),
                    format!("Windows did not shut down: {refused}"),
                )
            }
            Err(_) => (Err(None), "Windows could not be asked to shut down".into()),
        };
        self.log_as(false, message);
        result
    }
    fn is_counting(&self, id: Uuid) -> bool {
        self.state().countdown.as_ref().is_some_and(|countdown| {
            countdown.request_id == id && countdown.state == ReportState::Countdown
        })
    }
    async fn is_still_allowed(&self) -> bool {
        let Some(phone_id) = self
            .state()
            .countdown
            .as_ref()
            .map(|countdown| countdown.phone_id)
        else {
            return false;
        };
        let Ok(Some(device)) = self.inner.cloud.registered_device().await else {
            return false;
        };
        let phone = self
            .inner
            .repository
            .phone(device.workspace_id, device.device_id, phone_id)
            .await;
        matches!(phone, Ok(Some(_))) && self.is_enabled().await.unwrap_or(false)
    }
    fn cancel_if(&self, why: &str, applies: impl Fn(&Countdown) -> bool) {
        let (id, test_mode) = {
            let mut state = self.state();
            let Some(countdown) = state.countdown.as_mut().filter(|countdown| {
                countdown.state == ReportState::Countdown && applies(countdown)
            }) else {
                return;
            };
            countdown.state = ReportState::Cancelled;
            countdown.active = false;
            (countdown.request_id, countdown.test_mode)
        };
        self.log_as(test_mode, format!("Shutdown cancelled: {why}"));
        self.report(id, ReportState::Cancelled, None);
    }

    async fn run(self) {
        if self.has_test_mode() {
            self.load_test_mode().await;
        }
        let mut failures = 0;
        while !self.is_stopped() {
            let started = Instant::now();
            let (error, asked_server) = match self.prepare().await {
                Ok(Some(session)) => match self.connect(&session).await {
                    Ended::Changed => {
                        failures = 0;
                        continue;
                    }
                    Ended::Failed(error) => (error, true),
                },
                // Turning it on or pairing a phone wakes this.
                Ok(None) => {
                    failures = 0;
                    self.inner.wake.notified().await;
                    continue;
                }
                Err(error) => (error, false),
            };
            self.set_connection(match error {
                RemoteControlError::SetupRequired => Connection::SetupRequired,
                RemoteControlError::SignInRequired => Connection::SignInRequired,
                RemoteControlError::NotDeployed => Connection::NotDeployed,
                _ => Connection::Offline,
            });
            if started.elapsed() > STABLE_AFTER {
                failures = 0;
            }
            let delay = pause(error, asked_server, failures);
            failures += 1;
            let _ = tokio::time::timeout(delay, self.inner.wake.notified()).await;
        }
    }
    /// Returns nothing when no connection is needed. Does not ask the Worker.
    async fn prepare(&self) -> Result<Option<DeviceSession>, RemoteControlError> {
        if !self.is_enabled().await? {
            self.set_connection(Connection::Off);
            return Ok(None);
        }
        let device = self
            .inner
            .cloud
            .registered_device()
            .await?
            .ok_or(RemoteControlError::SetupRequired)?;
        if self.removed_phones(&device).await?.is_empty() && !self.is_needed(&device).await? {
            self.set_connection(Connection::NoPhones);
            return Ok(None);
        }
        Ok(Some(self.inner.cloud.device_session().await?))
    }
    async fn is_needed(&self, device: &RegisteredDevice) -> Result<bool, RemoteControlError> {
        if !self.is_enabled().await? || self.is_stopped() {
            return Ok(false);
        }
        Ok(self.is_pairing()
            || !self
                .inner
                .repository
                .phones(device.workspace_id, device.device_id)
                .await?
                .is_empty())
    }
    fn is_pairing(&self) -> bool {
        self.state()
            .pairing
            .as_ref()
            .is_some_and(Pairing::is_active)
    }
    async fn removed_phones(
        &self,
        device: &RegisteredDevice,
    ) -> Result<Vec<String>, RemoteControlError> {
        Ok(self
            .inner
            .repository
            .removed_phones(device.workspace_id, device.device_id)
            .await?)
    }
    /// Tells the Worker about removed phones, then whether to stay connected.
    async fn settle(&self, session: &DeviceSession) -> Result<bool, RemoteControlError> {
        for id in self.removed_phones(&session.device).await? {
            connection::call(
                &connection::client()?,
                session,
                Method::DELETE,
                &format!("/v1/remote/phones/{id}"),
                None,
            )
            .await?;
            self.inner.repository.forget_removed_phone(&id).await?;
        }
        self.is_needed(&session.device).await
    }
    async fn connect(&self, session: &DeviceSession) -> Ended {
        self.set_connection(Connection::Connecting);
        match self.settle(session).await {
            Ok(true) => {}
            Ok(false) => return Ended::Changed,
            Err(error) => return Ended::Failed(error),
        }
        let opened = match connection::client() {
            Ok(client) => connection::open(&client, session).await,
            Err(error) => Err(error),
        };
        let mut socket = match opened {
            Ok(socket) => socket,
            Err(error) => return Ended::Failed(error),
        };
        self.set_connection(Connection::Connected);
        let mut awaiting_answer = false;
        let ended = self
            .serve(&mut socket, session, &mut awaiting_answer)
            .await
            .unwrap_or_else(Ended::Failed);
        if matches!(ended, Ended::Changed) {
            // Last words, such as a cancelled countdown, before closing.
            for report in self
                .reports()
                .into_iter()
                .skip(usize::from(awaiting_answer))
            {
                let _ = send(&mut socket, &report).await;
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
        ended
    }
    async fn serve(
        &self,
        socket: &mut Socket,
        session: &DeviceSession,
        awaiting_answer: &mut bool,
    ) -> Result<Ended, RemoteControlError> {
        let mut tick = tokio::time::interval(self.inner.timings.tick);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut previous = now();
        let mut next_ping = Instant::now() + self.inner.timings.ping;
        let mut awaiting_pong = false;
        let mut was_pairing = self.is_pairing();
        loop {
            if !*awaiting_answer {
                let next = self.reports().into_iter().next();
                if let Some(report) = next {
                    send(socket, &report).await?;
                    *awaiting_answer = true;
                }
            }
            tokio::select! {
                message = socket.next() => match message {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                        Ok(ServerMessage::Request { request }) => {
                            self.receive_request(request, session).await;
                        }
                        Ok(ServerMessage::Pairing { pairing_id, phone }) => {
                            self.receive_phone(pairing_id, phone, session).await;
                        }
                        Ok(ServerMessage::Cancel { request_id }) => {
                            self.cancel_from_phone(request_id);
                        }
                        Ok(ServerMessage::Ack {} | ServerMessage::Error {}) => {
                            if std::mem::take(awaiting_answer) {
                                self.state().reports.pop_front();
                            }
                        }
                        Err(_) => tracing::warn!("Ignored an unknown remote control message"),
                    },
                    Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => {
                        return Err(RemoteControlError::Offline)
                    }
                    Some(Ok(_)) => {}
                },
                () = self.inner.wake.notified() => {
                    if !self.settle(session).await? {
                        return Ok(Ended::Changed);
                    }
                }
                _ = tick.tick() => {
                    let current = now();
                    let slept = current - previous > SLEEP_GAP_SECONDS;
                    previous = current;
                    if slept
                        || current >= session.expires_at - RENEW_BEFORE_EXPIRY_SECONDS
                        || self.inner.authentication.generation() != session.generation
                        || self.inner.cloud.registered_device().await?.as_ref()
                            != Some(&session.device)
                    {
                        return Ok(Ended::Changed);
                    }
                    if std::mem::replace(&mut was_pairing, self.is_pairing()) && !was_pairing {
                        self.changed();
                        self.inner.wake.notify_one();
                    }
                    if Instant::now() >= next_ping {
                        if awaiting_pong {
                            return Err(RemoteControlError::Offline);
                        }
                        socket
                            .send(Message::Ping(Vec::new().into()))
                            .await
                            .map_err(|_| RemoteControlError::Offline)?;
                        awaiting_pong = true;
                        next_ping = Instant::now() + self.inner.timings.ping;
                    }
                }
            }
        }
    }
}
async fn send(socket: &mut Socket, report: &Report) -> Result<(), RemoteControlError> {
    let text = serde_json::to_string(report).map_err(|_| RemoteControlError::Storage)?;
    socket
        .send(Message::text(text))
        .await
        .map_err(|_| RemoteControlError::Offline)
}
