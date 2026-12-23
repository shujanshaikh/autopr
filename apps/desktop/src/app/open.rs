use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;
use std::sync::Arc;

use rune::TextEdit;
use rune_kit::diff::{DiffMode, DiffState, PreparedDiff};
use serde_json::Value;

use super::Desk;
use super::files::Attachment;
use crate::model::diff::{FileCount, Scope, ThreadDiff, changed_files, with_workspace};
use crate::model::git::{GitStatus, Operation, Resolution, resolve, unavailable};
use crate::model::message::{
    Block, Message, Part, PieceCache, PieceKey, Role, RunFacts, StoredMessage, arrange, format_cost, format_tokens, joined_text, merge_stored,
    run_facts,
};
use crate::model::models::Provider;
use crate::model::stream::LiveReply;
use crate::model::thread::{Approval, Run, Thread};
use crate::net::service::Task;

#[derive(Clone, Debug, PartialEq)]
pub enum LineKind {
    Room,
    Earlier,
    Prompt,
    Run { facts: RunFacts, active: bool, steps: bool, open: bool },
    Usage { text: String },
    Thought { part: usize, open: bool },
    Explore { parts: Vec<usize>, open: bool },
    Tool { part: usize, open: bool, nested: bool },
    StepText { part: usize },
    Compaction,
    Text { part: usize, lead: bool },
    File { part: usize },
    Files { files: Rc<Vec<FileCount>>, open: bool },
    Foot,
    Problem { text: String },
    Waiting { started_at: f64 },
}

#[derive(Debug)]
pub struct Line {
    pub key: String,
    pub rev: u64,
    pub message: usize,
    pub kind: LineKind,
}

struct Derived {
    stamp: u64,
    lines: Vec<Rc<Line>>,
}

