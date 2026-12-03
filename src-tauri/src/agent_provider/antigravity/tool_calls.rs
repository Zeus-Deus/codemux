use serde_json::{json, Value};

const MAX_INPUT_BYTES: usize = 8_000;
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

/// Antigravity's shell tool uses native argument names rather than ACP's
/// generic title. Map it to the shared shell card.
pub(crate) fn shell_input(update: &Value) -> Option<Value> {
    let kind = update.get("kind").and_then(Value::as_str);
    if kind.is_some_and(|kind| kind != "execute") {
        return None;
    }

    let input = &update["rawInput"];
    let output = &update["rawOutput"];
    let is_execute = kind == Some("execute");
    let command = nonempty_field(input, COMMAND_FIELDS)
        .or_else(|| nonempty_field(input, &["command"]).filter(|_| is_execute))
        .or_else(|| {
            nonempty_field(output, COMMAND_FIELDS)
                .filter(|_| is_execute || string_field(output, COMBINED_OUTPUT_FIELDS).is_some())
        })?;
    let mut normalized = json!({ "command": bound_input(command) });
    if let Some(cwd) =
        nonempty_field(input, CWD_FIELDS).or_else(|| nonempty_field(output, CWD_FIELDS))
    {
        normalized["cwd"] = json!(bound_input(cwd));
    }
    Some(normalized)
}

/// The shell result can carry the same output under multiple field names.
pub(crate) fn shell_result(output: &Value) -> Option<(Value, bool)> {
    let exit_code = output["exitCode"]
        .as_i64()
        .or_else(|| output["exit_code"].as_i64());
    let text = string_field(output, COMBINED_OUTPUT_FIELDS)
        .or_else(|| {
            string_field(
                output,
                &["output", "text", "formattedOutput", "formatted_output"],
            )
        })
        .or_else(|| output.as_str());
    if text.is_none() && exit_code.is_none() {
        return None;
    }
    let text = text.unwrap_or_default();
    let text = if text.len() > MAX_OUTPUT_BYTES {
        let start = text.ceil_char_boundary(text.len() - MAX_OUTPUT_BYTES);
        format!("{TRUNCATED_OUTPUT}{}", &text[start..])
    } else {
        text.to_owned()
    };
    Some((
        json!({ "text": text, "exitCode": exit_code }),
        exit_code.is_some_and(|code| code != 0),
    ))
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

fn bound_input(text: &str) -> String {
    if text.len() <= MAX_INPUT_BYTES {
        return text.to_owned();
    }
    let end = text.floor_char_boundary(MAX_INPUT_BYTES);
    format!("{}…", &text[..end])
}
