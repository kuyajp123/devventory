pub(crate) mod commands;
mod connection;
mod error;
mod model;
mod power;
mod protocol;
mod repository;
mod screen;
mod service;
mod window;

pub(crate) use power::WindowsPower;
pub(crate) use service::RemoteControlService;
pub(crate) use window::{handle_countdown_window_event, DesktopScreen, COUNTDOWN_WINDOW_LABEL};

#[cfg(test)]
mod connection_tests;
#[cfg(test)]
mod tests;