#[derive(Default)]
pub struct Queued {
    pub id: String,
    pub text: String,
    pub files: Vec<Attachment>,
    pub failed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Loaded<T> {
    Waiting,
    Ready(T),
    Failed(String),
}

pub struct Changes {
    pub scope: Scope,
    pub diff: Option<ThreadDiff>,
    pub state: DiffState,
    pub loading: bool,
    pub problem: Option<String>,
    pub viewed: HashSet<String>,
    pub focus: Option<String>,
}

impl Default for Changes {
    fn default() -> Changes {
        Changes {
            scope: Scope::Branch,
            diff: None,
            state: DiffState::new(Vec::new()),
            loading: false,
            problem: None,
            viewed: HashSet::new(),
            focus: None,
        }
    }
}

pub struct ReadDiff {
    pub diff: ThreadDiff,
    pub prepared: PreparedDiff,
}

impl ReadDiff {
    pub fn read(value: Value, mode: DiffMode) -> Result<ReadDiff, serde_json::Error> {
        let diff: ThreadDiff = serde_json::from_value(value)?;
        let patch: String = diff.files.iter().filter(|file| !file.patch_omitted).map(|file| ensure_newline(&file.patch)).collect();
        let prepared = PreparedDiff::with_options(rune_kit::diff::parse(&patch), mode, false, None);
        Ok(ReadDiff { diff, prepared })
    }
}

impl Changes {
    pub fn show(&mut self, read: ReadDiff) {
        self.loading = false;
        self.problem = None;
        if !read.diff.unchanged {
            self.state = read.prepared.into_state();
            self.diff = Some(read.diff);
        }
    }
}

fn ensure_newline(patch: &str) -> String {
    if patch.ends_with('\n') { patch.to_owned() } else { format!("{patch}\n") }
}

#[derive(Default)]
pub struct Live {
    pub run_id: String,
    pub reply: LiveReply,
    pub task: Option<Task>,
    revision: u64,
}

pub struct OpenThread {
    pub id: String,
    pub thread: Option<Thread>,
    pub missing: bool,
    pub earlier: Vec<StoredMessage>,
    pub latest: Vec<StoredMessage>,
    pub latest_ready: bool,
    pub earlier_ready: bool,
    pub earlier_count: u32,
    pub earlier_done: bool,
    pub earlier_loading: bool,
    pub shown_from: Option<String>,
    pub pieces: PieceCache,
    pub asked: HashSet<PieceKey>,
    pub live: Option<Live>,
    pub messages: Vec<Message>,
    stored: Vec<Message>,
    nothing: Arc<Vec<Part>>,
    pub optimistic: Vec<Message>,
    pub starting: Option<f64>,
    pub stopping: bool,
    pub problem: Option<String>,
    pub queue: Vec<Queued>,
    pub composer: TextEdit,
    pub files: Vec<Attachment>,
    pub model: Option<(Provider, String)>,
    pub effort: Option<String>,
    pub open_steps: HashSet<String>,
    pub closed_files: HashSet<String>,
    pub tool_output: HashMap<String, Loaded<String>>,
    pub lines: Vec<Rc<Line>>,
    pub lines_rev: u64,
    pub away_from_end: bool,
    pub panel: bool,
    pub changes: Changes,
    pub git: Option<GitStatus>,
    pub git_loading: bool,
    pub changes_asked: u64,
    pub git_problem: Option<String>,
    pub git_asked_at: f64,
    pub operation: Option<Operation>,
    pub operation_hidden: Option<String>,
    pub earlier_cost: f64,
    pub tasks: Vec<Task>,
    pub earlier_task: Option<Task>,
    derived: HashMap<String, Derived>,
}

impl OpenThread {
    pub fn new(id: String) -> OpenThread {
        OpenThread {
            id,
            thread: None,
            missing: false,
            earlier: Vec::new(),
            latest: Vec::new(),
            latest_ready: false,
            earlier_ready: false,
            earlier_count: 4,
            earlier_done: false,
            earlier_loading: false,
            shown_from: None,
            pieces: PieceCache::new(),
            asked: HashSet::new(),
            live: None,
            messages: Vec::new(),
            stored: Vec::new(),
            nothing: Arc::default(),
            optimistic: Vec::new(),
            starting: None,
            stopping: false,
            problem: None,
            queue: Vec::new(),
            composer: TextEdit::new(""),
            files: Vec::new(),
            model: None,
            effort: None,
            open_steps: HashSet::new(),
            closed_files: HashSet::new(),
            tool_output: HashMap::new(),
            lines: Vec::new(),
            lines_rev: 0,
            away_from_end: false,
            panel: false,
            changes: Changes::default(),
            git: None,
            git_loading: false,
            changes_asked: 0,
            git_problem: None,
            git_asked_at: 0.0,
            operation: None,
            operation_hidden: None,
            earlier_cost: 0.0,
            tasks: Vec::new(),
            earlier_task: None,
            derived: HashMap::new(),
        }
    }

    pub fn run(&self) -> Option<&Run> {
        self.thread.as_ref()?.run.as_ref()
    }

    pub fn is_busy(&self, now: f64) -> bool {
        self.starting.is_some() || (!self.stopping && self.thread.as_ref().is_some_and(|thread| thread.is_busy(now)))
    }

    pub fn is_settling(&self, now: f64) -> bool {
        self.stopping || self.is_busy(now)
    }

    pub fn approval(&self) -> Option<&Approval> {
        self.thread.as_ref().filter(|_| !self.stopping)?.approvals.first()
    }

    pub fn status(&self) -> Option<&GitStatus> {
        self.git.as_ref().or_else(|| self.thread.as_ref()?.git_status.as_ref())
    }

    pub fn git_actions(&self) -> Resolution {
        match (self.status(), &self.git_problem) {
            (None, Some(problem)) => unavailable("Git unavailable", problem),
            (status, _) => resolve(status),
        }
    }

    pub fn cost(&self) -> f64 {
        let turn = self.messages.iter().rposition(|message| message.role == Role::User).unwrap_or(0);
        self.earlier_cost + self.messages[turn.min(self.messages.len())..].iter().filter_map(|message| run_facts(&message.metadata).cost).sum::<f64>()
    }

    pub fn title(&self) -> &str {
        self.thread.as_ref().map(|thread| thread.title.as_str()).filter(|title| !title.is_empty()).unwrap_or("New thread")
    }

