use std::sync::Arc;

use serde_json::Value;

use super::message::{Part, ToolCall, ToolState};

#[derive(Clone, Debug, Default)]
pub struct LiveReply {
    pub message_id: Option<String>,
    pub parts: Arc<Vec<Part>>,
    pub metadata: Value,
    pub finished: bool,
    pub error: Option<String>,
    open: Vec<(String, usize)>,
}

fn merge(target: &mut Value, patch: &Value) {
    match (target, patch) {
        (Value::Object(target), Value::Object(patch)) => {
            for (key, value) in patch {
                merge(target.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        (target, patch) => *target = patch.clone(),
    }
}

fn text_of(part: &mut Part) -> Option<(&mut String, &mut bool)> {
    match part {
        Part::Text { text, streaming } | Part::Reasoning { text, streaming } => Some((text, streaming)),
        _ => None,
    }
}

impl LiveReply {
    fn parts_mut(&mut self) -> &mut Vec<Part> {
        Arc::make_mut(&mut self.parts)
    }

    fn tool(&mut self, id: &str) -> Option<&mut ToolCall> {
        self.parts_mut().iter_mut().rev().find_map(|part| match part {
            Part::Tool(call) if call.id == id => Some(call.as_mut()),
            _ => None,
        })
    }

    fn tool_or_new(&mut self, id: &str, name: &str) -> &mut ToolCall {
        if self.tool(id).is_none() {
            self.parts_mut().push(Part::Tool(Box::new(ToolCall { id: id.into(), name: name.into(), ..ToolCall::default() })));
        }
        self.tool(id).expect("the call was just added")
    }

    fn block(&mut self, kind: &str, id: &str) -> Option<(&mut String, &mut bool)> {
        let key = format!("{kind}:{id}");
        let index = self.open.iter().rfind(|(open, _)| *open == key)?.1;
        text_of(self.parts_mut().get_mut(index)?)
    }

    pub fn apply(&mut self, chunk: &Value) {
        let field = |name: &str| chunk[name].as_str().unwrap_or("");
        let id = field("id");
        let call_id = field("toolCallId");
        match field("type") {
            "start" => {
                if let Some(message_id) = chunk["messageId"].as_str() {
                    self.message_id = Some(message_id.to_owned());
                }
                merge(&mut self.metadata, &chunk["messageMetadata"]);
            }
            "message-metadata" => merge(&mut self.metadata, &chunk["messageMetadata"]),
            "start-step" => self.parts_mut().push(Part::StepStart),
            "finish-step" => self.open.clear(),
            kind @ ("text-start" | "reasoning-start") => {
                let (part, name) = if kind == "text-start" {
                    (Part::Text { text: String::new(), streaming: true }, "text")
                } else {
                    (Part::Reasoning { text: String::new(), streaming: true }, "reasoning")
                };
                let key = format!("{name}:{id}");
                self.open.retain(|(open, _)| *open != key);
                self.open.push((key, self.parts.len()));
                self.parts_mut().push(part);
            }
            kind @ ("text-delta" | "reasoning-delta") => {
                if let Some((text, _)) = self.block(kind.trim_end_matches("-delta"), id) {
                    text.push_str(field("delta"));
                }
            }
            kind @ ("text-end" | "reasoning-end") => {
                if let Some((_, streaming)) = self.block(kind.trim_end_matches("-end"), id) {
                    *streaming = false;
                }
            }
            "tool-input-start" => {
                let call = self.tool_or_new(call_id, field("toolName"));
                call.state = ToolState::InputStreaming;
                call.raw_input.clear();
            }
            "tool-input-delta" => {
                if let Some(call) = self.tool(call_id) {
                    call.raw_input.push_str(field("inputTextDelta"));
                    if let Some(input) = partial_json(&call.raw_input) {
                        call.input = input;
                    }
                }
            }
            "tool-input-available" => {
                let call = self.tool_or_new(call_id, field("toolName"));
                call.state = ToolState::InputAvailable;
                call.input = chunk["input"].clone();
                call.raw_input = String::new();
            }
            "tool-input-error" | "tool-output-error" => {
                let error = field("errorText").to_owned();
                let call = self.tool_or_new(call_id, field("toolName"));
                call.state = ToolState::OutputError;
                call.preliminary = false;
                call.error = Some(error);
            }
            "tool-output-available" => {
                if let Some(call) = self.tool(call_id) {
                    let mut stored = serde_json::json!({
                        "type": "dynamic-tool", "toolName": call.name, "toolCallId": call.id, "state": "output-available",
                        "output": chunk["output"], "preliminary": chunk["preliminary"],
                    });
                    stored["input"] = std::mem::take(&mut call.input);
                    if let Some(Part::Tool(read)) = Part::read(&stored) {
                        *call = *read;
                    }
                }
            }
            "tool-output-denied" => {
                if let Some(call) = self.tool(call_id) {
                    call.state = ToolState::OutputDenied;
                }
            }
            "file" | "data-compaction" => self.parts_mut().extend(Part::read(chunk)),
            "error" => self.error = Some(field("errorText").to_owned()),
            "finish" => {
                if chunk["messageMetadata"].is_object() {
                    merge(&mut self.metadata, &chunk["messageMetadata"]);
                }
                self.finish();
            }
            "abort" => self.finish(),
            _ => {}
        }
    }

    fn finish(&mut self) {
        self.finished = true;
        for part in self.parts_mut() {
            if let Some((_, streaming)) = text_of(part) {
                *streaming = false;
            }
        }
    }
}

pub fn partial_json(source: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str(source) {
        return Some(value);
    }
    let (mut closers, mut in_string, mut escaped) = (Vec::new(), false, false);
    let mut safe = 0;
    let mut safe_closers = Vec::new();
    for (index, byte) in source.bytes().enumerate() {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => closers.push('}'),
            b'[' => closers.push(']'),
            b'}' | b']' => {
                closers.pop();
            }
            b',' => {
                safe = index;
                safe_closers.clone_from(&closers);
                continue;
            }
            _ => continue,
        }
        if matches!(byte, b'{' | b'[') {
            safe = index + 1;
            safe_closers.clone_from(&closers);
        }
    }
    let close = |text: &str, closers: &[char]| {
        let mut out = text.to_owned();
        out.extend(closers.iter().rev());
        serde_json::from_str(&out).ok()
    };
    let mut open = source.to_owned();
    if in_string {
        if escaped {
            open.pop();
        }
        open.push('"');
    }
    close(&open, &closers).or_else(|| close(&source[..safe], &safe_closers))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn play(chunks: &[Value]) -> LiveReply {
        let mut reply = LiveReply::default();
        chunks.iter().for_each(|chunk| reply.apply(chunk));
        reply
    }

    #[test]
    fn builds_text_and_a_tool_call_in_order() {
        let reply = play(&[
            json!({ "type": "start", "messageId": "m1" }),
            json!({ "type": "start-step" }),
            json!({ "type": "text-start", "id": "0" }),
            json!({ "type": "text-delta", "id": "0", "delta": "Hel" }),
            json!({ "type": "text-delta", "id": "0", "delta": "lo" }),
            json!({ "type": "text-end", "id": "0" }),
            json!({ "type": "tool-input-start", "toolCallId": "t", "toolName": "bash" }),
            json!({ "type": "tool-input-delta", "toolCallId": "t", "inputTextDelta": "{\"command\":\"ls" }),
        ]);
        assert_eq!(reply.message_id.as_deref(), Some("m1"));
        assert_eq!(reply.parts[1], Part::Text { text: "Hello".into(), streaming: false });
        let Part::Tool(call) = &reply.parts[2] else { panic!("expected a tool") };
        assert_eq!((call.name.as_str(), &call.input["command"]), ("bash", &json!("ls")));
    }

    #[test]
    fn a_new_step_can_reuse_a_text_id() {
        let step = |delta: &str| {
            [
                json!({ "type": "start-step" }),
                json!({ "type": "text-start", "id": "0" }),
                json!({ "type": "text-delta", "id": "0", "delta": delta }),
                json!({ "type": "finish-step" }),
            ]
        };
        let reply = play(&[step("one"), step("two")].concat());
        let texts: Vec<_> =
            reply.parts.iter().filter_map(|part| if let Part::Text { text, .. } = part { Some(text.as_str()) } else { None }).collect();
        assert_eq!(texts, ["one", "two"]);
    }

    #[test]
    fn preliminary_output_keeps_a_tool_running() {
        let start = json!({ "type": "tool-input-available", "toolCallId": "t", "toolName": "bash", "input": { "command": "ls" } });
        let output = |preliminary: bool| json!({ "type": "tool-output-available", "toolCallId": "t", "output": { "ok": true, "text": "a" }, "preliminary": preliminary });
        let state = |chunks: &[Value]| match &play(chunks).parts[0] {
            Part::Tool(call) => (call.state, call.input["command"].clone()),
            _ => panic!("expected a tool"),
        };
        assert_eq!(state(&[start.clone(), output(true)]), (ToolState::InputAvailable, json!("ls")));
        assert_eq!(state(&[start, output(true), output(false)]), (ToolState::OutputAvailable, json!("ls")));
    }

    #[test]
    fn finishing_settles_open_text() {
        let reply =
            play(&[json!({ "type": "text-start", "id": "0" }), json!({ "type": "finish", "messageMetadata": { "run": { "durationSeconds": 3 } } })]);
        assert!(reply.finished);
        assert_eq!(reply.parts[0], Part::Text { text: String::new(), streaming: false });
        assert_eq!(reply.metadata["run"]["durationSeconds"], 3);
    }

    #[test]
    fn reads_json_at_every_cut_without_failing() {
        let whole = r#"{"path":"src/a \"b\".rs","edits":[{"oldText":"x\ny","newText":"z"},{"n":12}]}"#;
        for cut in 1..=whole.len() {
            let value = partial_json(&whole[..cut]).unwrap_or_else(|| panic!("no value at {cut}: {}", &whole[..cut]));
            assert!(value.is_object());
        }
        assert_eq!(partial_json(&whole[..14]).unwrap()["path"], "src/a");
    }
}
