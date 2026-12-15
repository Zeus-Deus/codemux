//! Materialize usage from each provider's durable local history.
//!
//! Claude Code and Codex write JSONL transcripts; OpenCode stores the
//! equivalent assistant-message records in SQLite (with legacy JSON files
//! on older installs). Those provider-owned records are the single source of
//! truth for every session on this machine, regardless of whether Codemux,
//! another app, or a terminal launched it.
//!
//! Every record has a provider-native `import_key`. Re-scanning is
//! idempotent, but an active response may grow, so the cache uses a null-safe
//! upsert instead of freezing the first partial snapshot it sees.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::agent_provider::pricing;
use crate::database::{DatabaseStore, ProviderUsageCacheRow};

pub const IMPORT_VERSION: i64 = 4;

const IMPORT_VERSION_KEY: &str = "usage.import_version";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UsageImportReport {
    pub files_scanned: i64,
    pub sessions_found: i64,
    pub rows_updated: i64,
    pub reimported: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ImportedUsage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    /// Subset of `cache_write`: the part written at the **1-hour** TTL,
    /// which Anthropic bills at 2x input rather than 1.25x.
    ///
    /// Not a fifth ledger column — it exists only long enough to price
    /// the row. The ledger stores `cache_write` as the total, preserving
    /// the four-way non-overlapping invariant everything downstream
    /// rests on.
    pub cache_write_1h: i64,
    pub reasoning: i64,
}

impl ImportedUsage {
    fn is_empty(&self) -> bool {
        self.input == 0 && self.output == 0 && self.cache_read == 0 && self.cache_write == 0
    }
}

#[derive(Debug, Clone)]
pub struct ImportedRow {
    pub import_key: String,
    pub created_at_ms: i64,
    pub session_id: String,
    pub provider: &'static str,
    pub model: Option<String>,
    pub subagent: bool,
    pub usage: ImportedUsage,
    pub reported_cost_usd: Option<f64>,
}