    fn has_ended(&self) -> bool {
        self.starting.is_none() && self.thread.as_ref().is_some_and(|thread| thread.run.as_ref().is_none_or(|run| !run.is_active()))
    }

    fn active_message(&self) -> Option<&str> {
        if self.stopping || self.has_ended() {
            return None;
        }
        self.run()
            .and_then(|run| run.assistant_message_id.as_deref())
            .or_else(|| self.live.as_ref().filter(|live| !live.reply.finished)?.reply.message_id.as_deref())
    }

    pub fn missing_pieces(&mut self) -> Vec<PieceKey> {
        let wanted: Vec<PieceKey> = self
            .earlier
            .iter()
            .chain(&self.latest)
            .flat_map(StoredMessage::pieces)
            .filter(|key| !self.pieces.contains_key(key) && !self.asked.contains(key))
            .collect();
        self.asked.extend(wanted.iter().cloned());
        wanted
    }

    pub fn part(&self, message: usize, part: usize) -> Option<&Part> {
        self.messages.get(message)?.parts.get(part)
    }

    pub fn reply_text(&self, message: usize) -> String {
        self.messages.get(message).map(|message| joined_text(&message.parts)).unwrap_or_default()
    }

    pub fn toggle_step(&mut self, id: &str) {
        if !self.open_steps.remove(id) {
            self.open_steps.insert(id.to_owned());
        }
        self.derive();
    }

    pub fn toggle_files(&mut self, id: &str) {
        if !self.closed_files.remove(id) {
            self.closed_files.insert(id.to_owned());
        }
        self.derive();
    }

    pub fn follow_run(&mut self, run_id: &str, task: Option<Task>) {
        self.live = Some(Live { run_id: run_id.to_owned(), reply: LiveReply::default(), task, revision: 0 });
    }

    pub fn apply(&mut self, chunks: &[Value]) {
        let Some(live) = &mut self.live else { return };
        if let Some(shown) = self.messages.iter_mut().rfind(|message| live.reply.message_id.as_ref() == Some(&message.id)) {
            shown.parts = self.nothing.clone();
        }
        for chunk in chunks {
            live.reply.apply(chunk);
        }
        live.revision += 1;
        if live.reply.message_id.is_some() {
            self.starting = None;
        }
        self.merge();
    }

    pub fn take_latest(&mut self, messages: Vec<StoredMessage>) -> bool {
        let first = |messages: &[StoredMessage]| messages.first().map(|message| message.message_id.clone());
        let new_turn = !self.latest.is_empty() && first(&self.latest) != first(&messages);
        let before = std::mem::replace(&mut self.latest, messages);
        self.latest_ready = true;
        if new_turn {
            self.earlier_count += before.len() as u32;
            self.earlier.extend(before);
        }
        self.forget_delivered();
        new_turn
    }

    pub fn forget_delivered(&mut self) {
        let delivered = |id: &str| self.latest.iter().chain(&self.earlier).any(|message| message.message_id == id);
        self.queue.retain(|item| !item.failed || !delivered(&item.id));
    }

    pub fn take_earlier(&mut self, page: Vec<StoredMessage>, done: bool) {
        self.earlier_ready = true;
        self.earlier_done |= done;
        let (Some(first), Some(last)) = (page.first().map(|message| message.created_at), page.last().map(|message| message.created_at)) else {
            return;
        };
        let known = std::mem::take(&mut self.earlier).into_iter().filter(|known| !page.iter().any(|message| message.message_id == known.message_id));
        let (older, rest): (Vec<_>, Vec<_>) = known.partition(|message| message.created_at < first);
        let newer = rest.into_iter().filter(|message| message.created_at > last).collect::<Vec<_>>();
        self.earlier = older.into_iter().chain(page).chain(newer).collect();
    }

