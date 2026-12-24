use reqwest::{Method, StatusCode};
use rune::TextEdit;
use rune::Tx;
use rune_kit::diff::DiffMode;
use serde_json::{Value, json};

use super::open::{Changes, ReadDiff};
use super::{Branches, Desk, Overlay, now_ms};
use crate::model::diff::{Scope, ThreadDiff};
use crate::model::git::{GitAction, GitStatus, Operation};
use crate::model::place::{Permission, Place};
use crate::net::http::ApiError;
use crate::net::service::Patience;

const GIT_CHECK_EVERY: f64 = 15_000.0;

impl Desk {
    pub fn recheck_git(&mut self, id: &str) {
        if let Some(open) = self.open.get_mut(id) {
            open.git_asked_at = 0.0;
        }
        self.refresh_git(id);
    }

    pub fn refresh_git(&mut self, id: &str) {
        let Some(path) = self.thread_path(id) else { return };
        let now = now_ms();
        let Some(open) = self.open.get_mut(id) else { return };
        if open.git_loading || now - open.git_asked_at < GIT_CHECK_EVERY && open.git.is_some() {
            return;
        }
        let Some(service) = &self.service else { return };
        open.git_loading = true;
        open.git_asked_at = now;
        let key = id.to_owned();
        service.request(Patience::Slow, Method::GET, format!("{path}?gitStatus=1"), None, move |desk, status, _| {
            let Some(open) = desk.open.get_mut(&key) else { return };
            open.git_loading = false;
            let read = |mut status: Value| {
                serde_json::from_value::<GitStatus>(status["status"].take()).map_err(|_| "Could not refresh Git status.".to_owned())
            };
            match status.map_err(|error| error.message).and_then(read) {
                Ok(status) => {
                    open.git = Some(status);
                    open.git_problem = None;
                }
                Err(problem) => open.git_problem = Some(problem),
            }
            open.derive();
        });
    }

    pub fn toggle_panel(&mut self) {
        let Some(open) = self.current_mut() else { return };
        open.panel = !open.panel;
        let id = open.id.clone();
        if open.panel {
            self.load_changes(&id);
        }
    }

    pub fn show_file(&mut self, file: &str, tx: &mut Tx) {
        let Some(open) = self.current_mut() else { return };
        open.panel = true;
        open.changes.focus = Some(file.to_owned());
        let id = open.id.clone();
        if open.changes.diff.is_none() {
            self.load_changes(&id);
        } else {
            self.reveal_file(&id, tx);
        }
    }

    pub fn reveal_file(&mut self, id: &str, tx: &mut Tx) {
        let Some(open) = self.open.get_mut(id) else { return };
        let Some(file) = open.changes.focus.take() else { return };
        crate::ui::changes::reveal(&mut open.changes, &file, tx);
    }

    pub fn pick_scope(&mut self, scope: Scope) {
        self.close_overlay();
        let Some(open) = self.current_mut() else { return };
        if open.changes.scope == scope {
            return;
        }
        let turns = open.changes.diff.take().map(|diff| (diff.commits, diff.turns)).unwrap_or_default();
        open.changes = Changes { scope, ..Changes::default() };
        open.changes.diff = Some(ThreadDiff { commits: turns.0, turns: turns.1, ..ThreadDiff::default() });
        let id = open.id.clone();
        self.load_changes(&id);
    }

    pub fn refresh_changes(&mut self, id: &str) {
        if self.open.get(id).is_some_and(|open| open.panel) {
            self.load_changes(id);
        }
    }

    pub fn load_changes(&mut self, id: &str) {
        let Some(path) = self.thread_path(id) else { return };
        let Some(open) = self.open.get_mut(id) else { return };
        let Some(service) = &self.service else { return };
        let scope = open.changes.scope.clone();
        let since = open.changes.diff.as_ref().map(|diff| diff.hash.clone()).filter(|hash| !hash.is_empty());
        open.changes.loading = true;
        open.changes_asked += 1;
        let asked = open.changes_asked;
        let mut url = format!("{path}?branchDiff=1&scope={}", scope.encode());
        if let Some(since) = since {
            url.push_str("&since=");
            url.push_str(&since);
        }
        let key = id.to_owned();
        let mode = if self.look.split { DiffMode::Split } else { DiffMode::Unified };
        let read = move |answer: Result<Value, ApiError>| match answer {
            Ok(value) => ReadDiff::read(value, mode).map_err(|_| "Autopr sent changes this version cannot read.".to_owned()),
            Err(error) if error.status == Some(StatusCode::CONFLICT) => Err("This thread's machine is asleep. Send a message to wake it.".into()),
            Err(error) => Err(error.message),
        };
        service.fetch(url, read, move |desk, diff, tx| {
            let Some(open) = desk.open.get_mut(&key).filter(|open| open.changes_asked == asked) else { return };
            match diff {
                Ok(diff) => {
                    open.changes.show(diff);
                    open.changes.state.set_mode(if desk.look.split { DiffMode::Split } else { DiffMode::Unified });
                    desk.reveal_file(&key, tx);
                }
                Err(problem) => {
                    open.changes.loading = false;
                    open.changes.problem = Some(problem);
                }
            }
        });
    }

