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
    output_text: Option<String>,
    acp_blocks: Vec<Value>,
    exit_code: Option<i64>,
}

pub(crate) struct ShellUpdate {
    pub input: Option<Value>,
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
        let first_update = existing.is_none();
        let is_execute = kind == Some("execute") || existing.is_some();
        let (command, cwd) = shell_input_fields(update, is_execute);
        let call = match existing {
            Some(call) => call,
            None if is_execute || command.is_some() => self.0.entry(id.into()).or_default(),
            None => return None,
        };
        let input = call.observe_input(command, cwd, first_update);
        call.observe_output(update);
        Some(ShellUpdate {
            input,
            result: if terminal { call.result() } else { None },
        })
    }
}

impl ShellCall {
    fn observe_input(
        &mut self,
        command: Option<&str>,
        cwd: Option<&str>,
        first_update: bool,
    ) -> Option<Value> {
        let command_changed = update_field(&mut self.command, command);
        let cwd_changed = update_field(&mut self.cwd, cwd);
        if !first_update && !command_changed && !cwd_changed {
            return None;
        }
        let mut input = json!({});
        if let Some(command) = &self.command {
            input["command"] = json!(command);
        }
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
        let mut raw_candidates = COMBINED_OUTPUT_FIELDS
            .iter()
            .chain(&["output", "text", "formattedOutput", "formatted_output"])
            .filter_map(|name| output.get(*name)?.as_str())
            .chain(output.as_str());
        let raw_text = raw_candidates
            .clone()
            .find(|text| !text.is_empty())
            .or_else(|| raw_candidates.next());
        let lines = update
            .get("content")
            .map(|content| self.observe_acp_content(content))
            .unwrap_or_default();
        // Prefer native text within a frame. A later frame can supply the
        // actual output through ACP content, after an earlier progress message.
        if let Some(text) = raw_text.filter(|text| !text.is_empty()) {
            self.output_text = Some(bound_output(&[text]));
        } else if lines.iter().any(|line| !line.is_empty()) {
            self.output_text = Some(bound_output(&lines));
        } else if self.output_text.is_none() && (raw_text.is_some() || !lines.is_empty()) {
            self.output_text = Some(String::new());
        }
    }

    fn observe_acp_content<'a>(&mut self, content: &'a Value) -> Vec<&'a str> {
        let content = match content {
            Value::Array(blocks) => blocks.as_slice(),
            _ => std::slice::from_ref(content),
        };
        let mut lines = Vec::new();
        let mut blocks = Vec::new();
        for block in content {
            let block = match (block["type"].as_str(), block.get("content")) {
                (Some("content"), Some(content)) => content,
                _ => block,
            };
            let text = block.as_str().or_else(|| match block["type"].as_str() {
                None | Some("text") => block["text"].as_str(),
                _ => None,
            });
            if let Some(text) = text {
                lines.push(text);
            } else if !block.is_null() {
                blocks.push(block.clone());
            }
        }
        // An explicit content update replaces the attachment list.
        self.acp_blocks = blocks;
        lines
    }

    fn result(&self) -> Option<(Value, bool)> {
        if self.output_text.is_none() && self.acp_blocks.is_empty() && self.exit_code.is_none() {
            return None;
        }
        let mut result = json!({
            "text": self.output_text.as_deref().unwrap_or_default(),
            "exitCode": self.exit_code
        });
        if !self.acp_blocks.is_empty() {
            result["content"] = json!(self.acp_blocks);
        }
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

fn bound_output(lines: &[&str]) -> String {
    let mut remaining = MAX_OUTPUT_BYTES;
    for (index, line) in lines.iter().enumerate().rev() {
        if line.len() > remaining {
            let start = line.ceil_char_boundary(line.len() - remaining);
            let mut output = format!("{TRUNCATED_OUTPUT}{}", &line[start..]);
            for line in &lines[index + 1..] {
                output.push('\n');
                output.push_str(line);
            }
            return output;
        }
        remaining -= line.len();
        if index > 0 {
            if remaining == 0 {
                return format!("{TRUNCATED_OUTPUT}{}", lines[index..].join("\n"));
            }
            remaining -= 1; // Separator before this block.
        }
    }
    lines.join("\n")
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