    pub fn collect(&mut self) {
        let mut stored: Vec<Message> = Vec::with_capacity(self.earlier.len() + self.latest.len());
        for source in self.earlier.iter().chain(&self.latest) {
            if stored.iter().any(|known| known.id == source.message_id) {
                continue;
            }
            let known = self.stored.iter().find(|known| known.id == source.message_id);
            let message = match (source.assemble(&self.pieces), known) {
                (Some(mut message), known) => {
                    if let Some(known) = known.filter(|known| known.parts == message.parts) {
                        message.parts = known.parts.clone();
                    }
                    message
                }
                (None, Some(known)) => known.clone(),
                (None, None) => continue,
            };
            stored.push(message);
        }
        self.stored = stored;
        self.merge();
    }

    fn merge(&mut self) {
        let mut shown = self.stored.clone();
        self.optimistic.retain(|message| !shown.iter().any(|known| known.id == message.id));
        shown.extend(self.optimistic.iter().cloned());
        let run_ended = self.has_ended();
        if let Some(live) = &self.live
            && let Some(id) = &live.reply.message_id
        {
            match shown.iter_mut().rfind(|message| message.id == *id) {
                Some(message) => {
                    if std::ptr::eq(merge_stored(&live.reply.parts, &message.parts, run_ended), live.reply.parts.as_slice()) {
                        message.parts = live.reply.parts.clone();
                    }
                    if message.metadata["run"].is_null() {
                        message.metadata = live.reply.metadata.clone();
                    }
                }
                None if !live.reply.parts.is_empty() => shown.push(Message {
                    id: id.clone(),
                    role: Role::Assistant,
                    parts: live.reply.parts.clone(),
                    metadata: live.reply.metadata.clone(),
                    created_at: f64::MAX,
                }),
                None => {}
            }
        }
        self.messages = shown;
        self.derive();
    }

    pub fn first_shown(&self) -> usize {
        let latest_turn = || self.messages.iter().rposition(|message| message.role == Role::User).unwrap_or(0);
        match &self.shown_from {
            Some(id) => self.messages.iter().position(|message| message.id == *id).unwrap_or_else(latest_turn),
            None => latest_turn(),
        }
    }

    pub fn derive(&mut self) {
        let active = self.active_message().map(str::to_owned);
        let latest_reply = self.messages.iter().rposition(|message| message.role == Role::Assistant);
        let first = self.first_shown();
        if self.shown_from.is_none() && !self.messages.is_empty() {
            self.shown_from = Some(self.messages[first].id.clone());
        }
        let mut lines = Vec::new();
        let mut derived = std::mem::take(&mut self.derived);
        if first > 0 || !self.earlier_done {
            lines.push(plain("earlier", u64::from(self.earlier_loading), LineKind::Earlier));
        } else {
            lines.push(plain("top", 0, LineKind::Room));
        }
        for (index, message) in self.messages.iter().enumerate().skip(first) {
            let is_active = active.as_deref() == Some(message.id.as_str());
            let is_latest = latest_reply == Some(index);
            let stamp = self.stamp(message, index, is_active, is_latest);
            let known = derived.remove(&message.id).filter(|known| known.stamp == stamp);
            let known = known.unwrap_or_else(|| Derived { stamp, lines: self.lines_of(message, index, is_active, is_latest) });
            lines.extend(known.lines.iter().cloned());
            self.derived.insert(message.id.clone(), known);
        }
        let problem =
            self.problem.clone().or_else(|| self.thread.as_ref().filter(|_| active.is_none() && self.starting.is_none()).and_then(Thread::issue));
        if let Some(text) = problem {
            lines.push(plain("problem", hash(&text), LineKind::Problem { text }));
        }
        let queued = self.run().is_some_and(|run| run.status == "queued" && !self.stopping);
        if active.is_none() && (self.starting.is_some() || queued) {
            let started_at = self.starting.or_else(|| self.messages.last().map(|message| message.created_at)).unwrap_or(0.0);
            lines.push(plain("waiting", 0, LineKind::Waiting { started_at }));
        }
        self.lines = lines;
        self.lines_rev += 1;
    }