    pub fn git_action(&mut self, action: GitAction, tx: &mut Tx) {
        self.close_overlay();
        if action == GitAction::ViewPr {
            let url = self.current().and_then(|open| {
                let known = open.status().and_then(|status| status.pull_request.as_ref()).map(|pull_request| pull_request.url.clone());
                known.or_else(|| open.thread.as_ref()?.pull_request.as_ref().map(|pull_request| pull_request.url.clone()))
            });
            if url.is_some_and(|url| tx.open_url(&url).is_err()) {
                self.say("Could not open the browser.", true);
            }
            return;
        }
        if action.asks_for_message() {
            self.show(Overlay::Commit { action });
            self.entry = TextEdit::new("");
            return;
        }
        self.run_git(action, None, None);
    }

    pub fn run_git(&mut self, action: GitAction, message: Option<String>, resumed: Option<String>) {
        self.close_overlay();
        let Some(id) = self.current_id().map(str::to_owned) else { return };
        let Some(path) = self.thread_path(&id) else { return };
        let Some(open) = self.open.get_mut(&id) else { return };
        if open.operation.as_ref().is_some_and(Operation::running) {
            return;
        }
        let operation_id = resumed.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        open.operation = Some(Operation {
            operation_id: operation_id.clone(),
            requested_action: action.id().into(),
            status: "running".into(),
            commit_message: message.clone(),
            branch: open.status().and_then(|status| status.current_branch.clone()),
            ..Operation::default()
        });
        open.operation_hidden = None;
        let mut body = json!({ "action": action.id(), "operationId": operation_id });
        if let Some(message) = message.filter(|message| !message.trim().is_empty()) {
            body["commitMessage"] = json!(message.trim());
        }
        let Some(service) = &self.service else { return };
        service.request(Patience::Slow, Method::POST, path, Some(body), move |desk, done, _| {
            let Some(open) = desk.open.get_mut(&id) else { return };
            open.git_asked_at = 0.0;
            open.git = None;
            if let Some(operation) = open.operation.as_mut().filter(|operation| operation.operation_id == operation_id) {
                match done {
                    Ok(result) => {
                        if operation.running() && result["status"] != "running" {
                            operation.status = "succeeded".into();
                        }
                        operation.pull_request_url = result["url"].as_str().map(str::to_owned).or(operation.pull_request_url.take());
                        operation.pull_request_number = result["number"].as_f64().or(operation.pull_request_number);
                    }
                    Err(_) if !operation.running() => {}
                    Err(error) => {
                        operation.status = "failed".into();
                        operation.failure = Some(crate::model::git::Failure { message: error.message, retryable: true });
                    }
                }
            }
            desk.refresh_git(&id);
            desk.refresh_changes(&id);
        });
    }

    pub fn operation_changed(&mut self, id: &str, operation: Option<Operation>, _: &mut Tx) {
        let Some(open) = self.open.get_mut(id) else { return };
        let first = open.operation.is_none();
        let finished = open.operation.as_ref().is_some_and(Operation::running) && operation.as_ref().is_some_and(|operation| !operation.running());
        if first && let Some(operation) = operation.as_ref().filter(|operation| !operation.running()) {
            open.operation_hidden = Some(operation.operation_id.clone());
        }
        let keeps_local = open.operation.as_ref().is_some_and(Operation::running)
            && operation.as_ref().map(|operation| &operation.operation_id) != open.operation.as_ref().map(|operation| &operation.operation_id);
        if keeps_local {
            return;
        }
        open.operation = operation;
        if finished {
            open.git_asked_at = 0.0;
            open.git = None;
            self.refresh_git(id);
        }
    }