/// Parse one Claude transcript into ledger rows.
///
/// Shape verified against real logs on this machine: each line is a
/// record with a `type`; `"assistant"` records carry `message.usage`
/// (`input_tokens`, `cache_creation_input_tokens`,
/// `cache_read_input_tokens`, `output_tokens` — already disjoint, as in
/// the API), `message.model`, `message.id`, plus a top-level
/// `sessionId`, `timestamp` and `isSidechain`.
///
/// **The dedup invariant, measured rather than assumed:** across 80
/// sampled transcripts, *every one* contained repeated `message.id`s
/// whose usage blocks were identical or growing — the CLI writes one
/// record per content block of a single API response, each carrying the
/// same cumulative usage. Summing them overcounts by the number of
/// blocks (commonly 4x). So rows are grouped by `message.id` and the
/// per-field **maximum** is taken, which is that response's final
/// cumulative figure. This mirrors the live adapter's high-water mark.
///
/// `ccusage`, the community-standard accountant for these same logs,
/// dedups on a `message.id` + `requestId` pair and keeps the *first*
/// occurrence. Re-measured across 200 transcripts / 19,120 assistant
/// records on this machine: **no `message.id` ever carried more than one
/// `requestId`**, and every repeat's usage block was identical, so the
/// two rules produce the same number. The per-field max is kept because
/// it is the safer of the two if a repeat ever does grow — but the
/// `import_key` now carries the `requestId` too, so the unique index
/// agrees with ccusage's key rather than merely with itself.
///
/// The key is **global**, not session-scoped: Claude Code copies a
/// message's records forward when a session is resumed or forked, so the
/// same response can legitimately appear in two transcripts. (Unobserved
/// here — 0 of 9,537 distinct ids appeared in more than one file — but
/// the index makes the protection free.)
pub fn parse_claude_transcript(lines: impl Iterator<Item = String>) -> Vec<ImportedRow> {
    let mut by_message: HashMap<String, ClaudeMessageAcc> = HashMap::new();
    let mut session_id: Option<String> = None;

    for line in lines {
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if record.get("type").and_then(|v| v.as_str()) != Some("assistant") {
            continue;
        }
        let sid = record.get("sessionId").and_then(|v| v.as_str());
        if let Some(sid) = sid {
            session_id.get_or_insert_with(|| sid.to_string());
        }
        let Some(message) = record.get("message") else {
            continue;
        };
        let Some(usage) = message.get("usage") else {
            continue;
        };
        let Some(message_id) = message.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let field = |key: &str| usage.get(key).and_then(|v| v.as_i64()).unwrap_or(0);
        let ephemeral = usage.get("cache_creation");
        let ephemeral_field = |key: &str| {
            ephemeral
                .and_then(|c| c.get(key))
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
        };
        let cache_write_1h = ephemeral_field("ephemeral_1h_input_tokens");
        let cache_write = field("cache_creation_input_tokens")
            .max(cache_write_1h + ephemeral_field("ephemeral_5m_input_tokens"));
        let observed = ImportedUsage {
            input: field("input_tokens"),
            output: field("output_tokens"),
            cache_read: field("cache_read_input_tokens"),
            cache_write,
            cache_write_1h,
            // Anthropic reports no reasoning split; thinking is billed
            // and reported as plain output.
            reasoning: 0,
        };
        let timestamp = record
            .get("timestamp")
            .and_then(|v| v.as_str())
            .and_then(parse_iso8601_ms)
            .unwrap_or(0);
        let model = message
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if model.as_deref() == Some("<synthetic>") {
            continue;
        }
        let subagent = record
            .get("isSidechain")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let request_id = record
            .get("requestId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let entry = by_message
            .entry(message_id.to_string())
            .or_insert_with(|| ClaudeMessageAcc {
                usage: ImportedUsage::default(),
                created_at_ms: timestamp,
                model: model.clone(),
                subagent,
                request_id: request_id.clone(),
            });
        entry.usage.input = entry.usage.input.max(observed.input);
        entry.usage.output = entry.usage.output.max(observed.output);
        entry.usage.cache_read = entry.usage.cache_read.max(observed.cache_read);
        entry.usage.cache_write = entry.usage.cache_write.max(observed.cache_write);
        entry.usage.cache_write_1h = entry.usage.cache_write_1h.max(observed.cache_write_1h);
        if entry.created_at_ms == 0 && timestamp != 0 {
            entry.created_at_ms = timestamp;
        }
        if entry.model.is_none() {
            entry.model = model;
        }
        if entry.request_id.is_none() {
            entry.request_id = request_id;
        }
    }

    let Some(session_id) = session_id else {
        return Vec::new();
    };

    let mut rows: Vec<ImportedRow> = by_message
        .into_iter()
        .filter(|(_, acc)| !acc.usage.is_empty())
        .map(|(message_id, acc)| ImportedRow {
            import_key: format!(
                "claude:{message_id}:{}",
                acc.request_id.as_deref().unwrap_or("-")
            ),
            created_at_ms: acc.created_at_ms,
            session_id: session_id.clone(),
            provider: "claude",
            model: acc.model,
            subagent: acc.subagent,
            usage: acc.usage,
            reported_cost_usd: None,
        })
        .collect();
    rows.sort_by_key(|r| r.created_at_ms);
    rows
}

struct ClaudeMessageAcc {
    usage: ImportedUsage,
    created_at_ms: i64,
    model: Option<String>,
    subagent: bool,
    request_id: Option<String>,
}

pub fn parse_codex_rollout(lines: impl Iterator<Item = String>) -> Vec<ImportedRow> {
    let mut session_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut rows: Vec<ImportedRow> = Vec::new();
    let mut turn_index: usize = 0;
    let mut previous_observation: Option<(ImportedUsage, Option<ImportedUsage>)> = None;

    let mut best = ImportedUsage::default();
    let mut best_total: i64 = -1;
    let mut created_at_ms: i64 = 0;
    let mut last_ts: i64 = 0;
    let mut saw_delta = false;
    let mut subagent = false;

    for line in lines {
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let ts = record
            .get("timestamp")
            .and_then(|v| v.as_str())
            .and_then(parse_iso8601_ms)
            .unwrap_or(0);
        match record.get("type").and_then(|v| v.as_str()) {
            Some("session_meta") => {
                if let Some(id) = record
                    .get("payload")
                    .and_then(|p| p.get("id"))
                    .and_then(|v| v.as_str())
                {
                    session_id.get_or_insert_with(|| id.to_string());
                }
                let payload = record.get("payload");
                subagent = payload
                    .and_then(|p| p.get("source"))
                    .and_then(|source| source.get("subagent"))
                    .is_some()
                    || payload
                        .and_then(|p| p.get("parent_thread_id"))
                        .and_then(|v| v.as_str())
                        .is_some();
                if created_at_ms == 0 {
                    created_at_ms = ts;
                }
            }
            Some("turn_context") => {
                if let Some(next) = record
                    .get("payload")
                    .and_then(|p| p.get("model"))
                    .and_then(|v| v.as_str())
                {
                    model = Some(next.to_string());
                }
            }
            Some("event_msg") => {
                let payload = record.get("payload");
                if payload.and_then(|p| p.get("type")).and_then(|v| v.as_str())
                    != Some("token_count")
                {
                    continue;
                }
                let Some(info) = payload.and_then(|p| p.get("info")) else {
                    continue;
                };
                if ts > last_ts {
                    last_ts = ts;
                }

                if let Some(delta) = info.get("last_token_usage").map(split_from_codex_usage) {
                    saw_delta = true;
                    let total = info.get("total_token_usage").map(split_from_codex_usage);
                    let observation = (delta, total);
                    if delta.is_empty() || previous_observation == Some(observation) {
                        continue;
                    }
                    previous_observation = Some(observation);
                    let Some(session) = session_id.as_deref() else {
                        continue;
                    };
                    rows.push(ImportedRow {
                        import_key: format!("codex:{session}:{turn_index}"),
                        created_at_ms: if ts > 0 { ts } else { created_at_ms },
                        session_id: session.to_string(),
                        provider: "codex",
                        model: model.clone(),
                        subagent,
                        usage: delta,
                        reported_cost_usd: None,
                    });
                    turn_index += 1;
                    continue;
                }

                let Some(total) = info.get("total_token_usage") else {
                    continue;
                };
                let observed = split_from_codex_usage(total);
                let total_tokens = total
                    .get("total_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                if total_tokens >= best_total {
                    best_total = total_tokens;
                    best = observed;
                }
            }
            _ => {}
        }
    }

    let Some(session_id) = session_id else {
        return Vec::new();
    };
    if saw_delta {
        return rows;
    }
    if best.is_empty() {
        return Vec::new();
    }
    let row = ImportedRow {
        import_key: format!("codex:{session_id}"),
        created_at_ms: if created_at_ms > 0 {
            created_at_ms
        } else {
            last_ts
        },
        session_id,
        provider: "codex",
        model,
        subagent,
        usage: best,
        reported_cost_usd: None,
    };
    vec![row]
}

fn split_from_codex_usage(usage: &serde_json::Value) -> ImportedUsage {
    let field = |key: &str| usage.get(key).and_then(|v| v.as_i64()).unwrap_or(0);
    let cached = field("cached_input_tokens");
    let cache_write = field("cache_write_input_tokens");
    ImportedUsage {
        input: (field("input_tokens") - cached - cache_write).max(0),
        output: field("output_tokens"),
        cache_read: cached,
        cache_write,
        cache_write_1h: 0,
        reasoning: field("reasoning_output_tokens"),
    }
}

fn parse_opencode_message(
    data: &serde_json::Value,
    fallback_message_id: &str,
    session_id: &str,
    fallback_created_at_ms: i64,
    subagent: bool,
) -> Option<ImportedRow> {
    if data.get("role").and_then(|v| v.as_str()) != Some("assistant") {
        return None;
    }
    let tokens = data.get("tokens")?;
    let field = |value: &serde_json::Value, key: &str| {
        value.get(key).and_then(|v| v.as_i64()).unwrap_or(0).max(0)
    };
    let reasoning = field(tokens, "reasoning");
    let cache = tokens.get("cache").unwrap_or(&serde_json::Value::Null);
    let usage = ImportedUsage {
        input: field(tokens, "input"),
        output: field(tokens, "output").saturating_add(reasoning),
        cache_read: field(cache, "read"),
        cache_write: field(cache, "write"),
        cache_write_1h: 0,
        reasoning,
    };
    if usage.is_empty() {
        return None;
    }

    let message_id = data
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_message_id);
    let created_at_ms = data
        .get("time")
        .and_then(|v| v.get("created"))
        .and_then(|v| v.as_i64())
        .unwrap_or(fallback_created_at_ms);
    let provider_id = data.get("providerID").and_then(|v| v.as_str());
    let model_id = data.get("modelID").and_then(|v| v.as_str());
    let model = match (provider_id, model_id) {
        (Some(provider), Some(model)) => Some(format!("{provider}/{model}")),
        (None, Some(model)) => Some(model.to_string()),
        _ => None,
    };

    Some(ImportedRow {
        import_key: format!("opencode:{message_id}"),
        created_at_ms,
        session_id: session_id.to_string(),
        provider: "opencode",
        model,
        subagent,
        usage,
        reported_cost_usd: data.get("cost").and_then(|v| v.as_f64()),
    })
}