    fn stamp(&self, message: &Message, index: usize, is_active: bool, is_latest: bool) -> u64 {
        let mut hasher = DefaultHasher::new();
        (index, is_active, is_latest, Arc::as_ptr(&message.parts) as usize, message.parts.len()).hash(&mut hasher);
        let live = self.live.as_ref().filter(|live| live.reply.message_id.as_ref() == Some(&message.id));
        live.map(|live| live.revision).hash(&mut hasher);
        self.closed_files.contains(&message.id).hash(&mut hasher);
        self.open_steps.contains(&message.id).hash(&mut hasher);
        message.metadata["run"].to_string().hash(&mut hasher);
        if self.open_steps.contains(&message.id) {
            let mut ids: Vec<&String> = self.open_steps.iter().filter(|id| id.starts_with(&message.id)).collect();
            ids.sort_unstable();
            ids.hash(&mut hasher);
            self.tool_output.len().hash(&mut hasher);
        }
        if is_latest {
            self.status().map(|status| status.checked_at.to_bits()).hash(&mut hasher);
        }
        hasher.finish()
    }

    fn lines_of(&self, message: &Message, index: usize, active: bool, latest: bool) -> Vec<Rc<Line>> {
        let id = message.id.as_str();
        let parts = message.parts.as_slice();
        let mut lines = Vec::new();
        let mut push = |name: String, rev: u64, kind: LineKind| {
            lines.push(Rc::new(Line { key: format!("{id}/{name}"), rev, message: index, kind }));
        };
        if message.role != Role::Assistant {
            push("prompt".into(), parts.len() as u64, LineKind::Prompt);
            return lines;
        }
        let reply = arrange(parts);
        let facts = run_facts(&message.metadata);
        let usage: Vec<String> =
            [facts.tokens.map(|tokens| format!("{} tokens", format_tokens(tokens))), facts.cost.map(format_cost)].into_iter().flatten().collect();
        let has_details = !reply.steps.is_empty() || !usage.is_empty();
        let open = has_details && self.open_steps.contains(id);
        if active || facts.seconds.is_some() || has_details {
            let kind = LineKind::Run { facts, active, steps: has_details, open };
            push("run".into(), hash(&(active, open, has_details, facts.seconds.map(f64::to_bits))), kind);
        }
        if open {
            if !usage.is_empty() {
                let text = usage.join(" · ");
                push("usage".into(), hash(&text), LineKind::Usage { text });
            }
            for block in &reply.steps {
                self.push_step(id, parts, block, &mut push);
            }
        }
        for block in &reply.main {
            match block {
                Block::Text { index: part } => push(
                    format!("text-{part}"),
                    part_rev(&parts[*part]) ^ u64::from(open),
                    LineKind::Text { part: *part, lead: open && Some(block) == reply.main.first() },
                ),
                Block::File { index: part } => push(format!("file-{part}"), 0, LineKind::File { part: *part }),
                _ => {}
            }
        }
        if !active {
            let files = with_workspace(changed_files(parts), self.status().filter(|_| latest), latest);
            if !files.is_empty() {
                let open = !self.closed_files.contains(id);
                let rev = files.iter().fold(u64::from(open), |rev, file| hash(&(rev, &file.file, file.additions, file.deletions)));
                push("files".into(), rev, LineKind::Files { files: Rc::new(files), open });
            }
            push("foot".into(), 0, LineKind::Foot);
        }
        lines
    }

    fn push_step(&self, id: &str, parts: &[Part], block: &Block, push: &mut impl FnMut(String, u64, LineKind)) {
        let is_open = |name: &str| self.open_steps.contains(&format!("{id}/{name}"));
        match block {
            Block::Text { index } => push(format!("note-{index}"), part_rev(&parts[*index]), LineKind::StepText { part: *index }),
            Block::Compaction { index } => push(format!("compact-{index}"), 0, LineKind::Compaction),
            Block::File { .. } => {}
            Block::Reasoning { index } => {
                let name = format!("thought-{index}");
                let streaming = matches!(&parts[*index], Part::Reasoning { streaming: true, .. });
                let open = streaming || is_open(&name);
                push(name, hash(&(open, part_rev(&parts[*index]))), LineKind::Thought { part: *index, open });
            }
            Block::Tool { index } => self.push_tool(id, parts, *index, false, push),
            Block::Explore { indexes } if indexes.len() == 1 => self.push_tool(id, parts, indexes[0], false, push),
            Block::Explore { indexes } => {
                let name = format!("explore-{}", indexes[0]);
                let open = !is_open(&name);
                let rev = indexes.iter().fold(u64::from(open), |rev, index| hash(&(rev, part_rev(&parts[*index]))));
                push(name, rev, LineKind::Explore { parts: indexes.clone(), open });
                if open {
                    for index in indexes {
                        self.push_tool(id, parts, *index, true, push);
                    }
                }
            }
        }
    }

