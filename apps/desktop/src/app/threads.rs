use reqwest::Method;
use rune::TextEdit;
use rune::Tx;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::open::OpenThread;
use super::{COMPOSER, Desk, Overlay, Route, now_ms};
use crate::model::git::Operation;
use crate::model::message::{Part, PieceKey, StoredMessage};
use crate::model::place::Place;
use crate::model::thread::{Activity, Thread, ThreadRow, settled_before};
use crate::native;
use crate::net::convex::Outcome;
use crate::net::service::Patience;

const WARM_THREADS: usize = 8;
const PIECES_AT_ONCE: usize = 8;

fn read<T: DeserializeOwned>(outcome: Outcome) -> Result<T, String> {
    outcome.and_then(|value| serde_json::from_value(value).map_err(|error| error.to_string()))
}

fn read_page<T: DeserializeOwned>(outcome: Outcome) -> Result<(Vec<T>, bool), String> {
    let mut value = outcome?;
    let done = value["isDone"] == true;
    let page = serde_json::from_value(value["page"].take()).map_err(|error| error.to_string())?;
    Ok((page, done))
}

fn read_pieces(outcome: Outcome) -> Vec<(PieceKey, std::sync::Arc<Vec<Part>>)> {
    let Ok(Value::Array(pieces)) = outcome else { return Vec::new() };
    let read = |piece: &Value| {
        if piece["unavailable"] == true {
            return None;
        }
        let key = (piece["messageId"].as_str()?.to_owned(), piece["piece"].as_str()?.to_owned());
        Some((key, std::sync::Arc::new(Part::read_all(&piece["parts"]))))
    };
    pieces.iter().filter_map(read).collect()
}

impl Desk {
    pub fn follow_sidebar(&mut self, place: Place) {
        let Some(service) = &self.service else { return };
        let args = json!({ "settledBefore": settled_before(now_ms()) });
        let recent = service.follow_in(place, "threads:listForSidebar", args, read, move |desk, rows: Result<Vec<ThreadRow>, String>, tx| {
            let Ok(rows) = rows else { return };
            desk.now = now_ms();
            desk.notice_finished(place, &rows);
            let listed = desk.sidebar.listed(place);
            listed.recent = rows;
            listed.ready = true;
            desk.arrange_sidebar();
            desk.mark_seen(tx);
        });
        match place {
            Place::Boat => self.tasks.push(recent),
            Place::Computer => self.computer_tasks.push(recent),
        }
        self.sidebar.listed(place).followed = true;
        self.follow_settled(place);
    }

    fn follow_settled(&mut self, place: Place) {
        let Some(service) = &self.service else { return };
        let args = json!({
            "settledBefore": settled_before(now_ms()),
            "paginationOpts": { "numItems": self.sidebar.settled_shown.max(10), "cursor": null },
        });
        let apply = move |desk: &mut Desk, page: Result<(Vec<ThreadRow>, bool), String>, _: &mut Tx| {
            let Ok((rows, done)) = page else { return };
            let listed = desk.sidebar.listed(place);
            listed.settled = rows;
            listed.settled_done = done;
            desk.arrange_sidebar();
        };
        let task = service.follow_in(place, "threads:listSettledForSidebar", args, read_page, apply);
        self.sidebar.listed(place).settled_task = Some(task);
    }

    pub fn show_more_settled(&mut self) {
        self.sidebar.settled_shown += 25;
        for place in Place::ALL {
            if self.sidebar.listed(place).followed {
                self.follow_settled(place);
            }
        }
    }

    pub fn search_threads(&mut self) {
        self.picked = 0;
        let search = self.search.text.trim().to_owned();
        for place in Place::ALL {
            let listed = self.sidebar.listed(place);
            listed.search_task = None;
            listed.found.clear();
            let Some(service) = self.service.as_ref().filter(|_| listed.followed && search.chars().count() >= 2) else { continue };
            let apply = move |desk: &mut Desk, rows: Result<Vec<ThreadRow>, String>, _: &mut Tx| {
                if let Ok(rows) = rows {
                    desk.sidebar.listed(place).found = rows;
                }
            };
            listed.search_task = Some(service.follow_in(place, "threads:searchForSidebar", json!({ "search": search }), read, apply));
        }
    }

    fn notice_finished(&mut self, place: Place, rows: &[ThreadRow]) {
        let listed = self.sidebar.listed(place);
        if !listed.ready || !self.look.notify {
            return;
        }
        let known = std::mem::take(&mut listed.recent);
        for row in rows {
            let was_working = known.iter().any(|known| known.thread_id == row.thread_id && known.activity == Activity::Working);
            let watching = self.focused && self.current_id() == Some(row.thread_id.as_str());
            if !was_working || row.activity == Activity::Working || watching {
                continue;
            }
            let body = match row.activity {
                Activity::Failed => "The last run failed.",
                Activity::NeedsYou if place == Place::Computer => "The agent is waiting for your permission.",
                Activity::NeedsYou => "This thread needs you.",
                Activity::Waiting => continue,
                _ => "The agent finished.",
            };
            native::notify(&row.thread_id, &row.title, body);
        }
    }