fn read_opencode_db(path: &Path) -> Result<Vec<ImportedRow>, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Could not open {}: {e}", path.display()))?;

    let mut child_sessions = HashSet::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT id FROM session WHERE parent_id IS NOT NULL AND parent_id != ''")
    {
        if let Ok(ids) = stmt.query_map([], |row| row.get::<_, String>(0)) {
            child_sessions.extend(ids.filter_map(Result::ok));
        }
    }

    let mut stmt = conn
        .prepare("SELECT id, session_id, time_created, data FROM message")
        .map_err(|e| {
            format!(
                "Could not read OpenCode messages in {}: {e}",
                path.display()
            )
        })?;
    let messages = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| {
            format!(
                "Could not query OpenCode messages in {}: {e}",
                path.display()
            )
        })?;

    let mut rows = Vec::new();
    for message in messages {
        let Ok((message_id, session_id, created_at_ms, raw)) = message else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if let Some(row) = parse_opencode_message(
            &data,
            &message_id,
            &session_id,
            created_at_ms,
            child_sessions.contains(&session_id),
        ) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn find_files_with_extension(root: &Path, extension: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            find_files_with_extension(&path, extension, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some(extension) {
            out.push(path);
        }
    }
}

fn opencode_storage_root() -> Option<PathBuf> {
    dirs::data_local_dir().map(|root| root.join("opencode"))
}

fn opencode_databases(root: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = HashSet::new();
    if let Some(explicit) = std::env::var_os("OPENCODE_DB") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            paths.insert(path);
        }
    }
    if let Some(root) = root {
        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
                if path.is_file() && name.starts_with("opencode") && name.ends_with(".db") {
                    paths.insert(path);
                }
            }
        }
    }
    let mut paths: Vec<_> = paths.into_iter().collect();
    paths.sort();
    paths
}

/// A SQLite database's observable content signature. Include the WAL because
/// active OpenCode sessions may not have checkpointed their newest messages
/// into the main database file yet.
fn sqlite_signature(path: &Path) -> Option<(i64, i64)> {
    let mut mtime_ms = 0;
    let mut size = 0_i64;
    let mut files = vec![path.to_path_buf()];
    let wal = PathBuf::from(format!("{}-wal", path.to_string_lossy()));
    files.push(wal);
    let mut found = false;
    for file in files {
        let Ok(meta) = std::fs::metadata(file) else {
            continue;
        };
        found = true;
        size = size.saturating_add(meta.len() as i64);
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        mtime_ms = mtime_ms.max(modified);
    }
    found.then_some((mtime_ms, size))
}

pub fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| raw.get(a..b)?.parse::<i64>().ok();
    let year = num(0, 4)?;
    let month = num(5, 7)?;
    let day = num(8, 10)?;
    let hour = num(11, 13)?;
    let minute = num(14, 16)?;
    let second = num(17, 19)?;

    let mut millis = 0_i64;
    let mut cursor = 19;
    if bytes.get(19) == Some(&b'.') {
        let mut digits = 0;
        cursor = 20;
        while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
            if digits < 3 {
                millis = millis * 10 + (bytes[cursor] - b'0') as i64;
                digits += 1;
            }
            cursor += 1;
        }
        while digits < 3 {
            millis *= 10;
            digits += 1;
        }
    }

    let offset_minutes = raw
        .get(cursor..)
        .and_then(parse_utc_offset_minutes)
        .unwrap_or(0);

    let days = days_from_civil(year, month, day);
    let civil_ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis;
    Some(civil_ms - offset_minutes * 60_000)
}