    fn push_tool(&self, id: &str, parts: &[Part], index: usize, nested: bool, push: &mut impl FnMut(String, u64, LineKind)) {
        let name = format!("tool-{index}");
        let open = self.open_steps.contains(&format!("{id}/{name}"));
        let output = match &parts[index] {
            Part::Tool(call) => self.tool_output.get(&call.id).map(|output| match output {
                Loaded::Waiting => 1,
                Loaded::Ready(_) => 2,
                Loaded::Failed(_) => 3,
            }),
            _ => None,
        };
        push(name, hash(&(open, nested, output, part_rev(&parts[index]))), LineKind::Tool { part: index, open, nested });
    }

    pub fn next_queued(&mut self) -> Option<Queued> {
        let ready = self.queue.first().is_some_and(|next| !next.failed);
        ready.then(|| self.queue.remove(0))
    }
}

fn plain(key: &str, rev: u64, kind: LineKind) -> Rc<Line> {
    Rc::new(Line { key: key.to_owned(), rev, message: usize::MAX, kind })
}

fn hash(value: &impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

fn part_rev(part: &Part) -> u64 {
    match part {
        Part::Text { text, streaming } | Part::Reasoning { text, streaming } => hash(&(text.len(), streaming)),
        Part::Tool(call) => hash(&(call.state as u8, call.preliminary, call.raw_input.len(), call.output.is_some(), call.error.as_deref())),
        _ => 0,
    }
}

impl Desk {
    pub fn current(&self) -> Option<&OpenThread> {
        self.open.get(self.current_id()?)
    }

    pub fn current_mut(&mut self) -> Option<&mut OpenThread> {
        let id = self.current_id()?.to_owned();
        self.open.get_mut(&id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::git::GitAction;
    use serde_json::json;

    fn stored(id: &str, role: &str, parts: Value) -> StoredMessage {
        serde_json::from_value(json!({ "messageId": id, "role": role, "parts": parts, "createdAt": 1.0 })).unwrap()
    }

    fn keys(open: &OpenThread) -> Vec<&str> {
        open.lines.iter().map(|line| line.key.as_str()).collect()
    }

    fn sample() -> OpenThread {
        let mut open = OpenThread::new("t".into());
        open.earlier = vec![stored("u0", "user", json!([{ "type": "text", "text": "Before" }]))];
        open.latest = vec![
            stored("u1", "user", json!([{ "type": "text", "text": "Hi" }])),
            stored(
                "a1",
                "assistant",
                json!([
                    { "type": "tool-bash", "toolCallId": "c", "state": "output-available", "input": { "command": "ls" }, "output": "x" },
                    { "type": "text", "text": "Done", "state": "done" },
                ]),
            ),
        ];
        open.earlier_done = true;
        open.collect();
        open
    }

    #[test]
    fn opens_on_the_latest_turn_with_steps_folded() {
        let mut open = sample();
        assert_eq!(keys(&open), ["earlier", "u1/prompt", "a1/run", "a1/text-1", "a1/foot"]);
        open.toggle_step("a1");
        assert_eq!(keys(&open), ["earlier", "u1/prompt", "a1/run", "a1/tool-0", "a1/text-1", "a1/foot"]);
        open.shown_from = Some("u0".into());
        open.derive();
        assert_eq!(keys(&open)[..2], ["top", "u0/prompt"]);
    }

    #[test]
    fn reuses_the_lines_of_messages_that_did_not_change() {
        let mut open = sample();
        let before = open.lines.clone();
        open.derive();
        assert!(before.iter().zip(&open.lines).skip(1).all(|(a, b)| Rc::ptr_eq(a, b)));
    }

    #[test]
    fn streams_a_reply_the_server_has_not_stored() {
        let mut open = sample();
        open.optimistic.push(Message {
            id: "u2".into(),
            role: Role::User,
            parts: Arc::new(vec![Part::Text { text: "More".into(), streaming: false }]),
            metadata: Value::Null,
            created_at: 2.0,
        });
        open.starting = Some(2.0);
        open.collect();
        assert_eq!(keys(&open).last(), Some(&"waiting"));
        open.follow_run("r", None);
        open.apply(&[
            json!({ "type": "start", "messageId": "a2" }),
            json!({ "type": "text-start", "id": "1" }),
            json!({ "type": "text-delta", "id": "1", "delta": "Hel" }),
        ]);
        open.collect();
        assert_eq!(keys(&open)[keys(&open).len() - 2..], ["a2/run", "a2/text-0"]);
        let rev = open.lines.last().unwrap().rev;
        open.apply(&[json!({ "type": "text-delta", "id": "1", "delta": "lo" })]);
        open.collect();
        assert_ne!(open.lines.last().unwrap().rev, rev);
    }

    #[test]
    fn a_failed_git_check_says_why() {
        let mut open = OpenThread::new("t".into());
        assert_eq!(open.git_actions().primary_label, "Checking Git…");
        open.git_problem = Some("The machine is asleep.".into());
        assert_eq!(open.git_actions().primary_label, "Git unavailable");
        assert_eq!(open.git_actions().reason(GitAction::Push), Some("The machine is asleep."));
    }

    #[test]
    fn a_new_turn_keeps_the_turns_before_it() {
        let turn = |at: f64| -> Vec<StoredMessage> {
            let message = |id: String, role: &str, at: f64| {
                serde_json::from_value(json!({ "messageId": id, "role": role, "parts": [{ "type": "text", "text": "x" }], "createdAt": at })).unwrap()
            };
            vec![message(format!("u{at}"), "user", at), message(format!("a{at}"), "assistant", at + 0.5)]
        };
        let shown = |open: &OpenThread| open.messages.iter().map(|message| message.id.clone()).collect::<Vec<_>>();
        let mut open = OpenThread::new("t".into());
        assert!(!open.take_latest(turn(3.0)));
        open.take_earlier([turn(1.0), turn(2.0)].concat(), true);
        assert!(!open.take_latest(turn(3.0)));
        open.queue = ["u4", "u5"].map(|id| Queued { id: id.into(), failed: true, ..Queued::default() }).into();
        assert!(open.take_latest(turn(4.0)));
        assert_eq!(open.queue.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["u5"]);
        open.collect();
        let all = ["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4"];
        assert_eq!(shown(&open), all);
        open.take_earlier([turn(2.0), turn(3.0)].concat(), false);
        open.collect();
        assert_eq!(shown(&open), all);
        assert!(open.earlier_done);
        open.take_earlier([turn(1.0), turn(2.0)].concat(), true);
        open.collect();
        assert_eq!(shown(&open), all);
    }

    #[test]
    fn a_stopped_run_is_no_longer_shown_as_working() {
        let thread = |run: Value| serde_json::from_value::<Thread>(json!({ "threadId": "t", "projectId": "p", "title": "T", "run": run })).unwrap();
        let mut open = sample();
        open.thread = Some(thread(json!({ "status": "running", "runId": "r", "assistantMessageId": "a2" })));
        open.follow_run("r", None);
        open.apply(&[json!({ "type": "start", "messageId": "a2" }), json!({ "type": "start-step" })]);
        assert_eq!(open.active_message(), Some("a2"));
        open.stopping = true;
        assert!(open.is_settling(0.0));
        open.thread = Some(thread(Value::Null));
        open.stopping = false;
        assert!(!open.is_settling(0.0));
        assert_eq!(open.active_message(), None);
    }
}
