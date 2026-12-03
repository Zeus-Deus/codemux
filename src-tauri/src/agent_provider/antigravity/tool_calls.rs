use std::collections::HashMap;

use serde_json::{json, Value};

const MAX_OUTPUT_BYTES: usize = 8_000;
const TRUNCATED_OUTPUT: &str = "[Earlier output truncated]\n\n";
const COMMAND_FIELDS: &[&str] = &["CommandLine", "command_line", "commandLine"];
const CWD_FIELDS: &[&str] = &[
    "Cwd",
    "WorkingDirectory",
    "working_dir",
    "workingDir",
    "cwd",
];
const COMBINED_OUTPUT_FIELDS: &[&str] = &["combinedOutput", "combined_output"];

#[derive(Default)]
pub(crate) struct ShellCalls(HashMap<String, ShellCall>);

#[derive(Default)]
struct ShellCall {
    has_command: bool,
    output: Option<String>,
    exit_code: Option<i64>,
}

pub(crate) struct ShellUpdate {
    pub input: Option<Value>,
    pub has_command: bool,
    pub result: Option<(Value, bool)>,
}

impl ShellCalls {
    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }

    pub(crate) fn observe(
        &mut self,
        id: &str,
        update: &Value,
        terminal: bool,
    ) -> Option<ShellUpdate> {
        let kind = update.get("kind").and_then(Value::as_str);
        if kind.is_some_and(|kind| kind != "execute") {
            self.0.remove(id);
            return None;
        }

        let existing = self.0.get_mut(id);
        let is_execute = kind == Some("execute") || existing.is_some();
        let input = if existing.as_ref().is_some_and(|call| call.has_command) {
            None
        } else {
            shell_input(update, is_execute)
        };
        let call = match existing {
            Some(call) => call,
            None if is_execute || input.is_some() => self.0.entry(id.into()).or_default(),
            None => return None,
        };
        call.has_command |= input.is_some();
        call.observe_output(&update["rawOutput"]);
        Some(ShellUpdate {
            input,
            has_command: call.has_command,
            result: if terminal { call.result() } else { None },
        })
    }
}

impl ShellCall {
    fn observe_output(&mut self, output: &Value) {
        if let Some(exit_code) = output["exitCode"]
            .as_i64()
            .or_else(|| output["exit_code"].as_i64())
        {
            self.exit_code = Some(exit_code);
        }
        let text = string_field(output, COMBINED_OUTPUT_FIELDS)
            .or_else(|| {
                string_field(
                    output,
                    &["output", "text", "formattedOutput", "formatted_output"],
                )
            })
            .or_else(|| output.as_str());
        if let Some(text) = text {
            self.output = Some(bound_output(text));
        }
    }

    fn result(&self) -> Option<(Value, bool)> {
        if self.output.is_none() && self.exit_code.is_none() {
            return None;
        }
        Some((
            json!({ "text": self.output.as_deref().unwrap_or_default(), "exitCode": self.exit_code }),
            self.exit_code.is_some_and(|code| code != 0),
        ))
    }
}

/// Antigravity's shell tool uses native argument names rather than ACP's
/// generic title. Map it to the shared shell card.
fn shell_input(update: &Value, is_execute: bool) -> Option<Value> {
    let input = &update["rawInput"];
    let output = &update["rawOutput"];
    let command = nonempty_field(input, COMMAND_FIELDS)
        .or_else(|| nonempty_field(input, &["command"]).filter(|_| is_execute))
        .or_else(|| {
            nonempty_field(output, COMMAND_FIELDS)
                .filter(|_| is_execute || string_field(output, COMBINED_OUTPUT_FIELDS).is_some())
        })?;
    let mut normalized = json!({ "command": command });
    if let Some(cwd) =
        nonempty_field(input, CWD_FIELDS).or_else(|| nonempty_field(output, CWD_FIELDS))
    {
        normalized["cwd"] = json!(cwd);
    }
    Some(normalized)
}

fn bound_output(text: &str) -> String {
    if text.len() > MAX_OUTPUT_BYTES {
        let start = text.ceil_char_boundary(text.len() - MAX_OUTPUT_BYTES);
        format!("{TRUNCATED_OUTPUT}{}", &text[start..])
    } else {
        text.to_owned()
    }
}

fn string_field<'a>(value: &'a Value, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| value.get(name)?.as_str())
}

fn nonempty_field<'a>(value: &'a Value, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| {
        value
            .get(name)?
            .as_str()
            .filter(|text| !text.trim().is_empty())
    })
}
