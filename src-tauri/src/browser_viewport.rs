use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ViewportSpec {
    pub width: u32,
    pub height: u32,
    pub dpr: f64,
}

impl ViewportSpec {
    pub const fn new(width: u32, height: u32, dpr: f64) -> Self {
        Self { width, height, dpr }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Preset {
    pub name: &'static str,
    pub spec: ViewportSpec,
    pub description: &'static str,
}

/// The canonical preset table. Order matters — `list_presets()` returns
/// them in this order so the CLI and MCP listing UX flows mobile → tablet
/// → desktop top-down.
pub const PRESETS: &[Preset] = &[
    Preset {
        name: "mobile-small",
        spec: ViewportSpec::new(320, 568, 2.0),
        description: "Small phones (iPhone SE class, older Androids)",
    },
    Preset {
        name: "mobile",
        spec: ViewportSpec::new(390, 844, 3.0),
        description: "Standard modern phones (iPhone 13/14/15, Pixel 7)",
    },
    Preset {
        name: "mobile-large",
        spec: ViewportSpec::new(430, 932, 3.0),
        description: "Large phones (iPhone Pro Max, Pixel Pro)",
    },
    Preset {
        name: "tablet",
        spec: ViewportSpec::new(768, 1024, 2.0),
        description: "Tablets in portrait (iPad mini/Air)",
    },
    Preset {
        name: "tablet-large",
        spec: ViewportSpec::new(1024, 1366, 2.0),
        description: "Large tablets in portrait (iPad Pro 12.9\")",
    },
    Preset {
        name: "desktop",
        spec: ViewportSpec::new(1280, 800, 1.0),
        description: "Standard desktop / laptop (matches Tailwind `xl:` breakpoint)",
    },
    Preset {
        name: "desktop-large",
        spec: ViewportSpec::new(1920, 1080, 1.0),
        description: "Full-HD desktop monitor",
    },
];

pub const RESET_SPEC: ViewportSpec = ViewportSpec::new(1280, 800, 1.0);

pub fn resolve_default_setting(raw: Option<&str>) -> Option<ViewportSpec> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("reset"))
        .and_then(|s| parse_spec(s, None).ok())
}

pub fn configured_default_viewport() -> Option<ViewportSpec> {
    let cached = crate::settings_sync::load_cache()?;
    resolve_default_setting(cached.browser.default_viewport.as_deref())
}

pub fn configured_default_spec() -> ViewportSpec {
    configured_default_viewport().unwrap_or(RESET_SPEC)
}

pub fn parse_spec_configured(
    input: &str,
    dpr_override: Option<f64>,
) -> Result<ViewportSpec, ParseError> {
    if input.trim().eq_ignore_ascii_case("reset") {
        let mut spec = configured_default_spec();
        if let Some(dpr) = dpr_override {
            validate_dpr(dpr)?;
            spec.dpr = dpr;
        }
        return Ok(spec);
    }
    parse_spec(input, dpr_override)
}

#[derive(Debug, PartialEq)]
pub enum ParseError {
    UnknownPreset(String),
    InvalidDimensions(String),
    InvalidDpr(f64),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownPreset(name) => {
                let names: Vec<_> = PRESETS.iter().map(|p| p.name).collect();
                write!(
                    f,
                    "Unknown viewport preset '{name}'. Available: {} (or 'reset', or a custom WxH like '390x844').",
                    names.join(", ")
                )
            }
            Self::InvalidDimensions(s) => write!(
                f,
                "Invalid viewport dimensions '{s}'. Expected 'WxH' like '390x844' with positive integers."
            ),
            Self::InvalidDpr(v) => write!(
                f,
                "Invalid --dpr {v}. Must be a positive number between 0.5 and 5.0 (e.g. 1, 2, 3)."
            ),
        }
    }
}

impl std::error::Error for ParseError {}

pub fn parse_spec(input: &str, dpr_override: Option<f64>) -> Result<ViewportSpec, ParseError> {
    let trimmed = input.trim();

    if trimmed.eq_ignore_ascii_case("reset") {
        let mut spec = RESET_SPEC;
        if let Some(dpr) = dpr_override {
            validate_dpr(dpr)?;
            spec.dpr = dpr;
        }
        return Ok(spec);
    }

    if let Some(preset) = PRESETS
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(trimmed))
    {
        let mut spec = preset.spec;
        if let Some(dpr) = dpr_override {
            validate_dpr(dpr)?;
            spec.dpr = dpr;
        }
        return Ok(spec);
    }

    let lowered = trimmed.to_ascii_lowercase();
    if looks_like_wxh(&lowered) {
        let (w_str, h_str) = lowered
            .split_once('x')
            .expect("looks_like_wxh guarantees the separator");
        let w: u32 = w_str
            .parse()
            .map_err(|_| ParseError::InvalidDimensions(trimmed.to_string()))?;
        let h: u32 = h_str
            .parse()
            .map_err(|_| ParseError::InvalidDimensions(trimmed.to_string()))?;
        if w == 0 || h == 0 {
            return Err(ParseError::InvalidDimensions(trimmed.to_string()));
        }
        if w > 7680 || h > 7680 {
            return Err(ParseError::InvalidDimensions(trimmed.to_string()));
        }
        let dpr = match dpr_override {
            Some(d) => {
                validate_dpr(d)?;
                d
            }
            None => 1.0,
        };
        return Ok(ViewportSpec::new(w, h, dpr));
    }

    Err(ParseError::UnknownPreset(trimmed.to_string()))
}

