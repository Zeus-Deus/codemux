//! Classify terminal provider errors. Compaction lifecycle and output caps
//! are independent of whether the provider rejected the input context.
use serde_json::Value;

pub(super) fn claude(result: &Value) -> bool {
    if result["terminal_reason"] == "prompt_too_long" {
        return true;
    }
    // Older SDKs only return this diagnostic on the failed API result.
    let prompt_too_long = |value: &Value| {
        value.as_str().is_some_and(|text| {
            let text = text.trim();
            text.eq_ignore_ascii_case("Prompt is too long")
                || text.split_once(": ").is_some_and(|(prefix, limits)| {
                    prefix.eq_ignore_ascii_case("Prompt is too long")
                        && limits.split_once(" tokens > ").is_some_and(|(used, max)| {
                            used.parse::<u64>().is_ok()
                                && max.trim_end_matches(" tokens").parse::<u64>().is_ok()
                        })
                })
        })
    };
    (result["is_error"] == true && prompt_too_long(&result["result"]))
        || (result["subtype"] == "error_during_execution"
            && result["errors"]
                .as_array()
                .is_some_and(|errors| errors.iter().any(prompt_too_long)))
}

pub(super) fn codex(info: Option<&Value>) -> bool {
    info.is_some_and(|info| {
        info == "contextWindowExceeded" || info.get("contextWindowExceeded").is_some()
    })
}

pub(super) fn opencode(name: &str, data: &Value) -> bool {
    name == "ContextOverflowError"
        || (name == "provider.invalid-request" && data["kind"] == "context-overflow")
}

pub(super) fn acp(error: &Value) -> bool {
    // ACP has no overflow stop reason. Use an upstream API's structured
    // error code if the adapter includes it in the error data.
    [
        "/code",
        "/error/code",
        "/agentResult/code",
        "/_meta/agentResult/code",
    ]
    .into_iter()
    .any(|path| {
        error
            .pointer(path)
            .is_some_and(|code| code == "context_length_exceeded")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn context_handoff_classifies_claude_terminal_results() {
        assert!(claude(
            &json!({"subtype":"error_during_execution","terminal_reason":"prompt_too_long"})
        ));
        assert!(claude(
            &json!({"subtype":"success","is_error":true,"result":"Prompt is too long: 220001 tokens > 200000 tokens"})
        ));
        assert!(!claude(
            &json!({"type":"system","subtype":"compact_boundary"})
        ));
        assert!(!claude(
            &json!({"subtype":"success","is_error":false,"result":"Prompt is too long"})
        ));
        assert!(!claude(
            &json!({"subtype":"error_max_turns","terminal_reason":"max_turns"})
        ));
    }

    #[test]
    fn context_handoff_classifies_codex_turn_error_info() {
        assert!(codex(Some(&json!("contextWindowExceeded"))));
        assert!(codex(Some(&json!({"contextWindowExceeded":{}}))));
        assert!(!codex(Some(&json!("usageLimitExceeded"))));
        assert!(!codex(None));
    }

    #[test]
    fn context_handoff_classifies_opencode_session_errors() {
        assert!(opencode(
            "ContextOverflowError",
            &json!({"message":"Context overflow"})
        ));
        assert!(opencode(
            "provider.invalid-request",
            &json!({"kind":"context-overflow"})
        ));
        assert!(!opencode("MessageOutputLengthError", &json!({})));
    }

    #[test]
    fn context_handoff_classifies_acp_upstream_error_codes() {
        assert!(acp(&json!({"error":{"code":"context_length_exceeded"}})));
        assert!(acp(
            &json!({"stopReason":"error","_meta":{"agentResult":{"code":"context_length_exceeded"}}})
        ));
        assert!(!acp(&json!({"stopReason":"max_tokens"})));
        assert!(!acp(
            &json!({"message":"context_length_exceeded", "code":-32603})
        ));
        assert!(!acp(&json!({"kind":"auto_compact_failed"})));
    }
}
