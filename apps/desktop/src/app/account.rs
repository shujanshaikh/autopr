use reqwest::Method;
use rune::Tx;
use serde_json::{Value, json};

use super::{Account, Account2, Boat, Desk, Github, Overlay, Project, Repositories, Repository, Route, Tab};
use crate::model::models::{Harness, Provider};
use crate::net::config::REDIRECT_URI;
use crate::net::service::Patience;
use crate::net::session::User;

fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

impl Desk {
    pub fn begin(&mut self) {
        let Some(service) = &self.service else { return };
        self.account = Account::Restoring;
        service.restore(|desk, user, tx| match user {
            Some(user) => desk.enter(user, tx),
            None => desk.account = Account::SignedOut { problem: None },
        });
    }

    pub fn sign_in(&mut self) {
        let Some(service) = &self.service else { return };
        self.account = Account::Opening;
        service.start_sign_in(|desk, start, tx| match start {
            Ok(start) => {
                if tx.open_url(&start.url).is_ok() {
                    desk.account = Account::Waiting(start);
                } else {
                    desk.account = Account::SignedOut { problem: Some("Could not open the browser.".into()) };
                }
            }
            Err(error) => desk.account = Account::SignedOut { problem: Some(error.message) },
        });
    }

    pub fn cancel_sign_in(&mut self) {
        self.account = Account::SignedOut { problem: None };
    }

    pub fn open_link(&mut self, url: &str, tx: &mut Tx) {
        if url.starts_with(REDIRECT_URI) {
            let start = match std::mem::replace(&mut self.account, Account::Finishing) {
                Account::Waiting(start) => start,
                Account::SignedOut { .. } => {
                    self.account = Account::SignedOut { problem: Some("That sign-in link is from an earlier attempt. Try again.".into()) };
                    return;
                }
                other => {
                    self.account = other;
                    return;
                }
            };
            let Some(service) = &self.service else { return };
            service.finish_sign_in(url.to_owned(), start, |desk, user, tx| match user {
                Ok(user) => desk.enter(user, tx),
                Err(problem) => desk.account = Account::SignedOut { problem: Some(problem) },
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
                desk.projects = projects;
            }
            desk.projects_ready = true;
        });
        let settings = service.follow(
            "userSettings:get",
            json!({}),
            |outcome| outcome,
            |desk, settings, _| {
                if let Ok(settings) = settings {
                    let favorites = settings["favoriteModelKeys"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    desk.favorites = favorites.iter().filter_map(text).collect();
                    desk.settings = settings;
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
        self.follow_sidebar();
        self.load_harness();
        self.load_github();
        self.tick();
        let route = std::mem::take(&mut self.route);
        match route {
            Route::Thread(id) => self.open_thread(&id, tx),
            route => self.route = route,
        }
    }

    pub fn leave(&mut self, problem: Option<String>, tx: &mut Tx) {
        let mut fresh = Desk::new(std::mem::replace(&mut self.prefs, rune::prefs::Prefs::memory()));
        fresh.service = self.service.take();
        fresh.handle = self.handle.take();
        fresh.tray = self.tray.take();
        fresh.placement = self.placement.take();
        fresh.focused = self.focused;
        fresh.account = Account::SignedOut { problem };
        fresh.tabs.clear();
        *self = fresh;
        for key in ["tabs", "project", "draft"] {
            self.remember(key, "");
        }
        tx.set_title("Autopr");
    }

    pub fn sign_out(&mut self) {
        let Some(service) = &self.service else { return };
        self.account = Account::Finishing;
        self.tasks.clear();
        self.open.clear();
        service.sign_out(|desk, tx| desk.leave(None, tx));
    }

    pub fn load_harness(&mut self) {
        let Some(service) = &self.service else { return };
        service.request(Patience::Normal, Method::GET, "/api/harness/status".into(), None, |desk, status, _| match status {
            Ok(status) => desk.harness = Some(Harness::read(&status)),
            Err(error) if desk.harness.is_none() => desk.say(error.message, true),
            Err(_) => {}
        });
    }

    pub fn load_github(&mut self) {
        let Some(service) = &self.service else { return };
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

    pub fn save_key(&mut self, provider: Provider) {
        let key = self.keys[provider as usize].text.trim().to_owned();
        if key.is_empty() || self.key_busy.is_some() {
            return;
        }
        let Some(service) = &self.service else { return };
        self.key_busy = Some(provider);
        self.key_problem = None;
        let body = json!({ "name": provider.id(), "key": key });
        service.request(Patience::Slow, Method::PUT, "/api/harness/keys".into(), Some(body), move |desk, saved, _| {
            desk.key_busy = None;
            match saved {
                Ok(_) => {
                    desk.keys[provider as usize] = rune::TextEdit::new("");
                    desk.load_harness();
                }
                Err(error) => desk.key_problem = Some((provider, error.message)),
            }
        });
    }

    pub fn remove_key(&mut self, provider: Provider) {
        let Some(service) = &self.service else { return };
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
        let Some(service) = &self.service else { return };
        let before = std::mem::replace(&mut self.settings[key], value.clone());
        service.mutate("userSettings:setPreferences", json!({ key: value }), move |desk, saved, _| {
            if let Err(problem) = saved {
                desk.settings[key] = before;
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
            Tab::Models => self.load_harness(),
            Tab::Git => {
                self.instructions = ["commitInstructions", "branchInstructions"].map(|key| rune::TextEdit::new(self.preference(key, "")));
            }
            _ => {}
        }
    }

    pub fn close_settings(&mut self, tx: &mut Tx) {
        match std::mem::take(&mut self.before_settings) {
            Route::Thread(id) => self.open_thread(&id, tx),
            route => self.route = route,
        }
    }

    pub fn add_repository(&mut self) {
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
