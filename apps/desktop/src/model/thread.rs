use std::collections::HashMap;

use serde::Deserialize;

use super::git::GitStatus;
use super::models::Provider;
use super::place::{Permission, Place};

const HOUR: f64 = 3_600_000.0;
const DAY: f64 = 24.0 * HOUR;
const SETTLES_AFTER: f64 = 3.0 * DAY;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Activity {
    Working,
    Failed,
    NeedsYou,
    Waiting,
    #[default]
    #[serde(other)]
    Idle,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Signal {
    Checks,
    Failing,
    Ready,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
    pub status: String,
    pub run_id: Option<String>,
    pub assistant_message_id: Option<String>,
    pub expires_at: Option<f64>,
    pub stopped: bool,
}

impl Run {
    pub fn is_active(&self) -> bool {
        self.status == "running"
    }

    pub fn is_busy(&self, now: f64) -> bool {
        self.is_active() || (self.status == "queued" && self.expires_at.is_none_or(|expires| expires > now))
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Imported {
    pub state: String,
    pub draft: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LinkedPr {
    pub number: f64,
    pub url: String,
    pub imported: Option<Imported>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Pilot {
    pub face: String,
    pub archived_at: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadRow {
    pub thread_id: String,
    pub project_id: String,
    pub title: String,
    pub created_at: f64,
    pub updated_at: f64,
    pub run: Option<Run>,
    pub activity: Activity,
    pub pull_request_signal: Option<Signal>,
    pub pinned_at: Option<f64>,
    pub unread_at: Option<f64>,
    pub snoozed_until: Option<f64>,
    pub settled_override: Option<String>,
    pub agent_provider: Option<String>,
    pub base_branch: Option<String>,
    pub feature_branch: Option<String>,
    pub pull_request: Option<LinkedPr>,
    pub pilot: Option<Pilot>,
    pub pilot_thread_id: Option<String>,
}

impl ThreadRow {
    pub fn is_running(&self) -> bool {
        self.run.as_ref().is_some_and(Run::is_active)
    }

    pub fn is_settled(&self, now: f64) -> bool {
        if self.is_running() {
            return false;
        }
        match self.settled_override.as_deref() {
            Some("settled") => return true,
            Some("active") => return false,
            _ => {}
        }
        let state = self.pull_request.as_ref().and_then(|pull_request| pull_request.imported.as_ref()).map(|imported| imported.state.as_str());
        matches!(state, Some("closed" | "merged")) || self.updated_at < now - SETTLES_AFTER
    }

    pub fn is_snoozed(&self, now: f64) -> bool {
        !self.is_running() && self.snoozed_until.is_some_and(|until| until > now)
    }

    pub fn place(&self) -> Place {
        Place::of(&self.thread_id)
    }

    pub fn provider(&self) -> Option<Provider> {
        self.agent_provider.as_deref().and_then(Provider::read)
    }

    fn matches(&self, search: &str) -> bool {
        search.is_empty() || self.title.to_lowercase().contains(search)
    }
}

pub fn settled_before(now: f64) -> f64 {
    ((now - SETTLES_AFTER) / HOUR).floor() * HOUR
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PilotGroup {
    pub pilot: usize,
    pub crew: Vec<usize>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shelves {
    pub pilots: Vec<PilotGroup>,
    pub pinned: Vec<usize>,
    pub active: Vec<usize>,
    pub snoozed: Vec<usize>,
    pub settled: Vec<usize>,
}

pub fn shelve(threads: &[ThreadRow], search: &str, now: f64) -> Shelves {
    let search = search.trim().to_lowercase();
    let mut crews: HashMap<&str, Vec<usize>> =
        threads.iter().filter(|thread| thread.pilot.is_some()).map(|thread| (thread.thread_id.as_str(), Vec::new())).collect();
    let mut shelves = Shelves::default();
    for (index, thread) in threads.iter().enumerate().filter(|(_, thread)| thread.pilot.is_none()) {
        if let Some(crew) = thread.pilot_thread_id.as_deref().and_then(|pilot| crews.get_mut(pilot)) {
            if !thread.is_settled(now) && thread.matches(&search) {
                crew.push(index);
            }
            continue;
        }
        if !thread.matches(&search) {
            continue;
        }
        let shelf = if thread.is_snoozed(now) {
            &mut shelves.snoozed
        } else if thread.is_settled(now) {
            &mut shelves.settled
        } else if thread.pinned_at.is_some() {
            &mut shelves.pinned
        } else {
            &mut shelves.active
        };
        shelf.push(index);
    }
    let newest = |a: &usize, b: &usize| {
        threads[*b].created_at.total_cmp(&threads[*a].created_at).then_with(|| threads[*a].thread_id.cmp(&threads[*b].thread_id))
    };
    let at = |value: Option<f64>| value.unwrap_or(0.0);
    shelves.pinned.sort_by(|a, b| at(threads[*b].pinned_at).total_cmp(&at(threads[*a].pinned_at)).then_with(|| newest(a, b)));
    shelves.active.sort_by(newest);
    shelves.snoozed.sort_by(|a, b| at(threads[*a].snoozed_until).total_cmp(&at(threads[*b].snoozed_until)));
    shelves.settled.sort_by(|a, b| threads[*b].updated_at.total_cmp(&threads[*a].updated_at));
    for (index, thread) in threads.iter().enumerate() {
        let Some(mut crew) = crews.remove(thread.thread_id.as_str()) else { continue };
        if !thread.matches(&search) && crew.is_empty() {
            continue;
        }
        crew.sort_by(|a, b| newest(b, a));
        shelves.pilots.push(PilotGroup { pilot: index, crew });
    }
    let archived = |group: &PilotGroup| threads[group.pilot].pilot.as_ref().is_some_and(|pilot| pilot.archived_at.is_some());
    shelves.pilots.sort_by(|a, b| archived(a).cmp(&archived(b)).then_with(|| newest(&a.pilot, &b.pilot)));
    shelves
}

pub fn relative_time(at: f64, now: f64) -> String {
    let minutes = ((now - at).max(0.0) / 60_000.0).floor();
    match minutes {
        minutes if minutes < 1.0 => "now".into(),
        minutes if minutes < 60.0 => format!("{minutes}m"),
        minutes if minutes < 1_440.0 => format!("{}h", (minutes / 60.0).floor()),
        minutes if minutes < 43_200.0 => format!("{}d", (minutes / 1_440.0).floor()),
        minutes => format!("{}mo", (minutes / 43_200.0).floor()),
    }
}

pub fn name_hue(name: &str) -> f32 {
    (name.encode_utf16().fold(0u32, |hash, unit| hash.wrapping_mul(31).wrapping_add(u32::from(unit))) % 360) as f32
}

pub fn initials(name: &str) -> String {
    let words: Vec<&str> = name.split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| !word.is_empty()).collect();
    let text: String = match words.as_slice() {
        [first, second, ..] => first.chars().take(1).chain(second.chars().take(1)).collect(),
        [only] => only.chars().take(2).collect(),
        [] => name.chars().take(2).collect(),
    };
    text.to_uppercase()
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentModel {
    pub provider: Option<String>,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentSettings {
    pub model: Option<AgentModel>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Project {
    pub project_id: String,
    pub repo_full_name: String,
    pub default_branch: Option<String>,
    pub updated_at: f64,
    pub last_opened_at: Option<f64>,
    pub agent_settings: Option<AgentSettings>,
    pub path: Option<String>,
    pub git: bool,
}

impl Project {
    pub fn place(&self) -> Place {
        Place::of(&self.project_id)
    }

    pub fn name(&self) -> &str {
        self.repo_full_name.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(&self.repo_full_name)
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LastRun {
    pub issue: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Autopilot {
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Thread {
    pub thread_id: String,
    pub project_id: String,
    pub title: String,
    pub run: Option<Run>,
    pub last_run: Option<LastRun>,
    pub agent_provider: Option<String>,
    pub agent_model: Option<String>,
    pub agent_reasoning_effort: Option<String>,
    pub base_branch: Option<String>,
    pub feature_branch: Option<String>,
    pub worktree_status: Option<String>,
    pub worktree_error: Option<String>,
    pub sandbox_runtime_status: Option<String>,
    pub git_status: Option<GitStatus>,
    pub git_status_invalidated_at: Option<f64>,
    pub pull_request: Option<LinkedPr>,
    pub autopilot: Option<Autopilot>,
    pub permission_mode: Option<String>,
    pub work_dir: Option<String>,
    pub worktree: bool,
    pub approvals: Vec<Approval>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Approval {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub remember: Option<String>,
}

impl Thread {
    pub fn permission(&self) -> Permission {
        self.permission_mode.as_deref().and_then(Permission::read).unwrap_or_default()
    }

    pub fn is_busy(&self, now: f64) -> bool {
        self.run.as_ref().is_some_and(|run| run.is_busy(now))
    }

    pub fn issue(&self) -> Option<String> {
        let issue = self.last_run.as_ref()?.issue.as_ref()?;
        Some(issue["message"].as_str().unwrap_or("The last run did not finish.").to_owned())
    }

    pub fn branch(&self) -> Option<&str> {
        self.feature_branch.as_deref().or(self.base_branch.as_deref())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const NOW: f64 = 1_800_000_000_000.0;

    fn thread(id: &str, created: f64) -> ThreadRow {
        ThreadRow { thread_id: id.into(), title: id.into(), created_at: created, updated_at: NOW, ..ThreadRow::default() }
    }

    #[test]
    fn shelves_threads_like_the_sidebar() {
        let threads = vec![
            thread("old", 1.0),
            thread("new", 2.0),
            ThreadRow { pinned_at: Some(1.0), ..thread("pinned", 3.0) },
            ThreadRow { snoozed_until: Some(NOW + 1.0), ..thread("snoozed", 4.0) },
            ThreadRow { updated_at: NOW - 4.0 * DAY, ..thread("quiet", 5.0) },
            ThreadRow { pilot: Some(Pilot::default()), ..thread("pilot", 6.0) },
            ThreadRow { pilot_thread_id: Some("pilot".into()), ..thread("crew", 7.0) },
        ];
        let shelves = shelve(&threads, "", NOW);
        assert_eq!(shelves.active, [1, 0]);
        assert_eq!((shelves.pinned, shelves.snoozed, shelves.settled), (vec![2], vec![3], vec![4]));
        assert_eq!(shelves.pilots, vec![PilotGroup { pilot: 5, crew: vec![6] }]);
        assert_eq!(shelve(&threads, "CREW", NOW).pilots.len(), 1);
        assert!(shelve(&threads, "nothing", NOW).pilots.is_empty());
    }

    #[test]
    fn a_running_thread_never_settles() {
        let run = Some(Run { status: "running".into(), run_id: Some("r".into()), ..Run::default() });
        let mut busy = ThreadRow { run, updated_at: 0.0, settled_override: Some("settled".into()), ..thread("busy", 1.0) };
        assert!(!busy.is_settled(NOW));
        busy.run = None;
        assert!(busy.is_settled(NOW));
    }

    #[test]
    fn reads_a_sidebar_row() {
        let row: ThreadRow = serde_json::from_value(json!({
            "threadId": "t", "projectId": "p", "title": "Fix", "createdAt": 1.0, "updatedAt": 2.0, "activity": "needs_you",
            "pullRequestSignal": "ready", "pullRequest": { "number": 4.0, "url": "u" }, "run": { "status": "queued", "assistantMessageId": "m", "expiresAt": 5.0 }
        }))
        .unwrap();
        assert_eq!((row.activity, row.pull_request_signal), (Activity::NeedsYou, Some(Signal::Ready)));
        let run = row.run.unwrap();
        assert!(!run.is_active() && run.is_busy(4.0) && !run.is_busy(6.0));
    }

    #[test]
    fn matches_the_web_labels() {
        assert_eq!(relative_time(NOW - 90_000.0, NOW), "1m");
        assert_eq!(relative_time(NOW - 26.0 * HOUR, NOW), "1d");
        assert_eq!(initials("web-app"), "WA");
        assert_eq!(initials("autopr"), "AU");
        assert_eq!(name_hue("ab"), ((97 * 31 + 98) % 360) as f32);
    }
}