fn looks_like_wxh(s: &str) -> bool {
    let Some((w, h)) = s.split_once('x') else {
        return false;
    };
    !w.is_empty()
        && !h.is_empty()
        && w.bytes().all(|b| b.is_ascii_digit())
        && h.bytes().all(|b| b.is_ascii_digit())
}

fn validate_dpr(dpr: f64) -> Result<(), ParseError> {
    if !dpr.is_finite() || dpr < 0.5 || dpr > 5.0 {
        Err(ParseError::InvalidDpr(dpr))
    } else {
        Ok(())
    }
}

pub fn list_presets() -> Vec<Preset> {
    PRESETS.to_vec()
}

pub fn socket_action(spec: ViewportSpec) -> serde_json::Value {
    serde_json::json!({
        "kind": "viewport",
        "width": spec.width,
        "height": spec.height,
        "scale": spec.dpr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_names_are_unique() {
        let mut names: Vec<&str> = PRESETS.iter().map(|p| p.name).collect();
        names.sort();
        let total = names.len();
        names.dedup();
        assert_eq!(names.len(), total, "duplicate preset name in PRESETS");
    }

    #[test]
    fn resolve_default_setting_some_or_none() {
        let spec = resolve_default_setting(Some("2560x1440")).expect("custom WxH should resolve");
        assert_eq!((spec.width, spec.height, spec.dpr), (2560, 1440, 1.0));

        let spec = resolve_default_setting(Some("desktop-large")).expect("preset should resolve");
        assert_eq!((spec.width, spec.height), (1920, 1080));

        assert_eq!(resolve_default_setting(None), None);
        assert_eq!(resolve_default_setting(Some("")), None);
        assert_eq!(resolve_default_setting(Some("   ")), None);
        assert_eq!(resolve_default_setting(Some("reset")), None);
        assert_eq!(resolve_default_setting(Some("not-a-preset")), None);
        assert_eq!(resolve_default_setting(Some("0x0")), None);
    }

    #[test]
    fn parse_spec_accepts_presets_and_dimensions() {
        for (input, dpr, expected) in [
            ("mobile", None, (390, 844, 3.0)),
            ("DESKTOP", None, (1280, 800, 1.0)),
            ("Tablet-Large", None, (1024, 1366, 2.0)),
            ("  mobile  ", None, (390, 844, 3.0)),
            ("390x844", None, (390, 844, 1.0)),
            ("800X600", None, (800, 600, 1.0)),
            ("mobile", Some(2.0), (390, 844, 2.0)),
        ] {
            let spec = parse_spec(input, dpr).unwrap();
            assert_eq!((spec.width, spec.height, spec.dpr), expected, "{input:?} {dpr:?}");
        }
        assert_eq!(parse_spec("reset", None).unwrap(), RESET_SPEC);
        assert_eq!(parse_spec("RESET", None).unwrap(), RESET_SPEC);
    }

    #[test]
    fn parse_spec_rejects_bad_input_with_the_right_error() {
        for input in ["iphone-25-pro-supermax", "phoenix", "examplexname", "ipxconfig", "aaaxbbb", "800x"] {
            let err = parse_spec(input, None).unwrap_err();
            assert!(matches!(err, ParseError::UnknownPreset(_)), "{input}: {err:?}");
        }
        let msg = parse_spec("iphone-25-pro-supermax", None).unwrap_err().to_string();
        assert!(msg.contains("mobile") && msg.contains("desktop") && msg.contains("WxH"), "{msg}");

        for input in ["0x600", "800x0", "99999999999x600", "99999x600"] {
            let err = parse_spec(input, None).unwrap_err();
            assert!(matches!(err, ParseError::InvalidDimensions(_)), "{input}: {err:?}");
        }
        for dpr in [0.0, -1.0, 100.0, f64::NAN] {
            let err = parse_spec("mobile", Some(dpr)).unwrap_err();
            assert!(matches!(err, ParseError::InvalidDpr(_)), "{dpr}: {err:?}");
        }
    }

    #[test]
    fn looks_like_wxh_requires_two_digit_halves() {
        for input in ["390x844", "1x1", "9999x9999"] {
            assert!(looks_like_wxh(input), "{input}");
        }
        for input in ["phoenix", "supermax", "mobile", "390xfoo", "fooxbar", "x", "390x", "x844"] {
            assert!(!looks_like_wxh(input), "{input}");
        }
    }

    #[test]
    fn every_preset_round_trips_through_parse_spec() {
        for preset in PRESETS {
            let spec = parse_spec(preset.name, None).unwrap();
            assert_eq!(
                spec, preset.spec,
                "preset {} round-trip mismatch",
                preset.name
            );
        }
    }

    #[test]
    fn mobile_presets_have_retina_dpr() {
        for preset in PRESETS {
            if preset.name.starts_with("mobile") || preset.name.starts_with("tablet") {
                assert!(
                    preset.spec.dpr >= 2.0,
                    "mobile/tablet preset {} should have DPR >= 2.0 to simulate retina; got {}",
                    preset.name,
                    preset.spec.dpr
                );
            }
        }
    }

    #[test]
    fn desktop_presets_have_unity_dpr() {
        for preset in PRESETS {
            if preset.name.starts_with("desktop") {
                assert_eq!(
                    preset.spec.dpr, 1.0,
                    "desktop preset {} should have DPR=1.0; got {}",
                    preset.name, preset.spec.dpr
                );
            }
        }
    }

    #[test]
    fn mobile_widths_match_css_pixel_reality() {
        assert_eq!(parse_spec("mobile-small", None).unwrap().width, 320);
        assert_eq!(parse_spec("mobile", None).unwrap().width, 390);
        assert_eq!(parse_spec("mobile-large", None).unwrap().width, 430);
    }

    // -----------------------------------------------------------------
    // Drift-guard tests — keep the CLI and MCP socket payloads in lock-
    // step. Both surfaces MUST build their action via `socket_action`;
    // if a future PR bypasses this helper on one side, the tests below
    // will catch the divergence before the build hits a release.
    // -----------------------------------------------------------------

    #[test]
    fn socket_action_emits_canonical_shape() {
        let spec = ViewportSpec::new(390, 844, 3.0);
        let action = socket_action(spec);
        assert_eq!(action["kind"], "viewport");
        assert_eq!(action["width"], 390);
        assert_eq!(action["height"], 844);
        assert_eq!(action["scale"], 3.0);
        let obj = action.as_object().expect("socket_action must return a JSON object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, vec!["height", "kind", "scale", "width"]);
    }

    #[test]
    fn socket_action_round_trips_every_preset() {
        for preset in PRESETS {
            let action = socket_action(preset.spec);
            assert_eq!(action["kind"], "viewport", "kind for {}", preset.name);
            assert_eq!(action["width"].as_u64(), Some(preset.spec.width as u64),
                "width for {}", preset.name);
            assert_eq!(action["height"].as_u64(), Some(preset.spec.height as u64),
                "height for {}", preset.name);
            assert_eq!(action["scale"].as_f64(), Some(preset.spec.dpr),
                "scale for {}", preset.name);
        }
    }

    #[test]
    fn cli_and_mcp_both_delegate_to_socket_action() {
        let manifest_dir = env!("CARGO_MANIFEST_DIR");
        let cli_src = std::fs::read_to_string(
            std::path::Path::new(manifest_dir).join("src/cli.rs"),
        )
        .expect("cli.rs should be readable for drift check");
        let mcp_src = std::fs::read_to_string(
            std::path::Path::new(manifest_dir).join("src/mcp_server.rs"),
        )
        .expect("mcp_server.rs should be readable for drift check");

        assert!(
            cli_src.contains("browser_viewport::socket_action"),
            "cli.rs must delegate viewport payload construction to \
             browser_viewport::socket_action — otherwise the CLI surface \
             can drift from MCP. Found neither call site."
        );
        assert!(
            mcp_src.contains("browser_viewport::socket_action"),
            "mcp_server.rs must delegate viewport payload construction \
             to browser_viewport::socket_action — otherwise MCP can \
             drift from the CLI. Found neither call site."
        );
    }

    #[test]
    fn socket_action_is_what_cli_and_mcp_must_emit() {
        let spec = parse_spec("mobile", None).unwrap();
        let action = socket_action(spec);
        let expected = serde_json::json!({
            "kind": "viewport",
            "width": 390,
            "height": 844,
            "scale": 3.0,
        });
        assert_eq!(action, expected);
    }
}
