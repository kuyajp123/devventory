/// What the service needs from the desktop, so its tests need no window.
pub(crate) trait Screen: Send + Sync {
    /// Something shown to the user changed.
    fn changed(&self);
    /// Returns false when the countdown cannot be shown, so it must not run.
    fn show_countdown(&self) -> bool;
}
