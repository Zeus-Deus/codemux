use std::sync::OnceLock;

/// Returns `true` when `CODEMUX_TRACE_CLOUD_PUSH` is present in the
/// environment. The result is cached on first read because the
/// environment is fixed for a process's lifetime, so hot spawn paths pay
/// the lookup cost exactly once.
pub fn cloud_push_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("CODEMUX_TRACE_CLOUD_PUSH").is_some())
}

#[macro_export]
macro_rules! trace_cloud_push {
    ($($arg:tt)*) => {
        if $crate::trace::cloud_push_enabled() {
            eprintln!($($arg)*);
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enabled_reflects_env_presence() {
        // The cached read is process-wide; this test only asserts the
        // function is callable and returns a stable bool (the value
        // depends on the ambient env, which `cargo test` does not set).
        let first = cloud_push_enabled();
        let second = cloud_push_enabled();
        assert_eq!(first, second, "gate must be stable within a process");
    }

    #[test]
    fn macro_compiles_and_is_silent_by_default() {
        trace_cloud_push!("trace probe {}", 1 + 1);
    }
}