    pub fn open_thread(&mut self, id: &str, tx: &mut Tx) {
        self.close_overlay();
        self.keep_draft();
        self.route = Route::Thread(id.to_owned());
        if !self.tabs.iter().any(|tab| tab == id) {
            self.tabs.push(id.to_owned());
            self.save_tabs();
        }
        self.recency.retain(|known| known != id);
        self.recency.push(id.to_owned());
        if !self.open.contains_key(id) {
            self.load_thread(id);
        }
        while self.open.len() > WARM_THREADS {
            let Some(position) = self.recency.iter().position(|known| known != id && self.open.get(known).is_none_or(can_cool)) else { break };
            let oldest = self.recency.remove(position);
            self.open.remove(&oldest);
        }
        tx.set_title(self.title_of(id));
        tx.focus_when_shown(COMPOSER, false);
        tx.scroll_into_view(format!("tab-{id}"));
        self.mark_seen(tx);
        self.refresh_git(id);
    }

    pub fn load_thread(&mut self, id: &str) {
        let mut open = OpenThread::new(id.to_owned());
        if let Some(service) = &self.service {
            let args = json!({ "threadId": id });
            let key = id.to_owned();
            let thread = service.follow("threads:get", args.clone(), read, move |desk, thread: Result<Option<Thread>, String>, tx| {
                desk.thread_changed(&key, thread, tx);
            });
            let key = id.to_owned();
            let latest =
                service.follow("messages:listLatestTurn", args.clone(), read, move |desk, messages: Result<Vec<StoredMessage>, String>, _| {
                    let (Some(open), Ok(messages)) = (desk.open.get_mut(&key), messages) else { return };
                    let new_turn = open.take_latest(messages);
                    desk.messages_changed(&key);
                    if new_turn {
                        desk.follow_earlier(&key);
                    }
                });
            let key = id.to_owned();
            let operation =
                service.follow("threads:getLatestGitOperation", args.clone(), read, move |desk, operation: Result<Option<Operation>, String>, tx| {
                    if let Ok(operation) = operation {
                        desk.operation_changed(&key, operation, tx);
                    }
                });
            let key = id.to_owned();
            let cost = service.follow(
                "messages:earlierTurnsCost",
                args,
                |outcome| outcome,
                move |desk, cost, _| {
                    if let (Some(open), Ok(cost)) = (desk.open.get_mut(&key), cost) {
                        open.earlier_cost = cost["total"].as_f64().unwrap_or_default();
                    }
                },
            );
            open.tasks = vec![thread, latest, operation, cost];
        }
        self.open.insert(id.to_owned(), open);
        self.follow_earlier(id);
    }

    fn follow_earlier(&mut self, id: &str) {
        let (Some(service), Some(open)) = (&self.service, self.open.get_mut(id)) else { return };
        open.earlier_loading = true;
        let count = open.earlier_count;
        let args = json!({ "threadId": id, "paginationOpts": { "numItems": count, "cursor": null } });
        let key = id.to_owned();
        open.earlier_task =
            Some(service.follow("messages:pageEarlierTurns", args, read_page, move |desk, page: Result<(Vec<StoredMessage>, bool), String>, _| {
                let Some(open) = desk.open.get_mut(&key) else { return };
                open.earlier_loading = false;
                if let Ok((mut messages, done)) = page {
                    messages.reverse();
                    open.take_earlier(messages, done);
                }
                desk.messages_changed(&key);
            }));
    }

    pub fn show_earlier(&mut self) {
        let Some(open) = self.current_mut() else { return };
        let first = open.first_shown();
        if first > 0 {
            open.shown_from = open.messages.get(first.saturating_sub(4)).map(|message| message.id.clone());
            open.derive();
        }
        if first <= 4 && !open.earlier_done && !open.earlier_loading {
            open.earlier_count += 20;
            let id = open.id.clone();
            self.follow_earlier(&id);
        }
    }

    fn messages_changed(&mut self, id: &str) {
        let Some(open) = self.open.get_mut(id) else { return };
        let missing = open.missing_pieces();
        open.collect();
        self.follow_live(id);
        self.load_pictures(id);
        let Some(service) = &self.service else { return };
        for pieces in missing.chunks(PIECES_AT_ONCE) {
            let wanted: Vec<Value> = pieces.iter().map(|(message, piece)| json!({ "messageId": message, "piece": piece })).collect();
            let args = json!({ "threadId": id, "pieces": wanted, "deferToolContent": true });
            let (key, pieces) = (id.to_owned(), pieces.to_vec());
            service.act("messages:hydrateAssistantParts", args, read_pieces, move |desk, found, _| {
                let Some(open) = desk.open.get_mut(&key) else { return };
                for piece in &pieces {
                    if !found.iter().any(|(key, _)| key == piece) {
                        open.asked.remove(piece);
                    }
                }
                open.pieces.extend(found);
                open.collect();
                desk.load_pictures(&key);
            });
        }
    }

