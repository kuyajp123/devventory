use crate::features::cloud_sync::SyncError;
use crate::shared::errors::command::CommandError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum RemoteControlError {
    #[error("Remote control is turned off")]
    Disabled,
    #[error("This computer is not connected to an account")]
    SetupRequired,
    #[error("Sign in again to use remote control")]
    SignInRequired,
    #[error("The server does not support remote control yet")]
    NotDeployed,
    #[error("The server is unreachable")]
    Offline,
    #[error("The QR code is no longer valid")]
    PairingEnded,
    #[error("Too many phones are paired")]
    PhoneLimit,
    #[error("Test mode is only available in development")]
    TestModeUnavailable,
    #[error("Local remote control data is unavailable")]
    Storage,
}
impl From<SyncError> for RemoteControlError {
    fn from(error: SyncError) -> Self {
        use crate::features::authentication::AuthError;
        match error {
            SyncError::Authentication(
                AuthError::Offline | AuthError::RateLimited | AuthError::InvalidResponse,
            ) => Self::Offline,
            SyncError::Authentication(_) => Self::SignInRequired,
            SyncError::Storage(_) => Self::Storage,
            _ => Self::SetupRequired,
        }
    }
}
impl From<RemoteControlError> for CommandError {
    fn from(error: RemoteControlError) -> Self {
        match error {
            RemoteControlError::SignInRequired => Self::authentication("AUTH_SESSION_EXPIRED"),
            RemoteControlError::Storage => Self::storage_unavailable(),
            RemoteControlError::Disabled => Self::remote_control_disabled(),
            RemoteControlError::SetupRequired => Self::remote_control_setup_required(),
            RemoteControlError::NotDeployed => Self::remote_control_not_deployed(),
            RemoteControlError::Offline => Self::remote_control_offline(),
            RemoteControlError::PairingEnded => Self::remote_control_pairing_ended(),
            RemoteControlError::PhoneLimit => Self::remote_control_phone_limit(),
            RemoteControlError::TestModeUnavailable => {
                Self::operation_unavailable("Test mode is only in the development version.")
            }
        }
    }
}
impl From<sqlx::Error> for RemoteControlError {
    fn from(_: sqlx::Error) -> Self {
        Self::Storage
    }
}
