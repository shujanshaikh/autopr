use reqwest::Method;
use rune::Tx;
use serde_json::{Value, json};

use super::{Account, Account2, Boat, COMPOSER, Computer, Desk, Github, Overlay, Project, Repositories, Repository, Route, Tab};
use crate::model::models::{Harness, Provider};
use crate::model::place::Place;
use crate::net::config::REDIRECT_URI;
use crate::net::service::Patience;
use crate::net::session::{User, is_for_attempt};

fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

const INSTRUCTIONS: [&str; 2] = ["commitInstructions", "branchInstructions"];

impl Desk {
    pub fn begin(&mut self) {
        let Some(service) = &self.service else { return };
        self.account = Account::Restoring;
        if self.broken.is_some() {
            return service.after(std::time::Duration::ZERO, |desk, tx| desk.stay_signed_out(None, tx)).detach();
        }
        service.restore(|desk, user, tx| match user {
            Ok(Some(user)) => desk.enter(user, tx),
            Ok(None) => desk.stay_signed_out(None, tx),
            Err(problem) => desk.stay_signed_out(Some(problem), tx),
        });
    }

    fn stay_signed_out(&mut self, problem: Option<String>, tx: &mut Tx) {
        self.account = Account::SignedOut { problem: problem.clone() };
        if !self.offline {
            return;
        }
        if let Some(problem) = problem {
            self.say(problem, true);
        }
        if self.computer_tasks.is_empty() {
            self.enter_computer(tx);
        }
    }

    pub fn enter_computer(&mut self, tx: &mut Tx) {
        self.offline = true;
        self.remember("offline", "1");
        self.account = Account::SignedOut { problem: None };
        self.tabs.retain(|id| Place::of(id) == Place::Computer);
        self.use_computer();
        self.resume(tx);
    }

    fn resume(&mut self, tx: &mut Tx) {
        self.tick();
        match std::mem::take(&mut self.route) {
            Route::Thread(id) => self.open_thread(&id, tx),
            route => self.route = route,
        }
        if let Some(folder) = self.waiting_folder.take() {
            self.add_folder(&folder, tx);
        }
    }

    pub fn open_paths(&mut self, paths: &[std::path::PathBuf], tx: &mut Tx) {
        let Some(folder) = paths.iter().find(|path| path.is_dir()) else { return };
        if self.is_inside() {
            self.add_folder(folder, tx);
        } else {
            self.waiting_folder = Some(folder.clone());
        }
    }

    pub fn sign_in(&mut self) {
        self.close_overlay();
        if let Some(problem) = self.broken.clone() {
            self.say(problem, true);
            return;
        }
        let Some(service) = &self.service else { return };
        self.account = Account::Opening;
        service.start_sign_in(|desk, start, tx| match start {
            Ok(start) => {
                if tx.open_url(&start.url).is_ok() {
                    desk.account = Account::Waiting(start);
                } else {
                    desk.stay_signed_out(Some("Could not open the browser.".into()), tx);
                }
            }
            Err(error) => desk.stay_signed_out(Some(error.message), tx),
        });
    }

    pub fn cancel_sign_in(&mut self) {
        self.account = Account::SignedOut { problem: None };
    }

    pub fn open_link(&mut self, url: &str, tx: &mut Tx) {
        if let Some(click) = rune_notify::click_from_url(url) {
            self.open_thread(click.get("thread").unwrap_or(&click.id), tx);
        } else if url.starts_with(REDIRECT_URI) {
            if matches!(&self.account, Account::Waiting(start) if !is_for_attempt(url, &start.state)) {
                return;
            }
            let start = match std::mem::replace(&mut self.account, Account::Finishing) {
                Account::Waiting(start) => start,
                Account::SignedOut { .. } => {
                    return self.stay_signed_out(Some("That sign-in link is from an earlier attempt. Try again.".into()), tx);
                }
                other => {
                    self.account = other;
                    return;
                }
            };
            let Some(service) = &self.service else { return };
            service.finish_sign_in(url.to_owned(), start, |desk, user, tx| match user {
                Ok(user) => desk.enter(user, tx),
                Err(problem) => desk.stay_signed_out(Some(problem), tx),
            });
        } else if let Some(thread) = url.strip_prefix("autopr://thread/") {
            let id: String = thread.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect();
            if !id.is_empty() {
                self.open_thread(&id, tx);
            }
        }
    }

