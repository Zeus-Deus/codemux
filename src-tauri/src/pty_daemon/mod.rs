pub mod client;
pub mod manifest;
pub mod protocol;
pub mod server;
pub mod supervisor;

pub use client::{PtyDaemonClient, PtyDaemonError};
pub use protocol::{DaemonSessionInfo, PROTOCOL_VERSION};
pub use supervisor::ensure_daemon;

pub fn desktop_build_id() -> String {
    format!(
        "{}-{}-{PROTOCOL_VERSION}",
        crate::APP_DIR_NAME,
        env!("CARGO_PKG_VERSION")
    )
}
