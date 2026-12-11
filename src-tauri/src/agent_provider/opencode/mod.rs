//! OpenCode integration for the shared chat runtime.
//!
//! The server manager maintains a local HTTP server. The provider handles
//! chat lifecycle and capability discovery, and the per-chat SSE listener
//! translates server events into shared runtime events.

pub mod agent;
pub mod api;
pub mod capabilities;
pub mod client;
pub mod discovery;
pub mod manager;
pub mod managed;
pub mod protocol;
pub mod server;
pub mod session;
pub mod sse;
pub mod translate;
pub mod v2;

pub use agent::{OpenCodeAgentProvider, OpenCodeProviderConfig};
pub use capabilities::opencode_stage1_placeholder;
pub use client::{OpenCodeClient, OpenCodeClientConfig, OpenCodeModel, OpenCodeProviderEntry};
pub use discovery::{check_opencode_availability, OpenCodeAvailability, MINIMUM_OPENCODE_VERSION};
pub use manager::{OpenCodeServerHandle, OpenCodeServerManager};
pub use server::OpenCodeServer;
pub use session::OpenCodeSession;