    fn thread_changed(&mut self, id: &str, thread: Result<Option<Thread>, String>, tx: &mut Tx) {
        let now = now_ms();
        let Some(open) = self.open.get_mut(id) else { return };
        let Ok(thread) = thread else { return };
        let was_busy = open.is_settling(now);
        let invalidated = |thread: &Option<Thread>| thread.as_ref().and_then(|thread| thread.git_status_invalidated_at);
        let stale_git = invalidated(&open.thread) != invalidated(&thread) && open.thread.is_some();
        open.missing = thread.is_none();
        open.thread = thread;
        if open.run().is_none_or(|run| !run.is_active()) {
            open.stopping = false;
        } else {
            open.starting = None;
        }
        let busy = open.is_settling(now);
        open.collect();
        self.follow_live(id);
        if self.current_id() == Some(id) {
            tx.set_title(self.title_of(id));
        }
        if was_busy && !busy {
            self.flush_queue(id);
        }
        if (was_busy && !busy) || stale_git {
            self.refresh_git(id);
            self.refresh_changes(id);
        }
    }

    fn mark_seen(&mut self, _: &mut Tx) {
        let Some(id) = self.current_id().map(str::to_owned) else { return };
        if !self.focused {
            return;
        }
        let Some(seen) = self.sidebar.rows_mut(&id).find_map(|row| row.unread_at.take()) else { return };
        self.arrange_sidebar();
        let Some(service) = &self.service else { return };
        service.mutate("threads:setUnread", json!({ "threadId": id, "unread": false, "seenUnreadAt": seen }), |_, _, _| {});
    }

    pub fn window_focused(&mut self, focused: bool, tx: &mut Tx) {
        self.focused = focused;
        if !focused {
            self.save_session();
        }
        if !focused || !self.is_inside() {
            return;
        }
        self.mark_seen(tx);
        self.load_branches();
        if self.github.login.is_none() || self.github.reconnect {
            self.load_github();
        }
    }

    pub fn step_thread(&mut self, by: isize, tx: &mut Tx) {
        let order = self.visible_order();
        if order.is_empty() {
            return;
        }
        let at = self.current_id().and_then(|id| order.iter().position(|known| known == id));
        let next = match at {
            Some(at) => (at as isize + by).rem_euclid(order.len() as isize) as usize,
            None if by > 0 => 0,
            None => order.len() - 1,
        };
        self.open_thread(&order[next], tx);
    }

    pub fn new_thread(&mut self, tx: &mut Tx) {
        self.close_overlay();
        self.keep_draft();
        self.route = Route::New;
        tx.scroll_into_view("tab-new");
        tx.set_title("Autopr");
        tx.focus_when_shown(COMPOSER, false);
    }

    pub fn close_tab(&mut self, id: &str, tx: &mut Tx) {
        let Some(position) = self.tabs.iter().position(|tab| tab == id) else { return };
        self.tabs.remove(position);
        self.save_tabs();
        if self.current_id() != Some(id) {
            return;
        }
        match self.tabs.get(position.min(self.tabs.len().saturating_sub(1))).cloned() {
            Some(next) => self.open_thread(&next, tx),
            None => self.new_thread(tx),
        }
    }

    pub fn save_tabs(&mut self) {
        let tabs = self.tabs.join(",");
        self.remember("tabs", &tabs);
    }

    pub fn keep_draft(&mut self) {
        let draft = self.start.composer.text.to_owned();
        self.remember("draft", &draft);
    }

    fn change_row(&mut self, id: &str, change: impl Fn(&mut ThreadRow), function: &'static str, args: Value) {
        self.close_overlay();
        for row in self.sidebar.rows_mut(id) {
            change(row);
        }
        self.arrange_sidebar();
        let Some(service) = &self.service else { return };
        service.mutate(function, args, |desk, done, _| {
            if let Err(problem) = done {
                desk.say(problem, true);
            }
        });
    }

    pub fn pin(&mut self, id: &str, pinned: bool) {
        let now = self.now;
        self.change_row(id, |row| row.pinned_at = pinned.then_some(now), "threads:setPinned", json!({ "threadId": id, "pinned": pinned }));
    }

    pub fn settle(&mut self, id: &str, settled: bool) {
        let state = if settled { "settled" } else { "active" };
        self.change_row(id, |row| row.settled_override = Some(state.into()), "threads:setSettlement", json!({ "threadId": id, "settled": settled }));
    }