    fn enter(&mut self, user: User, tx: &mut Tx) {
        self.account = Account::In(user);
        let Some(service) = &self.service else { return };
        let list = |outcome: Result<Value, String>| outcome.and_then(|value| serde_json::from_value(value).map_err(|error| error.to_string()));
        let projects = service.follow("projects:list", json!({}), list, |desk, projects: Result<Vec<Project>, String>, _| {
            if let Ok(projects) = projects {
                desk.projects.retain(|project| project.place() == Place::Computer);
                desk.projects.extend(projects);
                desk.arrange_sidebar();
            }
            desk.projects_ready = true;
        });
        let settings = service.follow(
            "userSettings:get",
            json!({}),
            |outcome| outcome,
            |desk, settings, _| {
                if let Ok(settings) = settings {
                    desk.read_settings(settings);
                    desk.share_git_preferences();
                }
            },
        );
        let boat = service.follow(
            "boatAccounts:status",
            json!({}),
            |outcome| outcome,
            |desk, status, _| {
                if let Ok(status) = status {
                    desk.boat = Boat {
                        loaded: true,
                        connected: status["connected"] == true,
                        name: text(&status["login"]).or_else(|| text(&status["email"])),
                    };
                }
            },
        );
        let session = service.keep_session(|desk, tx| desk.leave(Some("You were signed out. Sign in again to continue.".into()), tx));
        self.tasks = vec![projects, settings, boat, session];
        let needs_computer = service.has_local_threads() || self.start.place == Some(Place::Computer);
        self.follow_sidebar(Place::Boat);
        self.load_harness();
        self.load_github();
        if needs_computer {
            self.use_computer();
        }
        self.resume(tx);
    }

    pub fn use_computer(&mut self) {
        let Some(service) = self.service.as_ref().filter(|_| self.computer_tasks.is_empty()) else { return };
        service.start_local();
        let list = |outcome: Result<Value, String>| outcome.and_then(|value| serde_json::from_value(value).map_err(|error| error.to_string()));
        let folders = service.follow_in(Place::Computer, "projects:list", json!({}), list, |desk, folders: Result<Vec<Project>, String>, _| {
            if let Ok(folders) = folders {
                desk.projects.retain(|project| project.place() == Place::Boat);
                desk.projects.extend(folders);
                desk.arrange_sidebar();
                desk.load_branches();
            }
            desk.folders_ready = true;
        });
        let harness = service.follow_in(
            Place::Computer,
            "harness:status",
            json!({}),
            |outcome| outcome,
            |desk, status, _| {
                if let Ok(status) = status {
                    desk.own_harness = Some(Harness::read(&status));
                }
            },
        );
        let computer = service.follow_in(
            Place::Computer,
            "computer:status",
            json!({}),
            |outcome| outcome,
            |desk, status, _| {
                desk.computer = match status {
                    Ok(status) => Computer { ready: status["ready"] == true, problem: text(&status["problem"]) },
                    Err(problem) => Computer { ready: false, problem: Some(problem) },
                };
            },
        );
        self.computer_tasks = vec![folders, harness, computer];
        self.follow_sidebar(Place::Computer);
        self.share_git_preferences();
    }

    pub fn retry_computer(&mut self) {
        self.computer = Computer::default();
        if let Some(service) = &self.service {
            service.retry_local();
        }
    }

