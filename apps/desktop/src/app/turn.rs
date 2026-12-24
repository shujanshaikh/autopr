use std::sync::Arc;

use reqwest::Method;
use rune::TextEdit;
use rune::Tx;
use serde_json::{Value, json};

use super::files::{Attachment, blocked, ready_parts};
use super::open::{OpenThread, Queued};
use super::{COMPOSER, Desk, Overlay, PickerAt, Route, TRANSCRIPT, now_ms};
use crate::model::message::{Message, Part, Role};
use crate::model::models::Provider;
use crate::model::place::Place;
use crate::net::service::Patience;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Send {
    Queue,
    Interrupt,
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn prompt(id: &str, text: &str, files: &[Attachment]) -> (Message, Vec<Value>) {
    let mut parts = ready_parts(files);
    if !text.is_empty() {
        parts.push(json!({ "type": "text", "text": text }));
    }
    let message = Message {
        id: id.to_owned(),
        role: Role::User,
        parts: Arc::new(parts.iter().filter_map(Part::read).collect()),
        metadata: Value::Null,
        created_at: now_ms(),
    };
    (message, parts)
}

fn empty(edit: &mut TextEdit) {
    let focused = edit.focused;
    *edit = TextEdit::new("");
    edit.focused = focused;
}

fn put_back(item: Queued, composer: &mut TextEdit, files: &mut Vec<Attachment>) {
    let draft = composer.text.trim().to_owned();
    let focused = composer.focused;
    *composer = TextEdit::new(if draft.is_empty() { item.text } else { format!("{}\n\n{draft}", item.text) });
    composer.focused = focused;
    files.splice(0..0, item.files);
}

impl Desk {
    pub fn submit(&mut self, how: Send, tx: &mut Tx) {
        match self.route {
            Route::New => self.create_thread(tx),
            Route::Thread(_) => self.send_in_thread(how, tx),
            Route::Settings(_) => {}
        }
    }

    fn send_in_thread(&mut self, how: Send, tx: &mut Tx) {
        let now = now_ms();
        let Some(open) = self.current_mut() else { return };
        let text = open.composer.text.trim().to_owned();
        if text.is_empty() && open.files.is_empty() {
            return;
        }
        if let Some(reason) = blocked(&open.files) {
            self.say(reason, true);
            return;
        }
        let id = open.id.clone();
        if self.thread_path(&id).is_none() {
            self.say("This thread is still loading. Try again in a moment.", true);
            return;
        }
        let Some(open) = self.current_mut() else { return };
        empty(&mut open.composer);
        open.problem = None;
        let queued = Queued { id: new_id(), text, files: std::mem::take(&mut open.files), failed: false };
        if !open.is_busy(now) {
            self.start_turn(&id, queued);
            tx.scroll_to_bottom(format!("{TRANSCRIPT}-{id}"));
            return;
        }
        match how {
            Send::Queue => open.queue.push(queued),
            Send::Interrupt => {
                open.queue.insert(0, queued);
                self.stop();
            }
        }
    }

    pub fn flush_queue(&mut self, id: &str) {
        let now = now_ms();
        let Some(open) = self.open.get_mut(id) else { return };
        if open.is_busy(now) || open.thread.as_ref().is_some_and(|thread| thread.issue().is_some()) {
            return;
        }
        if let Some(next) = open.next_queued() {
            self.start_turn(id, next);
        }
    }

    pub fn send_queued(&mut self, queued: &str) {
        let now = now_ms();
        let Some(open) = self.current_mut() else { return };
        let Some(position) = open.queue.iter().position(|item| item.id == queued) else { return };
        let mut item = open.queue.remove(position);
        item.failed = false;
        let id = open.id.clone();
        if open.is_busy(now) {
            open.queue.insert(0, item);
            self.stop();
        } else {
            self.start_turn(&id, item);
        }
    }

    pub fn edit_queued(&mut self, queued: &str, tx: &mut Tx) {
        let Some(open) = self.current_mut() else { return };
        let Some(position) = open.queue.iter().position(|item| item.id == queued) else { return };
        let item = open.queue.remove(position);
        put_back(item, &mut open.composer, &mut open.files);
        tx.focus(COMPOSER, false);
    }

    pub fn discard_queued(&mut self, queued: &str) {
        if let Some(open) = self.current_mut() {
            open.queue.retain(|item| item.id != queued);
        }
    }

    pub fn start_turn(&mut self, id: &str, mut sent: Queued) {
        let Some(path) = self.thread_path(id) else { return };
        let (message, parts) = prompt(&sent.id, &sent.text, &sent.files);
        let mut body = json!({ "message": { "id": message.id, "role": "user", "parts": parts } });
        let effort = self.effort_at(PickerAt::Thread);
        if self.current_id() == Some(id)
            && let Some(model) = self.thread_model()
        {
            body["provider"] = json!(model.provider.id());
            body["model"] = json!(model.id);
            if let Some(effort) = effort {
                body["reasoningEffort"] = json!(effort);
            }
        }
        let Some(open) = self.open.get_mut(id) else { return };
        open.starting = Some(now_ms());
        open.problem = None;
        open.stopping = false;
        open.live = None;
        open.optimistic.push(message);
        open.collect();
        self.load_pictures(id);
        let Some(service) = &self.service else { return };
        let key = id.to_owned();
        service.request(Patience::Slow, Method::POST, format!("{path}/agent"), Some(body), move |desk, started, _| {
            let Some(open) = desk.open.get_mut(&key) else { return };
            if let Err(error) = started {
                open.starting = None;
                open.optimistic.retain(|message| message.id != sent.id);
                open.problem = Some(error.message);
                sent.failed = true;
                open.queue.insert(0, sent);
                open.forget_delivered();
                if !open.queue.first().is_some_and(|item| item.failed) {
                    open.problem = None;
                }
                open.collect();
            }
        });
    }

    fn create_thread(&mut self, tx: &mut Tx) {
        let text = self.start.composer.text.trim().to_owned();
        if (text.is_empty() && self.start.files.is_empty()) || self.start.sending {
            return;
        }
        if let Some(reason) = blocked(&self.start.files) {
            self.start.problem = Some(reason.into());
            return;
        }
        let Some(project) = self.start_project().map(|project| project.project_id.clone()) else {
            return self.add_project(tx);
        };
        let place = self.start_place();
        if self.harness_for(place).is_some_and(|harness| !harness.is_connected()) {
            self.start.problem = Some("Add a model key in Settings before you start a thread.".into());
            return;
        }
        let mut args = json!({ "projectId": project, "title": "New thread", "baseBranch": self.start_branch() });
        match place {
            Place::Boat if self.start.keep_branch => args["continueOnBranch"] = json!(true),
            Place::Boat => {}
            Place::Computer => {
                args["place"] = json!(if self.start.worktree { "worktree" } else { "folder" });
                args["permissionMode"] = json!(self.start.permission.id());
            }
        }
        if let Some(model) = self.start_model() {
            args["agentProvider"] = json!(model.provider.id());
            args["agentModel"] = json!(model.id);
        }
        if let Some(effort) = self.effort_at(PickerAt::Start) {
            args["agentReasoningEffort"] = json!(effort);
        }
        let picked = self.start_model().map(|model| (model.provider, model.id.clone()));
        let effort = self.effort_at(PickerAt::Start);
        let Some(service) = &self.service else { return };
        self.start.sending = true;
        self.start.problem = None;
        empty(&mut self.start.composer);
        let first = Queued { id: new_id(), text, files: std::mem::take(&mut self.start.files), failed: false };
        service.mutate("threads:create", args, move |desk, made, tx| {
            desk.start.sending = false;
            let id = match made {
                Ok(made) => made.as_str().or_else(|| made["threadId"].as_str()).map(str::to_owned),
                Err(problem) => {
                    desk.start.problem = Some(problem);
                    None
                }
            };
            let Some(id) = id else {
                let start = &mut desk.start;
                put_back(first, &mut start.composer, &mut start.files);
                return;
            };
            desk.open_thread(&id, tx);
            let Some(open) = desk.open.get_mut(&id) else { return };
            open.model = picked;
            open.effort = effort;
            open.thread = Some(crate::model::thread::Thread {
                thread_id: id.clone(),
                project_id: project.clone(),
                title: "New thread".into(),
                ..Default::default()
            });
            let text = first.text.clone();
            desk.start_turn(&id, first);
            if text.is_empty() {
                return;
            }
            let (Some(path), Some(service)) = (desk.thread_path(&id), &desk.service) else { return };
            let body = json!({ "action": "generate_title", "message": text });
            service.request(Patience::Slow, Method::POST, path, Some(body), |_, _, _| {});
        });
        tx.focus_when_shown(COMPOSER, false);
    }

    pub fn follow_live(&mut self, id: &str) {
        let Some(path) = self.open.get(id) else { return };
        let Some(run_id) = path.run().filter(|run| run.is_active()).and_then(|run| run.run_id.clone()) else {
            if let Some(live) = self.open.get_mut(id).and_then(|open| open.live.as_mut()) {
                live.task = None;
            }
            return;
        };
        let following = path.live.as_ref().is_some_and(|live| live.run_id == run_id && (live.task.is_some() || self.service.is_none()));
        if following || path.stopping {
            return;
        }
        let Some(project) = path.thread.as_ref().map(|thread| thread.project_id.clone()) else { return };
        let task = self.service.as_ref().map(|service| {
            let (key, run) = (id.to_owned(), run_id.clone());
            service.read_run(project, id.to_owned(), run_id.clone(), move |desk, chunks, _| {
                let Some(open) = desk.open.get_mut(&key) else { return };
                if open.live.as_ref().is_some_and(|live| live.run_id == run) {
                    open.apply(&chunks);
                }
            })
        });
        if let Some(open) = self.open.get_mut(id) {
            open.follow_run(&run_id, task);
        }
        self.tick();
    }

    pub fn stop(&mut self) {
        let Some(id) = self.current_id().map(str::to_owned) else { return };
        let Some(path) = self.thread_path(&id) else { return };
        let Some(open) = self.open.get_mut(&id) else { return };
        let Some(run) = open.run().filter(|run| run.is_active()).and_then(|run| run.run_id.clone()) else { return };
        open.stopping = true;
        if let Some(live) = &mut open.live {
            live.task = None;
        }
        open.derive();
        let Some(service) = &self.service else { return };
        service.request(Patience::Normal, Method::POST, format!("{path}/agent/{run}"), None, move |desk, stopped, _| {
            if let Err(error) = stopped {
                if let Some(open) = desk.open.get_mut(&id) {
                    open.stopping = false;
                    open.derive();
                }
                desk.follow_live(&id);
                desk.say(error.message, true);
            }
        });
    }

    pub fn pick_model(&mut self, at: PickerAt, provider: Provider, model: &str) {
        match at {
            PickerAt::Start => {
                self.start.model = Some((provider, model.to_owned()));
                self.remember("model", &format!("{}:{model}", provider.id()));
            }
            PickerAt::Thread => {
                let Some(open) = self.current_mut() else { return };
                open.model = Some((provider, model.to_owned()));
                let args = json!({ "threadId": open.id, "provider": provider.id(), "model": model });
                let Some(service) = &self.service else { return };
                service.mutate("threads:setAgentModelSelection", args, |desk, saved, _| {
                    if let Err(problem) = saved {
                        desk.say(problem, true);
                    }
                });
            }
        }
    }

    pub fn pick_effort(&mut self, at: PickerAt, effort: &str) {
        match at {
            PickerAt::Start => {
                self.start.effort = Some(effort.to_owned());
                self.remember("effort", effort);
            }
            PickerAt::Thread => {
                if let Some(open) = self.current_mut() {
                    open.effort = Some(effort.to_owned());
                }
            }
        }
    }

    pub fn toggle_favorite(&mut self, key: &str) {
        let favorite = !self.favorites.iter().any(|known| known == key);
        if favorite {
            self.favorites.push(key.to_owned());
        } else {
            self.favorites.retain(|known| known != key);
        }
        if !self.is_signed_in() {
            return self.keep_settings();
        }
        let Some(service) = &self.service else { return };
        service.mutate("userSettings:setFavoriteModel", json!({ "modelKey": key, "favorite": favorite }), |_, _, _| {});
    }

    pub fn fork(&mut self, message: usize) {
        let Some(open) = self.current() else { return };
        let Some(message) = open.messages.get(message) else { return };
        let args = json!({ "threadId": open.id, "messageId": message.id });
        let Some(service) = &self.service else { return };
        service.mutate("threads:fork", args, |desk, made, tx| match made {
            Ok(made) => {
                if let Some(id) = made.as_str() {
                    desk.open_thread(id, tx);
                }
            }
            Err(problem) => desk.say(problem, true),
        });
    }

    pub fn show_models(&mut self, at: PickerAt) {
        self.show(Overlay::Models(at));
        let current = self.model_at(at).map(|model| model.key());
        if let Some(harness) = self.harness_for(self.place_at(at)) {
            self.picked = harness.options.iter().position(|option| Some(option.key()) == current).unwrap_or(0);
        }
    }

    pub fn composer_mut(&mut self) -> &mut TextEdit {
        let id = self.current_id().map(str::to_owned);
        match id.and_then(|id| self.open.get_mut(&id)) {
            Some(OpenThread { composer, .. }) => composer,
            None => &mut self.start.composer,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_that_could_not_start_goes_back_before_the_draft() {
        let mut composer = TextEdit::new("typed since");
        put_back(Queued { text: "Hello".into(), ..Queued::default() }, &mut composer, &mut Vec::new());
        assert_eq!(composer.text, "Hello\n\ntyped since");
    }

    #[test]
    fn sending_a_message_keeps_the_composer_focused() {
        let mut edit = TextEdit::new("Hello");
        edit.focused = true;
        empty(&mut edit);
        assert!(edit.text.is_empty() && edit.focused);
    }
}