    pub fn hide_operation(&mut self) {
        if let Some(open) = self.current_mut() {
            open.operation_hidden = open.operation.as_ref().map(|operation| operation.operation_id.clone());
        }
    }

    pub fn pick_project(&mut self, id: &str) {
        self.close_overlay();
        let place = Place::of(id);
        self.pick_place(place);
        let (chosen, key) = match place {
            Place::Boat => (&mut self.start.project, "project"),
            Place::Computer => (&mut self.start.folder, "folder"),
        };
        if chosen.as_deref() != Some(id) {
            *chosen = Some(id.to_owned());
            self.start.branch = None;
            self.start.keep_branch = false;
        }
        self.start.problem = None;
        self.remember(key, id);
        self.load_branches();
        let Some(service) = &self.service else { return };
        service.mutate("projects:markOpened", json!({ "projectId": id }), |_, _, _| {});
    }

    pub fn show_branches(&mut self) {
        self.show(Overlay::Branches);
        let Some(project) = self.start_project() else { return };
        if project.place() == Place::Computer {
            return self.load_branches();
        }
        let (id, repository) = (project.project_id.clone(), project.repo_full_name.clone());
        let known = self.start.branches.entry(id.clone()).or_default();
        if known.loading {
            return;
        }
        known.loading = true;
        known.problem = None;
        let Some(service) = &self.service else { return };
        let path = format!("/api/github/repositories/{repository}/branches");
        service.request(Patience::Slow, Method::GET, path, None, move |desk, listed, _| {
            let known = match listed {
                Ok(listed) => {
                    let branches = listed["branches"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let names = branches.iter().filter_map(|branch| branch["name"].as_str()).map(str::to_owned).collect();
                    Branches { names, ..Branches::default() }
                }
                Err(error) => Branches { problem: Some(error.message), ..Branches::default() },
            };
            desk.start.branches.insert(id, known);
        });
    }

    pub fn load_branches(&mut self) {
        let Some(project) = self.start_project().filter(|project| project.place() == Place::Computer && project.git) else { return };
        let id = project.project_id.clone();
        let known = self.start.branches.entry(id.clone()).or_default();
        if std::mem::replace(&mut known.loading, true) {
            return;
        }
        let Some(service) = &self.service else { return };
        service.call_local("projects:branches", json!({ "projectId": id }), move |desk, listed, _| {
            let known = match listed {
                Ok(listed) => {
                    let branches = listed["branches"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let names = branches.iter().filter_map(|branch| branch["name"].as_str()).map(str::to_owned).collect();
                    Branches { names, current: listed["current"].as_str().map(str::to_owned), ..Branches::default() }
                }
                Err(problem) => Branches { problem: Some(problem), ..Branches::default() },
            };
            desk.start.branches.insert(id, known);
        });
    }

    pub fn pick_worktree(&mut self, worktree: bool) {
        self.start.worktree = worktree;
        self.remember("worktree", if worktree { "1" } else { "" });
        self.load_branches();
    }

    pub fn pick_permission(&mut self, at: super::PickerAt, mode: Permission) {
        self.close_overlay();
        let open = match at {
            super::PickerAt::Start => {
                self.start.permission = mode;
                return self.remember("permission", mode.id());
            }
            super::PickerAt::Thread => self.current_mut(),
        };
        let Some(open) = open else { return };
        let args = json!({ "threadId": open.id, "permissionMode": mode.id() });
        if let Some(thread) = &mut open.thread {
            thread.permission_mode = Some(mode.id().into());
        }
        let Some(service) = &self.service else { return };
        service.mutate("threads:setPermissionMode", args, |desk, saved, _| {
            if let Err(problem) = saved {
                desk.say(problem, true);
            }
        });
    }

    pub fn answer(&mut self, approval: &str, answer: &'static str) {
        let Some(open) = self.current_mut() else { return };
        let args = json!({ "threadId": open.id, "id": approval, "answer": answer });
        if let Some(thread) = &mut open.thread {
            thread.approvals.retain(|waiting| waiting.id != approval);
        }
        let Some(service) = &self.service else { return };
        service.mutate("approvals:answer", args, |desk, done, _| {
            if let Err(problem) = done {
                desk.say(problem, true);
            }
        });
    }

    pub fn pick_branch(&mut self, branch: &str) {
        self.close_overlay();
        self.start.branch = Some(branch.to_owned());
    }
}
