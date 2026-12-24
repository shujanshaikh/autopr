use serde_json::Value;

use super::message::{ToolCall, ToolState};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolKind {
    Command,
    File,
    Other,
}

pub fn tool_slug<'a>(kind: &'a str, tool_name: Option<&'a str>) -> &'a str {
    match (kind, tool_name) {
        ("dynamic-tool", Some(name)) if !name.is_empty() => name,
        _ => kind.split_once('-').map(|(_, slug)| slug).filter(|slug| !slug.is_empty()).unwrap_or(kind),
    }
}

pub fn tool_kind(slug: &str) -> ToolKind {
    match slug {
        "bash" => ToolKind::Command,
        "write" | "edit" | "apply_patch" => ToolKind::File,
        _ => ToolKind::Other,
    }
}

pub fn file_name(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().filter(|name| !name.is_empty()).unwrap_or(path)
}

pub fn file_directory(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    normalized.trim_end_matches('/').rsplit_once('/').map(|(dir, _)| dir.to_owned()).unwrap_or_default()
}

pub fn repo_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    normalized.strip_prefix("./").unwrap_or(&normalized).trim_end_matches('/').to_owned()
}

pub fn same_file(tool_path: &str, workspace_path: &str) -> bool {
    let (tool, workspace) = (repo_path(tool_path), repo_path(workspace_path));
    tool == workspace || tool.strip_suffix(&workspace).is_some_and(|rest| rest.ends_with('/'))
}