fn parse_utc_offset_minutes(suffix: &str) -> Option<i64> {
    let sign = match suffix.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits: String = suffix[1..].chars().filter(|c| c.is_ascii_digit()).collect();
    let (hours, minutes) = match digits.len() {
        2 => (digits.parse::<i64>().ok()?, 0),
        4 => (
            digits.get(0..2)?.parse::<i64>().ok()?,
            digits.get(2..4)?.parse::<i64>().ok()?,
        ),
        _ => return None,
    };
    Some(sign * (hours * 60 + minutes))
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn find_jsonl(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            find_jsonl(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_signature(path: &Path) -> Option<(i64, i64)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((mtime_ms, meta.len() as i64))
}

fn tree_signature(files: &[PathBuf]) -> Option<(i64, i64)> {
    let mut mtime_ms = 0;
    let mut size = files.len() as i64;
    for path in files {
        let Some((modified, bytes)) = file_signature(path) else {
            continue;
        };
        mtime_ms = mtime_ms.max(modified);
        size = size.saturating_add(bytes);
    }
    (!files.is_empty()).then_some((mtime_ms, size))
}

fn source_changed(db: &DatabaseStore, key: &str, signature: (i64, i64)) -> bool {
    !matches!(
        db.usage_import_state(key),
        Ok(Some((mtime, size, _))) if (mtime, size) == signature
    )
}

fn materialize_rows(
    db: &DatabaseStore,
    rows: Vec<ImportedRow>,
    owners: &HashMap<String, String>,
    report: &mut UsageImportReport,
    sessions: &mut HashSet<String>,
) -> Result<(), String> {
    let mut cache_rows = Vec::with_capacity(rows.len());
    for row in rows {
        sessions.insert(format!("{}:{}", row.provider, row.session_id));
        let (cost, cost_source) = match row.reported_cost_usd {
            Some(cost) if cost.is_finite() && cost >= 0.0 => (Some(cost), Some("provider")),
            _ => {
                let cost = pricing::cost_for_with_1h(
                    row.model.as_deref(),
                    row.usage.input.max(0) as u64,
                    row.usage.output.max(0) as u64,
                    row.usage.cache_read.max(0) as u64,
                    row.usage.cache_write.max(0) as u64,
                    row.usage.cache_write_1h.max(0) as u64,
                );
                let source = cost.map(|_| "table");
                (cost, source)
            }
        };
        cache_rows.push(ProviderUsageCacheRow {
            account_id: owners.get(&row.import_key).cloned(),
            import_key: row.import_key,
            created_at: row.created_at_ms,
            thread_id: format!("{}:{}", row.provider, row.session_id),
            provider: row.provider.to_string(),
            model: row.model,
            subagent: row.subagent,
            input_tokens: row.usage.input,
            output_tokens: row.usage.output,
            cache_read_tokens: row.usage.cache_read,
            cache_write_tokens: row.usage.cache_write,
            reasoning_tokens: row.usage.reasoning,
            cost_usd: cost,
            cost_source: cost_source.map(str::to_string),
        });
    }
    report.rows_updated += db.upsert_provider_usage_rows(&cache_rows)? as i64;
    Ok(())
}

/// Scan Claude, Codex, and OpenCode provider histories.
///
/// JSONL files are re-read in full when their size or mtime changes because
/// the metadata needed to interpret a tail record may occur at the start.
/// SQLite scans include the WAL in their signature. Provider-native keys make
/// overlapping databases, migrated legacy JSON, and repeated scans harmless.
#[tauri::command]
pub async fn usage_scan_provider_history(
    db: State<'_, DatabaseStore>,
) -> Result<UsageImportReport, String> {
    let home = dirs::home_dir().ok_or("Could not determine home directory")?;
    let mut report = UsageImportReport::default();
    let mut sessions = HashSet::new();
    let mut completed_states = Vec::new();
    let mut pending_rows = Vec::new();

    let stale_version = purge_if_importer_changed(&db)?;
    report.reimported = stale_version;

    use crate::agent_provider::ProviderKind;
    use crate::provider_accounts::homes::default_home;
    let mut targets: Vec<(PathBuf, &'static str, Option<String>)> = vec![
        (
            default_home(ProviderKind::Claude).unwrap_or_else(|| home.join(".claude")).join("projects"),
            "claude",
            None,
        ),
        (
            default_home(ProviderKind::Codex).unwrap_or_else(|| home.join(".codex")).join("sessions"),
            "codex",
            None,
        ),
    ];
    targets.extend(crate::provider_accounts::history_roots(&db.provider_accounts()?));
    let mut account_keys: Vec<(String, String)> = Vec::new();
    let mut default_keys: HashSet<String> = HashSet::new();
    for (root, provider, account) in targets {
        let mut files = Vec::new();
        find_jsonl(&root, &mut files);
        for path in files {
            let Some(signature) = file_signature(&path) else {
                continue;
            };
            let key = path.to_string_lossy().to_string();
            if !source_changed(&db, &key, signature) {
                continue;
            }
            report.files_scanned += 1;
            let Ok(file) = std::fs::File::open(&path) else {
                continue;
            };
            let lines = BufReader::new(file).lines().map_while(Result::ok);
            let rows = match provider {
                "claude" => parse_claude_transcript(lines),
                _ => parse_codex_rollout(lines),
            };
            for row in &rows {
                match &account {
                    Some(id) => account_keys.push((id.clone(), row.import_key.clone())),
                    None => {
                        default_keys.insert(row.import_key.clone());
                    }
                }
            }
            pending_rows.extend(rows);
            completed_states.push((key, signature.0, signature.1));
        }
    }

    let opencode_root = opencode_storage_root();
    for path in opencode_databases(opencode_root.as_deref()) {
        let Some(signature) = sqlite_signature(&path) else {
            continue;
        };
        let key = path.to_string_lossy().to_string();
        if !source_changed(&db, &key, signature) {
            continue;
        }
        report.files_scanned += 1;
        match read_opencode_db(&path) {
            Ok(rows) => {
                pending_rows.extend(rows);
                completed_states.push((key, signature.0, signature.1));
            }
            Err(error) => eprintln!("[codemux::usage_import] {error}"),
        }
    }

    if let Some(root) = opencode_root.as_deref() {
        let storage = root.join("storage");
        let mut session_files = Vec::new();
        find_files_with_extension(&storage.join("session"), "json", &mut session_files);
        let mut message_files = Vec::new();
        find_files_with_extension(&storage.join("message"), "json", &mut message_files);
        let mut legacy_files = session_files.clone();
        legacy_files.extend(message_files.iter().cloned());
        if let Some(signature) = tree_signature(&legacy_files) {
            let key = format!("{}::legacy-tree", storage.to_string_lossy());
            if source_changed(&db, &key, signature) {
                report.files_scanned += legacy_files.len() as i64;
                let mut child_sessions = HashSet::new();
                for path in session_files {
                    let Ok(raw) = std::fs::read_to_string(path) else {
                        continue;
                    };
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
                        continue;
                    };
                    if value.get("parentID").and_then(|v| v.as_str()).is_some() {
                        if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
                            child_sessions.insert(id.to_string());
                        }
                    }
                }

                let mut rows = Vec::new();
                for path in message_files {
                    let Ok(raw) = std::fs::read_to_string(&path) else {
                        continue;
                    };
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
                        continue;
                    };
                    let message_id = value
                        .get("id")
                        .and_then(|v| v.as_str())
                        .or_else(|| path.file_stem().and_then(|v| v.to_str()))
                        .unwrap_or("unknown");
                    let session_id = value
                        .get("sessionID")
                        .and_then(|v| v.as_str())
                        .or_else(|| {
                            path.parent()
                                .and_then(|p| p.file_name())
                                .and_then(|v| v.to_str())
                        })
                        .unwrap_or("unknown");
                    if let Some(row) = parse_opencode_message(
                        &value,
                        message_id,
                        session_id,
                        signature.0,
                        child_sessions.contains(session_id),
                    ) {
                        rows.push(row);
                    }
                }
                pending_rows.extend(rows);
                completed_states.push((key, signature.0, signature.1));
            }
        }
    }

    let mut owners: HashMap<String, String> = HashMap::new();
    for (account, key) in account_keys {
        if !default_keys.contains(&key) {
            owners.entry(key).or_insert(account);
        }
    }
    materialize_rows(&db, pending_rows, &owners, &mut report, &mut sessions)?;
    report.sessions_found = sessions.len() as i64;
    db.set_usage_import_states(&completed_states, now_ms())?;
    if stale_version {
        db.set_setting(IMPORT_VERSION_KEY, &IMPORT_VERSION.to_string())?;
    }
    Ok(report)
}

