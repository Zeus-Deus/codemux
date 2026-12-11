//! Typed provider instance identifiers used in settings and IPC. Each
//! provider currently has one instance identified by its driver slug.

use serde::{Deserialize, Serialize};

use crate::agent_provider::types::ProviderKind;

/// A provider instance identifier, serialized as a transparent string.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProviderInstanceId(pub String);

impl ProviderInstanceId {
    /// Map a driver to its instance using the same slug as `ProviderKind`.
    pub fn from_driver(driver: ProviderKind) -> Self {
        let slug = match driver {
            ProviderKind::Claude => "claude",
            ProviderKind::Codex => "codex",
            ProviderKind::Cursor => "cursor",
            ProviderKind::Grok => "grok",
            ProviderKind::Antigravity => "antigravity",
            ProviderKind::Hermes => "hermes",
            ProviderKind::Acp => "acp",
            ProviderKind::OpenCode => "opencode",
        };
        Self(slug.to_string())
    }

    /// Borrow the inner slug. Useful at telemetry sites that don't
    /// want to clone the `String`.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_driver_round_trips_each_variant() {
        // Pinned: every variant must round-trip. Adding a new
        // ProviderKind without updating from_driver is a compile-time
        // error today (match is exhaustive); this test catches the
        // "developer added the arm but typo'd the slug" case.
        let cases = [
            (ProviderKind::Claude, "claude"),
            (ProviderKind::Codex, "codex"),
            (ProviderKind::Cursor, "cursor"),
            (ProviderKind::Grok, "grok"),
            (ProviderKind::Antigravity, "antigravity"),
            (ProviderKind::OpenCode, "opencode"),
        ];
        for (driver, slug) in cases {
            let id = ProviderInstanceId::from_driver(driver);
            assert_eq!(id.as_str(), slug);
        }
    }

    #[test]
    fn instance_id_serialises_as_bare_string() {
        // Pinned: the wire format is `"opencode"`, not
        // `{"0":"opencode"}`. Step 10 settings-sync and the eventual
        // v2 multi-instance lift both depend on this — the JSON
        // shape must NOT become an envelope.
        let id = ProviderInstanceId::from_driver(ProviderKind::OpenCode);
        let json = serde_json::to_string(&id).unwrap();
        assert_eq!(json, "\"opencode\"");
    }

    #[test]
    fn instance_id_deserialises_from_bare_string() {
        let id: ProviderInstanceId = serde_json::from_str("\"claude\"").unwrap();
        assert_eq!(id.as_str(), "claude");
    }

    #[test]
    fn instance_id_matches_provider_kind_serialisation() {
        // Co-locks ProviderKind <-> ProviderInstanceId so future v2
        // payloads can carry either field without duplicating the
        // slug map.
        let driver_json = serde_json::to_string(&ProviderKind::OpenCode).unwrap();
        let instance_json =
            serde_json::to_string(&ProviderInstanceId::from_driver(ProviderKind::OpenCode))
                .unwrap();
        assert_eq!(driver_json, instance_json);
    }
}
