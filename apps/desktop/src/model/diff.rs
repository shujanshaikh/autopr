use std::collections::HashMap;

use serde::Deserialize;
use similar::{Algorithm, ChangeTag, TextDiff};

use super::git::GitStatus;
use super::message::{Part, ToolState};
use super::tools::{file_change, repo_path, same_file};

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FilePatch {
    pub file: String,
    pub patch: String,
    pub patch_omitted: bool,
    pub status: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Commit {
    pub sha: String,
    pub subject: String,
    pub committed_at: f64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Turn {
    pub id: String,
    pub label: String,
    pub started_at: f64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadDiff {
    pub hash: String,
    pub unchanged: bool,
    pub files: Vec<FilePatch>,
    pub commits: Vec<Commit>,
    pub turns: Vec<Turn>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum Scope {
    #[default]
    Branch,
    Uncommitted,
    Turn(String),
    Commit(String),
}

impl Scope {
    pub fn encode(&self) -> String {
        match self {
            Scope::Branch => "branch".into(),
            Scope::Uncommitted => "uncommitted".into(),
            Scope::Turn(id) => format!("turn:{id}"),
            Scope::Commit(sha) => format!("commit:{sha}"),
        }
    }

    pub fn label(&self) -> String {
        match self {
            Scope::Branch => "Branch changes".into(),
            Scope::Uncommitted => "Uncommitted".into(),
            Scope::Turn(id) if id == "latest" => "Last turn".into(),
            Scope::Turn(_) => "Turn".into(),
            Scope::Commit(sha) => sha.chars().take(7).collect(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileCount {
    pub file: String,
    pub additions: usize,
    pub deletions: usize,
}

pub fn count_changes(old: &str, new: &str) -> (usize, usize) {
    if old.is_empty() {
        return (new.lines().count(), 0);
    }
    let diff = TextDiff::configure().algorithm(Algorithm::Patience).diff_lines(old, new);
    diff.iter_all_changes().fold((0, 0), |(added, removed), change| match change.tag() {
        ChangeTag::Insert => (added + 1, removed),
        ChangeTag::Delete => (added, removed + 1),
        ChangeTag::Equal => (added, removed),
    })
}

pub fn changed_files(parts: &[Part]) -> Vec<FileCount> {
    let mut files: Vec<FileCount> = Vec::new();
    let mut known: HashMap<String, usize> = HashMap::new();
    for part in parts {
        let Part::Tool(call) = part else { continue };
        if call.state != ToolState::OutputAvailable {
            continue;
        }
        let Some(change) = file_change(&call.name, &call.input).filter(|change| change.complete) else { continue };
        let Some(path) = change.path else { continue };
        let (additions, deletions) = count_changes(&change.old, &change.new);
        let file = repo_path(&path);
        let index = *known.entry(file.clone()).or_insert_with(|| {
            files.push(FileCount { file, ..FileCount::default() });
            files.len() - 1
        });
        files[index].additions += additions;
        files[index].deletions += deletions;
    }
    files
}

pub fn with_workspace(mut files: Vec<FileCount>, status: Option<&GitStatus>, include_new: bool) -> Vec<FileCount> {
    for changed in status.map(|status| status.changed_files.as_slice()).unwrap_or(&[]) {
        let count = |value: Option<f64>| value.map(|value| value as usize);
        let closer = |file: &str| {
            let others = status.map(|status| status.changed_files.as_slice()).unwrap_or(&[]).iter();
            others.filter(|other| other.path.len() > changed.path.len()).any(|other| same_file(file, &other.path))
        };
        let belongs = |file: &FileCount| same_file(&file.file, &changed.path) && !closer(&file.file);
        let first = files.iter().position(belongs);
        match first {
            Some(first) => {
                let mut total = FileCount { file: changed.path.clone(), ..FileCount::default() };
                files.retain(|file| {
                    let alias = belongs(file);
                    if alias {
                        total.additions += file.additions;
                        total.deletions += file.deletions;
                    }
                    !alias
                });
                total.additions = count(changed.additions).unwrap_or(total.additions);
                total.deletions = count(changed.deletions).unwrap_or(total.deletions);
                files.insert(first, total);
            }
            None if include_new => files.push(FileCount {
                file: changed.path.clone(),
                additions: count(changed.additions).unwrap_or(0),
                deletions: count(changed.deletions).unwrap_or(0),
            }),
            None => {}
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::git::ChangedFile;
    use super::*;

    #[test]
    fn counts_added_and_removed_lines() {
        assert_eq!(count_changes("a\nb\n", "a\nc\nd\n"), (2, 1));
        assert_eq!(count_changes("", "a\nb\n"), (2, 0));
    }

    #[test]
    fn sums_edits_to_one_file_and_prefers_the_workspace_numbers() {
        let edit = |old: &str, new: &str| {
            Part::read(&json!({
                "type": "tool-edit", "toolCallId": old, "state": "output-available", "output": { "ok": true, "text": "" },
                "input": { "path": "/repo/src/a.ts", "edits": [{ "oldText": old, "newText": new }] }
            }))
            .unwrap()
        };
        let files = changed_files(&[edit("a", "b"), edit("c", "c\nd")]);
        assert_eq!(files, vec![FileCount { file: "/repo/src/a.ts".into(), additions: 3, deletions: 2 }]);
        let changed = ChangedFile { path: "src/a.ts".into(), additions: Some(5.0), deletions: None };
        let status =
            GitStatus { changed_files: vec![changed, ChangedFile { path: "b.ts".into(), ..ChangedFile::default() }], ..GitStatus::default() };
        let merged = with_workspace(files, Some(&status), false);
        assert_eq!(merged, vec![FileCount { file: "src/a.ts".into(), additions: 5, deletions: 2 }]);
    }

    #[test]
    fn one_file_named_two_ways_is_listed_once() {
        let count = |file: &str| FileCount { file: file.into(), additions: 1, deletions: 1 };
        let changed = |path: &str| ChangedFile { path: path.into(), ..ChangedFile::default() };
        let status = GitStatus { changed_files: vec![changed("a.ts"), changed("src/a.ts")], ..GitStatus::default() };
        let merged = with_workspace(vec![count("/repo/src/a.ts"), count("src/a.ts"), count("a.ts")], Some(&status), false);
        assert_eq!(merged, vec![FileCount { file: "src/a.ts".into(), additions: 2, deletions: 2 }, count("a.ts")]);
    }
}