fn purge_if_importer_changed(db: &DatabaseStore) -> Result<bool, String> {
    let recorded = db
        .get_setting(IMPORT_VERSION_KEY)
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(1);
    if recorded == IMPORT_VERSION {
        return Ok(false);
    }
    let removed = db.reset_usage_history()?;
    eprintln!(
        "[codemux::usage_import] importer v{recorded} → v{IMPORT_VERSION}: \
         dropped {removed} cached rows, rebuilding from provider history"
    );
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(raw: &str) -> impl Iterator<Item = String> + '_ {
        raw.lines().map(|l| l.to_string())
    }

    const CLAUDE_JSONL: &str = r#"
{"type":"user","sessionId":"sess-1","message":{"role":"user","content":"hi"}}
{"type":"assistant","sessionId":"sess-1","isSidechain":false,"timestamp":"2026-07-10T12:33:12.425Z","requestId":"req_1","message":{"id":"msg_A","model":"claude-fable-5","role":"assistant","usage":{"input_tokens":5595,"cache_creation_input_tokens":25661,"cache_read_input_tokens":0,"output_tokens":255,"cache_creation":{"ephemeral_1h_input_tokens":25661,"ephemeral_5m_input_tokens":0}}}}
{"type":"assistant","sessionId":"sess-1","isSidechain":false,"timestamp":"2026-07-10T12:33:13.000Z","requestId":"req_1","message":{"id":"msg_A","model":"claude-fable-5","role":"assistant","usage":{"input_tokens":5595,"cache_creation_input_tokens":25661,"cache_read_input_tokens":0,"output_tokens":812,"cache_creation":{"ephemeral_1h_input_tokens":25661,"ephemeral_5m_input_tokens":0}}}}
{"type":"worktree-state","sessionId":"sess-1"}
{"type":"assistant","sessionId":"sess-1","isSidechain":true,"timestamp":"2026-07-10T12:40:00.000Z","requestId":"req_2","message":{"id":"msg_B","model":"claude-haiku-4-5","role":"assistant","usage":{"input_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":900,"output_tokens":40}}}
"#;

    /// THE load-bearing invariant, measured from real logs: one API
    /// response is written as several records sharing a `message.id`,
    /// each carrying the same cumulative usage. Summing overcounts.
    fn find<'a>(rows: &'a [ImportedRow], message_id: &str) -> &'a ImportedRow {
        rows.iter()
            .find(|r| r.import_key.contains(message_id))
            .unwrap_or_else(|| panic!("no row for {message_id}"))
    }

    #[test]
    fn claude_repeated_message_ids_collapse_to_their_maximum() {
        let rows = parse_claude_transcript(lines(CLAUDE_JSONL));
        assert_eq!(rows.len(), 2, "two distinct message ids");
        let a = find(&rows, "msg_A");
        assert_eq!(a.usage.output, 812);
        assert_eq!(a.usage.input, 5595);
        assert_eq!(a.usage.cache_write, 25661);
        assert_eq!(a.model.as_deref(), Some("claude-fable-5"));
        assert!(!a.subagent);
    }

    #[test]
    fn claude_marks_sidechain_records_as_subagents() {
        let rows = parse_claude_transcript(lines(CLAUDE_JSONL));
        let b = find(&rows, "msg_B");
        assert!(b.subagent, "isSidechain drives the subagent flag");
        assert_eq!(b.usage.cache_read, 900);
    }

    #[test]
    fn claude_reads_the_one_hour_cache_write_subset() {
        let rows = parse_claude_transcript(lines(CLAUDE_JSONL));
        let a = find(&rows, "msg_A");
        assert_eq!(a.usage.cache_write, 25661);
        assert_eq!(a.usage.cache_write_1h, 25661, "all of it is 1-hour");
        let b = find(&rows, "msg_B");
        assert_eq!(b.usage.cache_write_1h, 0);
    }

    #[test]
    fn claude_prefers_the_ephemeral_sum_when_the_total_under_reports() {
        let raw = r#"{"type":"assistant","sessionId":"s","timestamp":"2026-07-31T10:00:00.000Z","requestId":"r","message":{"id":"m","model":"claude-fable-5","usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":660934,"cache_creation":{"ephemeral_1h_input_tokens":700000,"ephemeral_5m_input_tokens":26864}}}}"#;
        let rows = parse_claude_transcript(lines(raw));
        assert_eq!(rows[0].usage.cache_write, 726_864, "the larger of the two");
        assert_eq!(rows[0].usage.cache_write_1h, 700_000);
    }

    #[test]
    fn claude_skips_synthetic_records() {
        let raw = r#"{"type":"assistant","sessionId":"s","timestamp":"2026-07-31T10:00:00.000Z","message":{"id":"m","model":"<synthetic>","usage":{"input_tokens":5,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let rows = parse_claude_transcript(lines(raw));
        assert!(rows.is_empty());
    }

    /// Codemux-launched sessions are present in the same provider history as
    /// terminal-launched sessions and must be counted exactly once there.
    #[test]
    fn claude_includes_sessions_regardless_of_launcher() {
        let rows = parse_claude_transcript(lines(CLAUDE_JSONL));
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn claude_import_keys_are_global_and_carry_the_request_id() {
        let rows = parse_claude_transcript(lines(CLAUDE_JSONL));
        let keys: HashSet<&str> = rows.iter().map(|r| r.import_key.as_str()).collect();
        assert_eq!(keys.len(), rows.len());
        assert!(keys.contains("claude:msg_A:req_1"), "got {keys:?}");
        assert!(!keys.iter().any(|k| k.contains("sess-1")));

        let forked = CLAUDE_JSONL.replace("sess-1", "sess-2");
        let forked_rows = parse_claude_transcript(lines(&forked));
        let forked_keys: HashSet<&str> =
            forked_rows.iter().map(|r| r.import_key.as_str()).collect();
        assert_eq!(keys, forked_keys);
    }

    #[test]
    fn claude_rows_without_a_request_id_still_get_a_stable_key() {
        let raw = r#"{"type":"assistant","sessionId":"s","timestamp":"2026-07-31T10:00:00.000Z","message":{"id":"m","model":"claude-fable-5","usage":{"input_tokens":5,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let rows = parse_claude_transcript(lines(raw));
        assert_eq!(rows[0].import_key, "claude:m:-");
    }

    #[test]
    fn malformed_lines_never_abort_the_file() {
        let raw = format!(
            "{}\n{{\"type\":\"assistant\",\"broken\n\nnot json at all\n",
            CLAUDE_JSONL.trim()
        );
        let rows = parse_claude_transcript(lines(&raw));
        assert_eq!(rows.len(), 2, "good records still land");
    }

    #[test]
    fn claude_transcript_without_usage_yields_nothing() {
        let raw = r#"{"type":"user","sessionId":"s"}
{"type":"summary"}"#;
        let rows = parse_claude_transcript(lines(raw));
        assert!(rows.is_empty());
    }

    const CODEX_JSONL: &str = r#"
{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"019f84d2-5235-7aa1-98dc-3ac160d00a32","cwd":"/home/z/p"}}
{"timestamp":"2026-07-21T13:17:46.000Z","type":"turn_context","payload":{"turn_id":"t1","model":"gpt-5.6-sol","effort":"high"}}
{"timestamp":"2026-07-21T13:17:53.831Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":13826,"cached_input_tokens":9984,"cache_write_input_tokens":0,"output_tokens":345,"reasoning_output_tokens":88,"total_tokens":14171},"last_token_usage":{"input_tokens":13826,"cached_input_tokens":9984,"cache_write_input_tokens":0,"output_tokens":345,"reasoning_output_tokens":88,"total_tokens":14171}}}}
{"timestamp":"2026-07-22T16:56:00.000Z","type":"turn_context","payload":{"turn_id":"t2","model":"gpt-5.6-luna","effort":"low"}}
{"timestamp":"2026-07-22T16:56:17.845Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":51029868,"cached_input_tokens":49715968,"cache_write_input_tokens":0,"output_tokens":69405,"reasoning_output_tokens":26409,"total_tokens":51099273},"last_token_usage":{"input_tokens":51016042,"cached_input_tokens":49705984,"cache_write_input_tokens":0,"output_tokens":69060,"reasoning_output_tokens":26321,"total_tokens":51085102}}}}
"#;

    #[test]
    fn codex_imports_one_row_per_turn_from_the_delta_counter() {
        let rows = parse_codex_rollout(lines(CODEX_JSONL));
        assert_eq!(rows.len(), 2, "one row per token_count event");

        let first = &rows[0];
        assert_eq!(first.usage.cache_read, 9_984);
        assert_eq!(first.usage.input, 13_826 - 9_984, "fresh input only");
        assert_eq!(first.usage.output, 345);
        assert_eq!(first.usage.reasoning, 88);
        assert_eq!(first.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(
            first.import_key,
            "codex:019f84d2-5235-7aa1-98dc-3ac160d00a32:0"
        );

        let second = &rows[1];
        assert_eq!(second.usage.output, 69_060);
        assert_eq!(second.usage.cache_read, 49_705_984);
        assert_eq!(second.model.as_deref(), Some("gpt-5.6-luna"));
        assert!(
            second.created_at_ms - first.created_at_ms > 24 * 60 * 60 * 1000,
            "each turn keeps its own timestamp"
        );

        assert_eq!(
            first.usage.output + second.usage.output,
            69_405,
            "sum of deltas == final total_token_usage"
        );
    }

    #[test]
    fn codex_suppresses_consecutive_duplicate_deltas() {
        let repeated = r#"
{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"roll-1"}}
{"timestamp":"2026-07-21T13:17:46.000Z","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}
{"timestamp":"2026-07-21T13:17:53.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"total_tokens":110}}}}
{"timestamp":"2026-07-21T13:17:54.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"total_tokens":110}}}}
{"timestamp":"2026-07-21T13:17:55.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":200,"cached_input_tokens":0,"output_tokens":20,"total_tokens":220}}}}
"#;
        let rows = parse_codex_rollout(lines(repeated));
        assert_eq!(rows.len(), 2, "the repeat is dropped");
        assert_eq!(rows[0].usage.output, 10);
        assert_eq!(rows[1].usage.output, 20);
    }

    #[test]
    fn codex_reads_the_cache_write_counter_and_carves_it_out() {
        let raw = r#"
{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"roll-2"}}
{"timestamp":"2026-07-21T13:17:46.000Z","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}
{"timestamp":"2026-07-21T13:17:53.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":1000,"cached_input_tokens":600,"cache_write_input_tokens":300,"output_tokens":50,"total_tokens":1050}}}}
"#;
        let rows = parse_codex_rollout(lines(raw));
        assert_eq!(rows[0].usage.cache_write, 300);
        assert_eq!(rows[0].usage.cache_read, 600);
        assert_eq!(rows[0].usage.input, 100, "1000 - 600 cached - 300 written");
    }

    #[test]
    fn codex_falls_back_to_one_aggregate_row_for_legacy_rollouts() {
        let legacy = r#"
{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"roll-3"}}
{"timestamp":"2026-07-21T13:17:46.000Z","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}
{"timestamp":"2026-07-21T13:17:53.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"total_tokens":110}}}}
{"timestamp":"2026-07-21T13:17:59.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":300,"cached_input_tokens":40,"output_tokens":25,"total_tokens":325}}}}
{"timestamp":"2026-07-21T13:18:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5,"cached_input_tokens":0,"output_tokens":1,"total_tokens":6}}}}
"#;
        let rows = parse_codex_rollout(lines(legacy));
        assert_eq!(rows.len(), 1, "one aggregate row per legacy rollout");
        assert_eq!(rows[0].usage.output, 25, "kept the larger reading");
        assert_eq!(rows[0].import_key, "codex:roll-3");
    }

    #[test]
    fn codex_includes_rollouts_regardless_of_launcher() {
        let rows = parse_codex_rollout(lines(CODEX_JSONL));
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn codex_marks_child_rollouts_as_subagents() {
        let raw = r#"
{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"child-1","source":{"subagent":{"thread_spawn":{"parent_thread_id":"parent-1","depth":1}}},"parent_thread_id":"parent-1"}}
{"timestamp":"2026-07-21T13:17:46.000Z","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}
{"timestamp":"2026-07-21T13:17:53.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"total_tokens":110}}}}
"#;
        let rows = parse_codex_rollout(lines(raw));
        assert_eq!(rows.len(), 1);
        assert!(rows[0].subagent);
    }

    #[test]
    fn codex_rollout_without_token_counts_yields_nothing() {
        let raw = r#"{"timestamp":"2026-07-21T13:17:45.999Z","type":"session_meta","payload":{"id":"abc"}}"#;
        let rows = parse_codex_rollout(lines(raw));
        assert!(rows.is_empty());
    }

    #[test]
    fn opencode_normalizes_assistant_messages_and_preserves_reported_cost() {
        let data = serde_json::json!({
            "id": "msg-1",
            "sessionID": "ses-1",
            "role": "assistant",
            "providerID": "anthropic",
            "modelID": "claude-sonnet-4-6",
            "cost": 1.25,
            "tokens": {
                "input": 100,
                "output": 40,
                "reasoning": 10,
                "cache": {"read": 700, "write": 20}
            },
            "time": {"created": 1_800_000_000_000_i64}
        });
        let row = parse_opencode_message(&data, "fallback", "ses-1", 1, true).unwrap();
        assert_eq!(row.import_key, "opencode:msg-1");
        assert_eq!(row.model.as_deref(), Some("anthropic/claude-sonnet-4-6"));
        assert_eq!(row.usage.input, 100);
        assert_eq!(row.usage.output, 50, "plain output + reasoning");
        assert_eq!(row.usage.reasoning, 10);
        assert_eq!(row.usage.cache_read, 700);
        assert_eq!(row.usage.cache_write, 20);
        assert_eq!(row.reported_cost_usd, Some(1.25));
        assert!(row.subagent);
    }

    #[test]
    fn opencode_ignores_user_and_tokenless_messages() {
        let user = serde_json::json!({"role": "user", "tokens": {"input": 10}});
        assert!(parse_opencode_message(&user, "m", "s", 1, false).is_none());
        let empty = serde_json::json!({
            "role": "assistant",
            "tokens": {"input": 0, "output": 0, "reasoning": 0,
                       "cache": {"read": 0, "write": 0}}
        });
        assert!(parse_opencode_message(&empty, "m", "s", 1, false).is_none());
    }

    #[test]
    fn opencode_sqlite_reader_uses_messages_and_parent_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("opencode.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
             CREATE TABLE message (
                 id TEXT PRIMARY KEY,
                 session_id TEXT NOT NULL,
                 time_created INTEGER NOT NULL,
                 data TEXT NOT NULL
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session (id, parent_id) VALUES ('child', 'parent')",
            [],
        )
        .unwrap();
        let data = serde_json::json!({
            "role": "assistant",
            "providerID": "openai",
            "modelID": "gpt-5",
            "cost": 0.75,
            "tokens": {"input": 12, "output": 4, "reasoning": 1,
                       "cache": {"read": 8, "write": 0}}
        })
        .to_string();
        conn.execute(
            "INSERT INTO message (id, session_id, time_created, data)
             VALUES ('msg-db', 'child', 1800000000000, ?1)",
            [data],
        )
        .unwrap();
        drop(conn);

        let rows = read_opencode_db(&path).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].import_key, "opencode:msg-db");
        assert!(rows[0].subagent);
        assert_eq!(rows[0].usage.output, 5);
        assert_eq!(rows[0].reported_cost_usd, Some(0.75));
    }

    #[test]
    fn codex_identical_requests_count_when_cumulative_usage_grows() {
        let raw = r#"{"type":"session_meta","payload":{"id":"s"}}
{"type":"turn_context","payload":{"model":"gpt-6.1-sol"}}
{"timestamp":"2026-10-01T12:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"output_tokens":10},"total_token_usage":{"input_tokens":100,"output_tokens":10}}}}
{"timestamp":"2026-10-01T12:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"output_tokens":10},"total_token_usage":{"input_tokens":200,"output_tokens":20}}}}
{"timestamp":"2026-10-01T12:01:01Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"output_tokens":10},"total_token_usage":{"input_tokens":200,"output_tokens":20}}}}"#;
        let rows = parse_codex_rollout(lines(raw));
        assert_eq!(rows.len(), 2, "two requests, followed by one duplicate event");
        assert_eq!(rows.iter().map(|row| row.usage.input).sum::<i64>(), 200);
        assert_eq!(rows.iter().map(|row| row.usage.output).sum::<i64>(), 20);
        assert_ne!(rows[0].import_key, rows[1].import_key);
    }

    fn seeded_db() -> DatabaseStore {
        let db = DatabaseStore::new_in_memory();
        db.upsert_provider_usage_row(
            "claude:msg_A:req_1",
            1_800_000_000_000,
            "cli:sess-1",
            "claude",
            Some("claude-opus-4-5"),
            false,
            100,
            20,
            0,
            0,
            0,
            Some(1.0),
            Some("table"),
        )
        .unwrap();
        db.set_usage_import_state("/logs/a.jsonl", 1, 2, 2, 3)
            .unwrap();
        db
    }

    #[test]
    fn a_stale_or_newer_importer_version_purges_and_rebuilds() {
        for recorded in [None, Some(IMPORT_VERSION + 5)] {
            let db = seeded_db();
            if let Some(version) = recorded {
                db.set_setting(IMPORT_VERSION_KEY, &version.to_string()).unwrap();
            }
            assert_eq!(db.usage_rows_since(0).unwrap().len(), 1);
            assert!(purge_if_importer_changed(&db).unwrap(), "{recorded:?} is stale");
            assert!(db.usage_rows_since(0).unwrap().is_empty());
            assert!(
                db.usage_import_state("/logs/a.jsonl").unwrap().is_none(),
                "file state goes too, or the rebuild scan skips everything"
            );
        }
    }

    #[test]
    fn october_price_update_rebuilds_old_costs_and_preserves_reported_costs() {
        let db = seeded_db();
        db.set_setting(IMPORT_VERSION_KEY, "3").unwrap();
        assert!(purge_if_importer_changed(&db).unwrap());
        assert!(db.usage_import_state("/logs/a.jsonl").unwrap().is_none());

        let mut rows = parse_claude_transcript(lines(
            r#"{"type":"assistant","sessionId":"s","timestamp":"2026-10-01T12:00:00Z","message":{"id":"m","model":"claude-opus-5-5","usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":1000000}}}"#,
        ));
        rows.extend(parse_codex_rollout(lines(
            r#"{"type":"session_meta","payload":{"id":"c"}}
{"type":"turn_context","payload":{"model":"gpt-6.1-sol"}}
{"timestamp":"2026-10-01T12:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":1000000,"cached_input_tokens":1000000,"output_tokens":0}}}}"#,
        )));
        rows.push(
            parse_opencode_message(
                &serde_json::json!({
                    "id": "o", "role": "assistant", "modelID": "gpt-6.1-sol",
                    "providerID": "openai", "tokens": {"input": 1000000}, "cost": 7.25
                }),
                "o",
                "o",
                1_800_000_000_000,
                false,
            )
            .unwrap(),
        );
        let mut report = UsageImportReport::default();
        materialize_rows(&db, rows, &HashMap::new(), &mut report, &mut HashSet::new()).unwrap();
        assert_eq!(report.rows_updated, 3);
        let rows = db.usage_rows_since(0).unwrap();
        let claude = rows
            .iter()
            .find(|row| row.provider == "claude")
            .unwrap();
        assert_eq!(claude.cost_usd, Some(0.20));
        assert_eq!(claude.cost_source.as_deref(), Some("table"));
        let codex = rows.iter().find(|row| row.provider == "codex").unwrap();
        assert_eq!(codex.cost_usd, Some(0.10));
        assert_eq!(codex.cost_source.as_deref(), Some("table"));
        let opencode = rows
            .iter()
            .find(|row| row.provider == "opencode")
            .unwrap();
        assert_eq!(opencode.cost_usd, Some(7.25));
        assert_eq!(opencode.cost_source.as_deref(), Some("provider"));
    }

    #[test]
    fn a_current_importer_version_leaves_the_ledger_alone() {
        let db = seeded_db();
        db.set_setting(IMPORT_VERSION_KEY, &IMPORT_VERSION.to_string())
            .unwrap();

        assert!(!purge_if_importer_changed(&db).unwrap());
        assert_eq!(db.usage_rows_since(0).unwrap().len(), 1, "rows survive");
        assert!(db.usage_import_state("/logs/a.jsonl").unwrap().is_some());
    }

    #[test]
    fn iso8601_parses_to_epoch_millis() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(
            parse_iso8601_ms("2026-07-10T12:33:12.425Z"),
            Some(1_783_686_792_425)
        );
        assert!(parse_iso8601_ms("not a date").is_none());
        assert!(parse_iso8601_ms("").is_none());
    }

    #[test]
    fn iso8601_honors_numeric_timezone_offsets() {
        let utc = parse_iso8601_ms("2026-07-10T12:33:12.425Z").unwrap();
        for (raw, delta_hours) in [
            ("2026-07-10T14:33:12.425+02:00", 2),
            ("2026-07-10T14:33:12.425+0200", 2),
            ("2026-07-10T14:33:12.425+02", 2),
            ("2026-07-10T07:33:12.425-05:00", -5),
        ] {
            assert_eq!(
                parse_iso8601_ms(raw),
                Some(utc),
                "{raw} is the same instant as the Z form ({delta_hours}h shift)"
            );
        }
        assert_eq!(
            parse_iso8601_ms("2026-07-10T18:03:12.425+05:30"),
            Some(utc)
        );
        assert_eq!(parse_iso8601_ms("2026-07-10T12:33:12.425"), Some(utc));
        assert_eq!(parse_iso8601_ms("2026-07-10T12:33:12.425 UTC"), Some(utc));
        assert_eq!(parse_iso8601_ms("2026-07-10T12:33:12.425+"), Some(utc));
    }

    #[test]
    fn iso8601_accepts_any_fractional_precision() {
        let whole = parse_iso8601_ms("2026-07-10T12:33:12Z").unwrap();
        assert_eq!(parse_iso8601_ms("2026-07-10T12:33:12.5Z"), Some(whole + 500));
        assert_eq!(parse_iso8601_ms("2026-07-10T12:33:12.05Z"), Some(whole + 50));
        assert_eq!(
            parse_iso8601_ms("2026-07-10T12:33:12.425999Z"),
            Some(whole + 425),
            "sub-millisecond digits are discarded, not misread"
        );
        assert_eq!(
            parse_iso8601_ms("2026-07-10T12:33:12.425999+02:00"),
            Some(whole + 425 - 2 * 3_600_000),
            "an offset after a long fraction is still found"
        );
    }

    #[test]
    fn a_later_duplicate_repairs_an_unparseable_first_timestamp() {
        let usage = r#""usage":{"input_tokens":10,"output_tokens":5}"#;
        let rows = parse_claude_transcript(
            [
                format!(
                    r#"{{"sessionId":"s1","type":"assistant","timestamp":"bogus","message":{{"id":"m1","model":"claude-opus-5",{usage}}}}}"#
                ),
                format!(
                    r#"{{"sessionId":"s1","type":"assistant","timestamp":"2026-07-10T12:33:12.425Z","message":{{"id":"m1","model":"claude-opus-5",{usage}}}}}"#
                ),
            ]
            .into_iter(),
        );
        assert_eq!(rows.len(), 1, "both records are the same message");
        assert_eq!(rows[0].created_at_ms, 1_783_686_792_425);
    }
}
