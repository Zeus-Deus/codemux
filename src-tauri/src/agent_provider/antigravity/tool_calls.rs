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
    command: Option<String>,
    cwd: Option<String>,
    output: Option<Value>,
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
        let (command, cwd) = shell_input_fields(update, is_execute);
        let call = match existing {
            Some(call) => call,
            None if is_execute || command.is_some() => self.0.entry(id.into()).or_default(),
            None => return None,
        };
        let input = call.observe_input(command, cwd);
        call.observe_output(update);
        Some(ShellUpdate {
            input,
            has_command: call.command.is_some(),
            result: if terminal { call.result() } else { None },
        })
    }
}

impl ShellCall {
    fn observe_input(&mut self, command: Option<&str>, cwd: Option<&str>) -> Option<Value> {
        let command_changed = update_field(&mut self.command, command);
        let cwd_changed = update_field(&mut self.cwd, cwd);
        if !command_changed && !cwd_changed {
            return None;
        }
        let mut input = json!({ "command": self.command.as_deref()? });
        if let Some(cwd) = &self.cwd {
            input["cwd"] = json!(cwd);
        }
        Some(input)
    }

    fn observe_output(&mut self, update: &Value) {
        let output = &update["rawOutput"];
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
        if let Some(text) = text.filter(|text| !text.is_empty()) {
            self.output = Some(Value::String(bound_output(text)));
        } else if let Some(content) = update
            .get("content")
            .filter(|content| !content.is_null() && !content.as_array().is_some_and(Vec::is_empty))
        {
            self.output = Some(normalize_acp_content(content));
        } else if self.output.is_none() && text.is_some() {
            self.output = Some(Value::String(String::new()));
        }
    }

    fn result(&self) -> Option<(Value, bool)> {
        if self.output.is_none() && self.exit_code.is_none() {
            return None;
        }
        let result = match &self.output {
            Some(Value::String(text)) => {
                json!({ "text": text, "exitCode": self.exit_code })
            }
            Some(content) => {
                json!({ "content": content, "exitCode": self.exit_code })
            }
            None => json!({ "text": "", "exitCode": self.exit_code }),
        };
        Some((result, self.exit_code.is_some_and(|code| code != 0)))
    }
}

/// Antigravity's shell tool uses native argument names rather than ACP's
/// generic title. Map it to the shared shell card.
fn shell_input_fields(update: &Value, is_execute: bool) -> (Option<&str>, Option<&str>) {
    let input = &update["rawInput"];
    let output = &update["rawOutput"];
    let command = nonempty_field(input, COMMAND_FIELDS)
        .or_else(|| nonempty_field(input, &["command"]).filter(|_| is_execute))
        .or_else(|| {
            nonempty_field(output, COMMAND_FIELDS)
                .filter(|_| is_execute || string_field(output, COMBINED_OUTPUT_FIELDS).is_some())
        });
    let cwd = nonempty_field(input, CWD_FIELDS).or_else(|| nonempty_field(output, CWD_FIELDS));
    (command, cwd)
}

fn update_field(field: &mut Option<String>, value: Option<&str>) -> bool {
    let Some(value) = value.filter(|value| field.as_deref() != Some(*value)) else {
        return false;
    };
    *field = Some(value.to_owned());
    true
}

fn normalize_acp_content(content: &Value) -> Value {
    if let Some(text) = content.as_str() {
        return Value::String(bound_output(text));
    }
    let Some(blocks) = content.as_array() else {
        return content.clone();
    };
    let blocks: Vec<_> = blocks
        .iter()
        .map(
            |block| match (block["type"].as_str(), block.get("content")) {
                (Some("content"), Some(content)) => content,
                _ => block,
            },
        )
        .collect();
    let text = blocks
        .iter()
        .map(|block| block.as_str().or_else(|| block["text"].as_str()))
        .collect::<Option<Vec<_>>>();
    match text {
        Some(lines) => Value::String(bound_output(&lines.join("\n"))),
        None => Value::Array(blocks.into_iter().cloned().collect()),
    }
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