fn label(slug: &str) -> String {
    let known = match slug {
        "" => "Tool",
        "thread_read" => "Read thread",
        "start_process" => "Start process",
        "process_logs" => "Process logs",
        "stop_process" => "Stop process",
        "crew_list" => "Crew",
        "crew_start" => "Start crew thread",
        "crew_message" => "Message crew thread",
        "crew_read" => "Read crew thread",
        "crew_diff" => "Crew thread changes",
        "crew_stop" => "Stop crew thread",
        "crew_add" => "Add to crew",
        "crew_release" => "Release crew thread",
        "crew_open_pr" => "Open crew pull request",
        "subagent_draft" => "Draft subagent",
        "subagent_start" => "Start subagent",
        "subagent_message" => "Message subagent",
        "subagent_read" => "Read subagent",
        "subagent_list" => "Subagents",
        "subagent_stop" => "Stop subagent",
        "subagent_diff" => "Subagent diff",
        "subagent_open_pr" => "Open subagent pull request",
        _ => {
            let mut chars = slug.chars();
            return chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default();
        }
    };
    known.to_owned()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn command_of(input: &Value) -> &str {
    input["command"].as_str().unwrap_or("").trim()
}

fn summary(slug: &str, input: &Value) -> String {
    let text = |key: &str| input[key].as_str().map(one_line).unwrap_or_default();
    let message = || text("message").chars().take(120).collect::<String>();
    let subagent = || input["subagent"].as_str().map(|name| format!("Subagent {name}")).unwrap_or_default();
    match slug {
        "crew_diff" => input["path"].as_str().map(|path| file_name(path).to_owned()).unwrap_or_default(),
        "subagent_draft" | "crew_start" => text("title"),
        "subagent_start" | "subagent_read" | "subagent_stop" | "subagent_diff" | "subagent_open_pr" => subagent(),
        "subagent_message" => [subagent(), message()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(": "),
        "crew_message" => message(),
        "thread_read" | "subagent_list" | "crew_list" | "crew_read" | "crew_stop" | "crew_add" | "crew_release" | "crew_open_pr" => String::new(),
        _ => {
            let Some(fields) = input.as_object() else { return String::new() };
            if fields.values().any(|value| value.is_array() || value.is_object()) {
                return String::new();
            }
            let shown = |value: &Value| value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string());
            one_line(&fields.iter().map(|(key, value)| format!("{key}={}", shown(value))).collect::<Vec<_>>().join(" "))
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileChange {
    pub path: Option<String>,
    pub created: bool,
    pub old: String,
    pub new: String,
    pub complete: bool,
}

fn joined<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    texts.filter(|text| !text.is_empty()).fold(String::new(), |mut out, text| {
        out.push_str(text);
        if !text.ends_with('\n') {
            out.push('\n');
        }
        out
    })
}

fn patch_sides(diff: &str) -> (String, String) {
    let (mut old, mut new) = (String::new(), String::new());
    for line in diff.lines() {
        if line.starts_with("***") || line.starts_with("@@") {
            continue;
        }
        let (kind, text) = line.split_at_checked(1).unwrap_or((" ", ""));
        if kind != "+" {
            old.push_str(text);
            old.push('\n');
        }
        if kind != "-" {
            new.push_str(text);
            new.push('\n');
        }
    }
    (old, new)
}

pub fn file_change(slug: &str, input: &Value) -> Option<FileChange> {
    match slug {
        "write" => {
            let content = input["content"].as_str();
            Some(FileChange {
                path: input["path"].as_str().map(str::to_owned),
                created: true,
                old: String::new(),
                new: content.unwrap_or("").to_owned(),
                complete: content.is_some(),
            })
        }
        "edit" => {
            let edits = input["edits"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let whole: Vec<_> = edits.iter().filter_map(|edit| edit["oldText"].as_str().zip(edit["newText"].as_str())).collect();
            let (old, new) = match whole.as_slice() {
                [(old, new)] => ((*old).to_owned(), (*new).to_owned()),
                _ => (joined(whole.iter().map(|edit| edit.0)), joined(whole.iter().map(|edit| edit.1))),
            };
            Some(FileChange {
                path: input["path"].as_str().map(str::to_owned),
                created: false,
                old,
                new,
                complete: !whole.is_empty() && whole.len() == edits.len(),
            })
        }
        "apply_patch" => {
            let operation = &input["operation"];
            let created = operation["type"] == "create_file";
            let (old, new) = patch_sides(operation["diff"].as_str().unwrap_or(""));
            Some(FileChange {
                path: operation["path"].as_str().map(str::to_owned),
                created,
                old: if created { String::new() } else { old },
                new,
                complete: operation["diff"].is_string(),
            })
        }
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepIcon {
    Terminal,
    File,
    Pencil,
    Plus,
    Chat,
    Bot,
    Users,
    Wrench,
    Failed,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum StepDetail {
    #[default]
    Nothing,
    Command(String),
    File(String),
    Text(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct StepLine {
    pub icon: StepIcon,
    pub verb: String,
    pub detail: StepDetail,
    pub running: bool,
}

pub fn step_line(call: &ToolCall) -> StepLine {
    let slug = call.name.as_str();
    let running = call.state.is_streaming();
    let failed = call.state == ToolState::OutputError;
    let change = file_change(slug, &call.input);
    let icon = match slug {
        _ if failed => StepIcon::Failed,
        _ if change.as_ref().is_some_and(|change| change.created) => StepIcon::Plus,
        _ if slug.starts_with("subagent_") => StepIcon::Bot,
        _ if slug.starts_with("crew_") => StepIcon::Users,
        "bash" | "start_process" | "stop_process" | "process_logs" => StepIcon::Terminal,
        "read" => StepIcon::File,
        "edit" | "apply_patch" => StepIcon::Pencil,
        "thread_read" => StepIcon::Chat,
        _ => StepIcon::Wrench,
    };
    let (verb, detail) = match change {
        Some(change) => {
            let verb = match (change.created, running, failed) {
                (true, true, _) => "Writing",
                (true, _, true) => "Write failed",
                (true, ..) => "Created",
                (false, true, _) => "Editing",
                (false, _, true) => "Edit failed",
                (false, ..) => "Edited",
            };
            (verb.to_owned(), change.path.map_or(StepDetail::Nothing, StepDetail::File))
        }
        None if tool_kind(slug) == ToolKind::Command => {
            let command = one_line(command_of(&call.input));
            let verb = if running {
                "Running"
            } else if command.is_empty() {
                "Ran a command"
            } else {
                "Ran"
            };
            (verb.to_owned(), if command.is_empty() { StepDetail::Nothing } else { StepDetail::Command(command) })
        }
        None => {
            let path = call.input["path"].as_str().filter(|path| slug == "read" && !path.is_empty());
            let detail = match path {
                Some(path) => StepDetail::File(path.to_owned()),
                None => Some(summary(slug, &call.input)).filter(|text| !text.is_empty()).map_or(StepDetail::Nothing, StepDetail::Text),
            };
            (label(slug), detail)
        }
    };
    StepLine { icon, verb, detail, running }
}

pub fn explore_summary(calls: &[&ToolCall]) -> (String, bool) {
    let running = calls.iter().any(|call| call.state.is_streaming());
    let count = |matches: fn(&str) -> bool| calls.iter().filter(|call| matches(&call.name)).count();
    let files = count(|name| name == "read");
    let searches = count(|name| matches!(name, "glob" | "grep" | "search" | "find"));
    let other = calls.len() - files - searches;
    let plural = |count: usize, one: &str, many: &str| (count > 0).then(|| format!("{count} {}", if count == 1 { one } else { many }));
    let parts = [plural(files, "file", "files"), plural(searches, "search", "searches"), plural(other, "tool", "tools")];
    (parts.into_iter().flatten().collect::<Vec<_>>().join(", "), running)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn call(name: &str, state: ToolState, input: Value) -> ToolCall {
        ToolCall { name: name.into(), state, input, ..ToolCall::default() }
    }

    #[test]
    fn names_tools_from_either_part_shape() {
        assert_eq!(tool_slug("tool-start_process", None), "start_process");
        assert_eq!(tool_slug("dynamic-tool", Some("read")), "read");
    }

    #[test]
    fn describes_commands_and_files() {
        let ran = step_line(&call("bash", ToolState::OutputAvailable, json!({ "command": "pnpm\n  test" })));
        assert_eq!((ran.verb.as_str(), ran.detail), ("Ran", StepDetail::Command("pnpm test".into())));
        let wrote = step_line(&call("write", ToolState::InputStreaming, json!({ "path": "src/a.ts" })));
        assert_eq!((wrote.verb.as_str(), wrote.icon), ("Writing", StepIcon::Plus));
        let failed = step_line(&call("edit", ToolState::OutputError, json!({ "path": "src/a.ts", "edits": [] })));
        assert_eq!((failed.verb.as_str(), failed.icon), ("Edit failed", StepIcon::Failed));
    }

    #[test]
    fn patches_split_into_both_sides() {
        let input = json!({ "operation": { "type": "update_file", "path": "a.rs", "diff": "@@ fn a\n keep\n-old\n+new" } });
        let change = file_change("apply_patch", &input).unwrap();
        assert_eq!((change.old.as_str(), change.new.as_str()), ("keep\nold\n", "keep\nnew\n"));
    }

    #[test]
    fn matches_a_machine_path_to_a_repository_path() {
        assert!(same_file("/home/user/repo/src/a.ts", "src/a.ts"));
        assert!(!same_file("/home/user/repo/xsrc/a.ts", "src/a.ts"));
    }

    #[test]
    fn hides_nested_input_from_the_summary() {
        let line = |input: Value| step_line(&call("lookup", ToolState::OutputAvailable, input)).detail;
        assert_eq!(line(json!({ "query": "auth" })), StepDetail::Text("query=auth".into()));
        assert_eq!(line(json!({ "query": { "a": 1 } })), StepDetail::Nothing);
    }
}