    pub fn snooze(&mut self, id: &str, until: Option<f64>) {
        self.change_row(id, |row| row.snoozed_until = until, "threads:setSnoozedUntil", json!({ "threadId": id, "snoozedUntil": until }));
    }

    pub fn mark_unread(&mut self, id: &str, unread: bool) {
        let now = self.now;
        self.change_row(id, |row| row.unread_at = unread.then_some(now), "threads:setUnread", json!({ "threadId": id, "unread": unread }));
    }

    pub fn join_crew(&mut self, id: &str, pilot: &str) {
        self.change_row(
            id,
            |row| row.pilot_thread_id = Some(pilot.to_owned()),
            "pilots:addToCrew",
            json!({ "threadId": id, "pilotThreadId": pilot }),
        );
    }

    pub fn leave_crew(&mut self, id: &str) {
        self.change_row(id, |row| row.pilot_thread_id = None, "pilots:removeFromCrew", json!({ "threadId": id }));
    }

    pub fn start_rename(&mut self, id: &str) {
        let title = self.title_of(id);
        self.show(Overlay::Rename { thread: id.to_owned() });
        self.entry = TextEdit::new(title);
    }

    pub fn rename(&mut self, id: &str) {
        let title = self.entry.text.trim().to_owned();
        if title.is_empty() {
            return;
        }
        self.change_row(id, |row| row.title.clone_from(&title), "threads:updateTitle", json!({ "threadId": id, "title": title }));
    }

    pub fn regenerate_title(&mut self, id: &str) {
        self.close_overlay();
        let Some(path) = self.thread_path(id) else { return };
        let Some(service) = &self.service else { return };
        service.request(Patience::Slow, Method::POST, path, Some(json!({ "action": "regenerate_title" })), |desk, done, _| {
            if let Err(error) = done {
                desk.say(error.message, true);
            }
        });
    }

    pub fn set_autopilot(&mut self, id: &str, enabled: bool) {
        self.close_overlay();
        let Some(path) = self.thread_path(id) else { return };
        let Some(service) = &self.service else { return };
        service.request(Patience::Slow, Method::POST, path, Some(json!({ "action": "set_autopilot", "enabled": enabled })), |desk, done, _| {
            if let Err(error) = done {
                desk.say(error.message, true);
            }
        });
    }

    pub fn delete_thread(&mut self, id: &str, tx: &mut Tx) {
        self.close_overlay();
        let Some(path) = self.thread_path(id) else { return };
        let Some(service) = &self.service else { return };
        let key = id.to_owned();
        service.request(Patience::Slow, Method::DELETE, path, None, move |desk, done, _| match done {
            Ok(_) => {
                desk.open.remove(&key);
            }
            Err(error) => desk.say(error.message, true),
        });
        self.close_tab(id, tx);
        if self.current_id() == Some(id) {
            self.new_thread(tx);
        }
    }

    pub fn thread_path(&self, id: &str) -> Option<String> {
        let open = || self.open.get(id)?.thread.as_ref().map(|thread| thread.project_id.clone());
        let project = self.row(id).map(|row| row.project_id.clone()).or_else(open)?;
        Some(format!("/api/project/{project}/thread/{id}"))
    }

    pub fn load_tool_output(&mut self, message: usize, part: usize) {
        use super::open::Loaded;
        let Some(open) = self.current_mut() else { return };
        let Some(Part::Tool(call)) = open.part(message, part) else { return };
        let Some(deferred) = call.output.as_ref().map(|output| &output["deferredContent"]).filter(|deferred| deferred.is_object()) else { return };
        let (call_id, thread_id) = (call.id.clone(), open.id.clone());
        if matches!(open.tool_output.get(&call_id), Some(Loaded::Waiting | Loaded::Ready(_))) {
            return;
        }
        let mut args = json!({ "threadId": thread_id, "messageId": open.messages[message].id, "toolCallId": call_id });
        if let Some(piece) = deferred["piece"].as_str() {
            args["piece"] = json!(piece);
        }
        open.tool_output.insert(call_id.clone(), Loaded::Waiting);
        open.derive();
        let Some(service) = &self.service else { return };
        service.act(
            "messages:loadToolContent",
            args,
            |outcome| outcome,
            move |desk, content, _| {
                let Some(open) = desk.open.get_mut(&thread_id) else { return };
                let content = match content {
                    Ok(Value::String(content)) => Loaded::Ready(content),
                    Ok(_) => Loaded::Failed("This output is no longer available.".into()),
                    Err(problem) => Loaded::Failed(problem),
                };
                open.tool_output.insert(call_id, content);
                open.derive();
            },
        );
    }
}

fn can_cool(open: &OpenThread) -> bool {
    open.queue.is_empty() && open.composer.text.is_empty() && open.files.is_empty() && open.starting.is_none()
}
