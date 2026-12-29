use super::protocol::Mode;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_MACHINE_LOCKED, ERROR_SHUTDOWN_IN_PROGRESS,
    ERROR_SHUTDOWN_USERS_LOGGED_ON, ERROR_SUCCESS, LUID,
};
use windows_sys::Win32::Security::{
    AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED,
    SE_SHUTDOWN_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows_sys::Win32::System::Shutdown::{
    SHUTDOWN_FORCE_OTHERS, SHUTDOWN_FORCE_SELF, SHUTDOWN_POWEROFF,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcessToken, SetProcessShutdownParameters,
};

/// Windows closes apps from high to low. Apps start at 0x280, and this is the
/// lowest an app can choose.
const CLOSE_LAST: u32 = 0x100;

/// Windows did not accept the shutdown. Holds its error number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Refused(pub(crate) u32);
impl Refused {
    /// Windows shuts down a locked computer only by force. Devventory never
    /// does that on its own, because it could lose unsaved work.
    pub(crate) fn is_locked(self) -> bool {
        self.0 == ERROR_MACHINE_LOCKED
    }
}
impl std::fmt::Display for Refused {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.0 {
            ERROR_MACHINE_LOCKED => formatter.write_str("this computer is locked"),
            ERROR_SHUTDOWN_USERS_LOGGED_ON => formatter.write_str("another user is signed in"),
            ERROR_SHUTDOWN_IN_PROGRESS => {
                formatter.write_str("an earlier shutdown is still waiting")
            }
            error => write!(formatter, "Windows error {error}"),
        }
    }
}

/// What the service needs from Windows, so its tests cannot shut anything down.
pub(crate) trait Power: Send + Sync {
    /// Returns once Windows accepts or refuses, before any app closes.
    fn shut_down(&self, mode: Mode) -> Result<(), Refused>;
}

/// Really shuts down this laptop.
pub(crate) struct WindowsPower;
impl Power for WindowsPower {
    fn shut_down(&self, mode: Mode) -> Result<(), Refused> {
        prepare()?;
        initiate(flags(mode))
    }
}
/// Without a force flag, an app with unsaved work can stop the shutdown, and
/// Windows refuses while another user is signed in.
pub(super) fn flags(mode: Mode) -> u32 {
    match mode {
        Mode::Normal => SHUTDOWN_POWEROFF,
        Mode::Force => SHUTDOWN_POWEROFF | SHUTDOWN_FORCE_SELF | SHUTDOWN_FORCE_OTHERS,
    }
}
/// Does everything except the shutdown itself.
pub(super) fn prepare() -> Result<(), Refused> {
    // Devventory has to outlive other apps to notice that one blocks the shutdown.
    // SAFETY: takes no pointers and only affects this process.
    if unsafe { SetProcessShutdownParameters(CLOSE_LAST, 0) } == 0 {
        tracing::warn!("A blocked shutdown may not be noticed");
    }
    // SAFETY: every pointer is null where allowed or to a live local value.
    let error = unsafe {
        let mut token = null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
            &mut token,
        ) == 0
        {
            return Err(Refused(GetLastError()));
        }
        let mut privileges = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES {
                Luid: LUID {
                    LowPart: 0,
                    HighPart: 0,
                },
                Attributes: SE_PRIVILEGE_ENABLED,
            }],
        };
        let id = &mut privileges.Privileges[0].Luid;
        if LookupPrivilegeValueW(null(), SE_SHUTDOWN_NAME, id) != 0 {
            AdjustTokenPrivileges(token, 0, &privileges, 0, null_mut(), null_mut());
        }
        // Adjusting reports success even when nothing was granted.
        let error = GetLastError();
        CloseHandle(token);
        error
    };
    if error == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(Refused(error))
    }
}
/// The only code that shuts down the computer.
#[cfg(not(test))]
fn initiate(flags: u32) -> Result<(), Refused> {
    use windows_sys::Win32::System::Shutdown::{
        InitiateShutdownW, SHTDN_REASON_FLAG_PLANNED, SHTDN_REASON_MAJOR_OTHER,
        SHTDN_REASON_MINOR_OTHER,
    };
    let reason = SHTDN_REASON_MAJOR_OTHER | SHTDN_REASON_MINOR_OTHER | SHTDN_REASON_FLAG_PLANNED;
    // SAFETY: null means this computer, without a message.
    match unsafe { InitiateShutdownW(null(), null(), 0, flags, reason) } {
        ERROR_SUCCESS => Ok(()),
        error => Err(Refused(error)),
    }
}
/// Test builds do not contain the real one, so no test can ever reach it.
#[cfg(test)]
fn initiate(_flags: u32) -> Result<(), Refused> {
    Err(Refused(
        windows_sys::Win32::Foundation::ERROR_CALL_NOT_IMPLEMENTED,
    ))
}
