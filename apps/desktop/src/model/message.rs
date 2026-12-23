use std::collections::HashMap;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use super::tools::{ToolKind, tool_kind, tool_slug};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolState {
    #[default]
    InputStreaming,
    InputAvailable,
    OutputAvailable,
    OutputError,
    OutputDenied,
}

impl ToolState {
    fn read(value: &str) -> ToolState {
        match value {
            "input-streaming" => ToolState::InputStreaming,
            "input-available" | "approval-requested" | "approval-responded" => ToolState::InputAvailable,
            "output-error" => ToolState::OutputError,
            "output-denied" => ToolState::OutputDenied,
            _ => ToolState::OutputAvailable,
        }
    }

    pub fn is_streaming(self) -> bool {
        matches!(self, ToolState::InputStreaming | ToolState::InputAvailable)
    }

    pub fn is_final(self) -> bool {
        !self.is_streaming()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub state: ToolState,
    pub input: Value,
    pub raw_input: String,
    pub output: Option<Value>,
    pub error: Option<String>,
    pub preliminary: bool,
}

impl ToolCall {
    pub fn is_final(&self) -> bool {
        self.state.is_final() && !self.preliminary
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Text { text: String, streaming: bool },
    Reasoning { text: String, streaming: bool },
    Tool(Box<ToolCall>),
    File { url: String, media_type: String, name: Option<String>, key: Option<String> },
    Compaction,
    StepStart,
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

impl Part {
    pub fn read(value: &Value) -> Option<Part> {
        let kind = value["type"].as_str()?;
        let streaming = value["state"] == "streaming";
        Some(match kind {
            "text" => Part::Text { text: string(&value["text"])?, streaming },
            "reasoning" => Part::Reasoning { text: string(&value["text"])?, streaming },
            "step-start" => Part::StepStart,
            "data-compaction" => Part::Compaction,
            "file" => Part::File {
                url: string(&value["url"])?,
                media_type: string(&value["mediaType"]).unwrap_or_default(),
                name: string(&value["filename"]),
                key: string(&value["providerMetadata"]["autopr"]["r2Key"]),
            },
            _ if kind == "dynamic-tool" || kind.starts_with("tool-") => {
                let mut state = ToolState::read(value["state"].as_str().unwrap_or(""));
                let mut error = string(&value["errorText"]);
                let output = value.get("output").cloned();
                let preliminary = value["preliminary"] == true;
                if state == ToolState::OutputAvailable && preliminary {
                    state = ToolState::InputAvailable;
                }
                if state == ToolState::OutputAvailable
                    && let Some(message) = output.as_ref().and_then(failed_output)
                {
                    state = ToolState::OutputError;
                    error = Some(message);
                }
                Part::Tool(Box::new(ToolCall {
                    id: string(&value["toolCallId"]).unwrap_or_default(),
                    name: tool_slug(kind, value["toolName"].as_str()).to_owned(),
                    state,
                    input: value.get("input").cloned().unwrap_or_default(),
                    raw_input: String::new(),
                    output,
                    error,
                    preliminary,
                }))
            }
            _ => return None,
        })
    }

    pub fn read_all(value: &Value) -> Vec<Part> {
        value.as_array().map(|parts| parts.iter().filter_map(Part::read).collect()).unwrap_or_default()
    }

    fn tool(&self) -> Option<&ToolCall> {
        match self {
            Part::Tool(call) => Some(call),
            _ => None,
        }
    }
}

fn failed_output(output: &Value) -> Option<String> {
    let text = if output["ok"] == false {
        output["text"].as_str()
    } else if output["status"] == "failed" {
        output["output"].as_str()
    } else {
        return None;
    };
    Some(text.filter(|text| !text.is_empty()).unwrap_or("Tool failed.").to_owned())
}

pub fn output_text(output: &Value) -> Option<&str> {
    output.as_str().or_else(|| ["text", "content", "output"].into_iter().find_map(|key| output[key].as_str()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub parts: Arc<Vec<Part>>,
    pub metadata: Value,
    pub created_at: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMessage {
    pub message_id: String,
    pub role: Role,
    #[serde(default)]
    pub parts: Vec<Value>,
    #[serde(default)]
    pub parts_pieces: Vec<String>,
    #[serde(default)]
    pub parts_open_piece: Option<String>,
    #[serde(default)]
    pub metadata: Value,
    #[serde(default)]
    pub created_at: f64,
}

pub type PieceKey = (String, String);
pub type PieceCache = HashMap<PieceKey, Arc<Vec<Part>>>;

impl StoredMessage {
    pub fn pieces(&self) -> impl Iterator<Item = PieceKey> + '_ {
        let open = self.parts_open_piece.iter().filter(|piece| !piece.is_empty());
        let assistant = self.role == Role::Assistant;
        self.parts_pieces.iter().chain(open).filter(move |_| assistant).map(|piece| (self.message_id.clone(), piece.clone()))
    }

    pub fn assemble(&self, cache: &PieceCache) -> Option<Message> {
        let mut parts = Vec::new();
        for piece in self.pieces() {
            parts.extend(cache.get(&piece)?.iter().cloned());
        }
        parts.extend(self.parts.iter().filter_map(Part::read));
        Some(Message {
            id: self.message_id.clone(),
            role: self.role,
            parts: Arc::new(parts),
            metadata: self.metadata.clone(),
            created_at: self.created_at,
        })
    }
}

fn is_more_complete(current: Option<&Part>, stored: &Part) -> bool {
    match (current, stored) {
        (None, _) => false,
        (Some(Part::Tool(current)), Part::Tool(stored)) => {
            (stored.is_final() && !current.is_final())
                || (stored.output.is_some() && current.output.is_none())
                || (stored.error.is_some() && current.error.is_none())
        }
        (
            Some(Part::Text { text: current, streaming: live } | Part::Reasoning { text: current, streaming: live }),
            Part::Text { text: stored, streaming } | Part::Reasoning { text: stored, streaming },
        ) => (*live && !streaming) || (!streaming && stored != current && stored.len() >= current.len()),
        _ => false,
    }
}

pub fn merge_stored<'a>(current: &'a [Part], stored: &'a [Part], run_ended: bool) -> &'a [Part] {
    if stored.is_empty() {
        return current;
    }
    if stored.len() > current.len() {
        return stored;
    }
    let by_id = |id: &str| current.iter().find(|part| part.tool().is_some_and(|call| call.id == id));
    let complete = stored.iter().enumerate().any(|(index, part)| {
        let known = part.tool().map_or_else(|| current.get(index), |call| by_id(&call.id));
        is_more_complete(known, part)
    });
    let unfinished = |parts: &[Part]| parts.iter().any(|part| part.tool().is_some_and(|call| !call.is_final()));
    if complete || (run_ended && stored.len() < current.len() && unfinished(current) && !unfinished(stored)) { stored } else { current }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Text { index: usize },
    Reasoning { index: usize },
    Explore { indexes: Vec<usize> },
    Tool { index: usize },
    File { index: usize },
    Compaction { index: usize },
}

impl Block {
    fn is_step(&self) -> bool {
        matches!(self, Block::Reasoning { .. } | Block::Explore { .. } | Block::Tool { .. } | Block::Compaction { .. })
    }

    fn is_text(&self) -> bool {
        matches!(self, Block::Text { .. })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reply {
    pub steps: Vec<Block>,
    pub main: Vec<Block>,
}

pub fn arrange(parts: &[Part]) -> Reply {
    let mut blocks: Vec<Block> = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        match part {
            Part::Text { text, .. } if text.trim().is_empty() => {}
            Part::Text { .. } => blocks.push(Block::Text { index }),
            Part::Reasoning { .. } => blocks.push(Block::Reasoning { index }),
            Part::File { .. } => blocks.push(Block::File { index }),
            Part::Compaction => blocks.push(Block::Compaction { index }),
            Part::StepStart => {}
            Part::Tool(call) if tool_kind(&call.name) == ToolKind::Other => match blocks.last_mut() {
                Some(Block::Explore { indexes }) => indexes.push(index),
                _ => blocks.push(Block::Explore { indexes: vec![index] }),
            },
            Part::Tool(_) => blocks.push(Block::Tool { index }),
        }
    }
    let last_text = blocks.iter().rposition(Block::is_text).unwrap_or(blocks.len().saturating_sub(1));
    let reply_start = blocks[..last_text.min(blocks.len())].iter().rposition(Block::is_step).map_or(0, |step| step + 1);
    let mut reply = Reply::default();
    for (index, block) in blocks.into_iter().enumerate() {
        if block.is_step() || (index < reply_start && block.is_text()) {
            reply.steps.push(block);
        } else {
            reply.main.push(block);
        }
    }
    reply
}

pub fn joined_text(parts: &[Part]) -> String {
    let texts = parts.iter().filter_map(|part| match part {
        Part::Text { text, .. } if !text.trim().is_empty() => Some(text.trim()),
        _ => None,
    });
    texts.collect::<Vec<_>>().join("\n\n")
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RunFacts {
    pub started_at: Option<f64>,
    pub seconds: Option<f64>,
    pub tokens: Option<f64>,
    pub cost: Option<f64>,
}

pub fn run_facts(metadata: &Value) -> RunFacts {
    let usage = [&metadata["usage"], &metadata["contextUsage"]].into_iter().find(|usage| usage.is_object());
    let tokens = usage.map(|usage| {
        let count = |key: &str| usage[key].as_f64().unwrap_or(0.0);
        if count("totalTokens") > 0.0 { count("totalTokens") } else { count("inputTokens") + count("outputTokens") }
    });
    let cost = [&metadata["usage"]["cost"]["total"], &metadata["contextUsage"]["cost"]["total"]].into_iter().find_map(Value::as_f64);
    let run = &metadata["run"];
    let (started_at, completed_at) = (run["startedAt"].as_f64(), run["completedAt"].as_f64());
    let measured = started_at.zip(completed_at).map(|(start, end)| ((end - start) / 1000.0).round().max(0.0));
    RunFacts {
        started_at,
        seconds: run["durationSeconds"].as_f64().or(measured),
        tokens: tokens.filter(|tokens| *tokens > 0.0),
        cost: cost.filter(|cost| *cost > 0.0),
    }
}

pub fn format_tokens(value: f64) -> String {
    if value >= 1_000_000.0 {
        let millions = value / 1_000_000.0;
        return if value >= 10_000_000.0 { format!("{millions:.0}M") } else { format!("{millions:.1}M") };
    }
    if value >= 1_000.0 {
        let thousands = value / 1_000.0;
        return if value >= 100_000.0 { format!("{thousands:.0}K") } else { format!("{thousands:.1}K") };
    }
    format!("{value:.0}")
}

pub fn format_cost(value: f64) -> String {
    if value > 0.0 && value < 0.005 { "<$0.01".into() } else { format!("${value:.2}") }
}

pub fn format_duration(seconds: f64) -> String {
    let seconds = seconds.max(0.0).floor() as u64;
    match (seconds / 60, seconds % 60) {
        (0, seconds) => format!("{seconds}s"),
        (minutes, 0) => format!("{minutes}m"),
        (minutes, seconds) => format!("{minutes}m {seconds}s"),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn text(value: &str, streaming: bool) -> Part {
        Part::Text { text: value.into(), streaming }
    }

    fn tool(name: &str, state: &str) -> Part {
        Part::read(&json!({ "type": format!("tool-{name}"), "toolCallId": name, "state": state, "input": {} })).unwrap()
    }

    #[test]
    fn keeps_the_final_answer_out_of_the_steps() {
        let parts = [
            text("Looking.", false),
            tool("read", "output-available"),
            tool("glob", "output-available"),
            tool("bash", "output-available"),
            text("Done.", false),
        ];
        let reply = arrange(&parts);
        assert_eq!(reply.steps, vec![Block::Text { index: 0 }, Block::Explore { indexes: vec![1, 2] }, Block::Tool { index: 3 }]);
        assert_eq!(reply.main, vec![Block::Text { index: 4 }]);
    }

    #[test]
    fn keeps_the_answer_visible_when_a_step_follows_it() {
        let reply = arrange(&[text("Done.", false), tool("bash", "input-available")]);
        assert_eq!(reply.main, vec![Block::Text { index: 0 }]);
        assert_eq!(reply.steps, vec![Block::Tool { index: 1 }]);
    }

    #[test]
    fn arranges_nothing_from_nothing() {
        assert_eq!(arrange(&[]), Reply::default());
        assert_eq!(arrange(&[Part::StepStart]), Reply::default());
    }

    #[test]
    fn live_text_wins_until_the_saved_copy_is_finished() {
        let live = [text("Hello wor", true)];
        assert_eq!(merge_stored(&live, &[text("Hello", true)], false), &live);
        let saved = [text("Hello world", false)];
        assert_eq!(merge_stored(&live, &saved, false), &saved);
        assert_eq!(merge_stored(&live, &[], false), &live);
    }

    #[test]
    fn finished_tools_replace_running_ones() {
        let live = [tool("bash", "input-available")];
        let saved = [tool("bash", "output-available")];
        assert_eq!(merge_stored(&live, &saved, false), &saved);
        assert_eq!(merge_stored(&saved, &live, false), &saved);
    }

    #[test]
    fn a_failed_machine_tool_reads_as_an_error() {
        let part = Part::read(&json!({
            "type": "tool-bash", "toolCallId": "1", "state": "output-available", "input": {}, "output": { "ok": false, "text": "exit 1" }
        }));
        let Some(Part::Tool(call)) = part else { panic!("expected a tool") };
        assert_eq!((call.state, call.error.as_deref()), (ToolState::OutputError, Some("exit 1")));
    }

    #[test]
    fn waits_for_every_piece() {
        let stored: StoredMessage = serde_json::from_value(json!({
            "messageId": "m", "role": "assistant", "parts": [{ "type": "text", "text": "end" }], "partsPieces": ["a"], "partsOpenPiece": "b"
        }))
        .unwrap();
        let mut cache = PieceCache::new();
        cache.insert(("m".into(), "a".into()), Arc::new(vec![text("one", false)]));
        assert!(stored.assemble(&cache).is_none());
        cache.insert(("m".into(), "b".into()), Arc::new(vec![text("two", false)]));
        assert_eq!(joined_text(&stored.assemble(&cache).unwrap().parts), "one\n\ntwo\n\nend");
    }

    #[test]
    fn formats_like_the_web() {
        assert_eq!(format_tokens(148_000.0), "148K");
        assert_eq!(format_tokens(1_500.0), "1.5K");
        assert_eq!(format_cost(0.001), "<$0.01");
        assert_eq!(format_duration(162.0), "2m 42s");
        assert_eq!(format_duration(60.0), "1m");
    }
}