    pub(super) fn read_settings(&mut self, settings: Value) {
        let favorites = settings["favoriteModelKeys"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        self.favorites = favorites.iter().filter_map(text).collect();
        for (index, key) in INSTRUCTIONS.into_iter().enumerate() {
            let words = settings[key].as_str().unwrap_or("");
            if self.instructions[index].text == self.preference(key, "") && self.instructions[index].text != words {
                self.instructions[index] = rune::TextEdit::new(words);
            }
        }
        self.settings = settings;
    }

    pub(super) fn keep_settings(&mut self) {
        self.settings["favoriteModelKeys"] = json!(self.favorites);
        let settings = self.settings.to_string();
        self.remember("settings", &settings);
    }

    fn share_git_preferences(&self) {
        let Some(service) = &self.service else { return };
        let known = ["commitStyle", "commitInstructions", "branchNaming", "branchInstructions"];
        let shared = known.into_iter().filter_map(|key| Some((key.to_owned(), json!(self.settings[key].as_str()?)))).collect();
        service.keep_local("preferences:set", Value::Object(shared));
    }

    pub fn choose_folder(&mut self, tx: &mut Tx) {
        self.close_overlay();
        let options = rune::FileDialogOptions::new().confirm_label("Open folder");
        tx.open_folder(options, |desk: &mut Desk, picked, tx| match picked {
            Ok(Some(path)) => desk.add_folder(&path, tx),
            Ok(None) => {}
            Err(_) => desk.say("Could not open the folder picker. Drop a folder on this window instead.", true),
        });
    }

    pub fn add_folder(&mut self, path: &std::path::Path, tx: &mut Tx) {
        self.use_computer();
        self.pick_place(Place::Computer);
        self.new_thread(tx);
        let Some(service) = &self.service else { return };
        service.call_local("projects:add", json!({ "path": path }), |desk, added, _| match added {
            Ok(added) => {
                if let Some(id) = added["projectId"].as_str() {
                    desk.pick_project(id);
                }
            }
            Err(problem) => desk.start.problem = Some(problem),
        });
    }

    pub fn remove_folder(&mut self, id: &str, tx: &mut Tx) {
        self.close_overlay();
        let threads: Vec<String> = self.sidebar.threads.iter().filter(|row| row.project_id == id).map(|row| row.thread_id.clone()).collect();
        for thread in threads {
            self.close_tab(&thread, tx);
            self.open.remove(&thread);
        }
        let Some(service) = &self.service else { return };
        service.call_local("projects:remove", json!({ "projectId": id }), |desk, removed, _| {
            if let Err(problem) = removed {
                desk.say(problem, true);
            }
        });
    }

    pub fn pick_place(&mut self, place: Place) {
        self.close_overlay();
        if place == Place::Boat && !self.is_signed_in() {
            return self.sign_in();
        }
        if place == Place::Computer {
            self.use_computer();
        }
        if self.start_place() != place {
            self.start.branch = None;
            self.start.problem = None;
        }
        self.start.place = Some(place);
        self.remember("place", place.id());
        self.load_branches();
        self.place_files();
    }

    pub fn leave(&mut self, problem: Option<String>, tx: &mut Tx) {
        let mut fresh = Desk::new(std::mem::replace(&mut self.prefs, rune::prefs::Prefs::memory()));
        fresh.service = self.service.take();
        if let Some(service) = &fresh.service {
            service.drop_replies();
        }
        fresh.start.composer = rune::TextEdit::new("");
        fresh.start.project = None;
        fresh.handle = self.handle.take();
        fresh.tray = self.tray.take();
        fresh.placement = self.placement.take();
        fresh.focused = self.focused;
        fresh.broken = self.broken.take();
        fresh.tabs.retain(|id| Place::of(id) == Place::Computer);
        *self = fresh;
        self.save_tabs();
        for key in ["project", "draft"] {
            self.remember(key, "");
        }
        tx.set_title("Autopr");
        self.stay_signed_out(problem, tx);
    }

    pub fn sign_out(&mut self) {
        let Some(service) = &self.service else { return };
        self.account = Account::Finishing;
        service.drop_replies();
        self.tasks.clear();
        self.computer_tasks.clear();
        self.open.clear();
        service.sign_out(|desk, tx| desk.leave(None, tx));
    }

    pub fn load_harness(&mut self) {
        let Some(service) = self.service.as_ref().filter(|_| self.is_signed_in()) else { return };
        service.request(Patience::Normal, Method::GET, "/api/harness/status".into(), None, |desk, status, _| match status {
            Ok(status) => desk.harness = Some(Harness::read(&status)),
            Err(error) if desk.harness.is_none() => desk.say(error.message, true),
            Err(_) => {}
        });
    }

    pub fn load_github(&mut self) {
        let Some(service) = self.service.as_ref().filter(|_| self.is_signed_in()) else { return };
        service.request(Patience::Normal, Method::GET, "/api/github/account".into(), None, |desk, account, _| {
            let Ok(account) = account else { return };
            let before = desk.github.login.is_some();
            desk.github = Github {
                loaded: true,
                login: text(&account["login"]),
                reconnect: account["status"] == "reconnect",
                install_url: text(&account["installUrl"]),
            };
            if !before && desk.github.login.is_some() && matches!(desk.overlay, Some(Overlay::AddRepository)) {
                desk.load_repositories();
            }
        });
    }

    pub fn connect(&mut self, account: Account2, tx: &mut Tx) {
        let Some(service) = &self.service else { return };
        let path = match account {
            Account2::Github => "/api/github/authorize",
            Account2::Boat => "/api/boat/connect",
        };
        let url = service.config().browser_flow(path);
        if tx.open_url(&url).is_err() {
            self.say("Could not open the browser.", true);
        }
    }

    pub fn disconnect(&mut self, account: Account2) {
        self.close_overlay();
        let Some(service) = &self.service else { return };
        match account {
            Account2::Github => {
                service.request(Patience::Normal, Method::DELETE, "/api/github/account".into(), None, |desk, done, _| match done {
                    Ok(_) => desk.load_github(),
                    Err(error) => desk.say(error.message, true),
                });
            }
            Account2::Boat => service.act(
                "boatAccounts:disconnect",
                json!({}),
                |outcome| outcome,
                |desk, done, _| {
                    if let Err(problem) = done {
                        desk.say(problem, true);
                    }
                },
            ),
        }
    }

    pub fn save_key(&mut self, place: Place, provider: Provider) {
        let key = self.keys[place as usize][provider as usize].text.trim().to_owned();
        if key.is_empty() || self.key_busy.is_some() {
            return;
        }
        let Some(service) = &self.service else { return };
        self.key_busy = Some((place, provider));
        self.key_problem = None;
        if place == Place::Computer {
            return service.save_local_key(provider, Some(key), move |desk, saved, _| {
                desk.key_busy = None;
                desk.keys[place as usize][provider as usize] = rune::TextEdit::new("");
                desk.key_problem = saved.err().map(|problem| (place, provider, problem));
            });
        }
        let body = json!({ "name": provider.id(), "key": key });
        service.request(Patience::Slow, Method::PUT, "/api/harness/keys".into(), Some(body), move |desk, saved, _| {
            desk.key_busy = None;
            match saved {
                Ok(_) => {
                    desk.keys[place as usize][provider as usize] = rune::TextEdit::new("");
                    desk.load_harness();
                }
                Err(error) => desk.key_problem = Some((place, provider, error.message)),
            }
        });
    }

    pub fn remove_key(&mut self, place: Place, provider: Provider) {
        let Some(service) = &self.service else { return };
        if place == Place::Computer {
            return service.save_local_key(provider, None, |desk, removed, _| {
                if let Err(problem) = removed {
                    desk.say(problem, true);
                }
            });
        }
        let body = json!({ "name": provider.id() });
        service.request(Patience::Normal, Method::DELETE, "/api/harness/keys".into(), Some(body), |desk, removed, _| match removed {
            Ok(_) => desk.load_harness(),
            Err(error) => desk.say(error.message, true),
        });
    }

    pub fn preference(&self, key: &str, default: &str) -> String {
        match &self.settings[key] {
            Value::String(value) => value.clone(),
            Value::Bool(value) => value.to_string(),
            Value::Number(value) => format!("{}", value.as_f64().unwrap_or_default()),
            _ => default.to_owned(),
        }
    }

    pub fn prefer(&mut self, key: &'static str, value: Value) {
        let before = std::mem::replace(&mut self.settings[key], value.clone());
        self.share_git_preferences();
        if !self.is_signed_in() {
            return self.keep_settings();
        }
        let Some(service) = &self.service else { return };
        service.mutate("userSettings:setPreferences", json!({ key: value }), move |desk, saved, _| {
            if let Err(problem) = saved {
                desk.settings[key] = before;
                desk.share_git_preferences();
                desk.say(problem, true);
            }
        });
    }

    pub fn show_settings(&mut self, tab: Tab) {
        if !matches!(self.route, Route::Settings(_)) {
            self.before_settings = std::mem::replace(&mut self.route, Route::Settings(tab));
        }
        self.route = Route::Settings(tab);
        self.close_overlay();
        match tab {
            Tab::Github => self.load_github(),
            Tab::Models | Tab::Sandboxes => {
                self.load_harness();
                self.use_computer();
            }
            Tab::Git => {
                self.instructions = INSTRUCTIONS.map(|key| rune::TextEdit::new(self.preference(key, "")));
            }
            _ => {}
        }
    }

    pub fn close_settings(&mut self, tx: &mut Tx) {
        self.start.problem = None;
        match std::mem::take(&mut self.before_settings) {
            Route::Thread(id) => self.open_thread(&id, tx),
            route => {
                self.route = route;
                tx.focus_when_shown(COMPOSER, false);
            }
        }
    }

    pub fn add_project(&mut self, tx: &mut Tx) {
        match self.start_place() {
            Place::Boat => self.add_repository(),
            Place::Computer => self.choose_folder(tx),
        }
    }

    pub fn add_repository(&mut self) {
        if !self.is_signed_in() {
            return self.sign_in();
        }
        self.show(Overlay::AddRepository);
        if self.github.login.is_some() {
            self.load_repositories();
        } else {
            self.load_github();
        }
    }

    pub fn load_repositories(&mut self) {
        let Some(service) = &self.service else { return };
        self.repositories = Repositories { found: std::mem::take(&mut self.repositories.found), loading: true, ..Repositories::default() };
        service.request(Patience::Slow, Method::GET, "/api/github/repositories".into(), None, |desk, listed, _| {
            desk.repositories.loading = false;
            match listed {
                Ok(listed) => {
                    let repositories = listed["repositories"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let read = |value: &Value| {
                        Some(Repository {
                            id: value["id"].clone(),
                            full_name: text(&value["fullName"])?,
                            owner: text(&value["owner"])?,
                            name: text(&value["name"])?,
                            default_branch: text(&value["defaultBranch"]).unwrap_or_else(|| "main".into()),
                            private: value["private"] == true,
                        })
                    };
                    desk.repositories.found = repositories.iter().filter_map(read).collect();
                }
                Err(error) => desk.repositories.problem = Some(error.message),
            }
        });
    }

    pub fn import(&mut self, repository: &Repository) {
        if self.repositories.importing.is_some() {
            return;
        }
        let known = self.projects.iter().find(|project| project.repo_full_name.eq_ignore_ascii_case(&repository.full_name));
        if let Some(id) = known.map(|project| project.project_id.clone()) {
            self.pick_project(&id);
            self.close_overlay();
            return;
        }
        let Some(service) = &self.service else { return };
        self.repositories.importing = Some(repository.full_name.clone());
        self.repositories.problem = None;
        let body = json!({
            "repository": {
                "id": repository.id, "fullName": repository.full_name, "owner": repository.owner,
                "name": repository.name, "defaultBranch": repository.default_branch,
            },
            "branch": repository.default_branch,
        });
        service.request(Patience::Slow, Method::POST, "/api/projects/from-github".into(), Some(body), |desk, made, _| {
            desk.repositories.importing = None;
            match made {
                Ok(made) => {
                    if let Some(id) = made["projectId"].as_str() {
                        desk.pick_project(id);
                    }
                    desk.close_overlay();
                    if !matches!(desk.route, Route::Settings(_)) {
                        desk.route = Route::New;
                    }
                }
                Err(error) => desk.repositories.problem = Some(error.message),
            }
        });
    }
}
