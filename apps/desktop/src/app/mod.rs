pub mod account;
#[cfg(feature = "inspect")]
pub mod demo;
pub mod files;
pub mod keys;
pub mod look;
pub mod open;
pub mod threads;
pub mod turn;
pub mod work;

use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use rune::TextEdit;
use rune::prefs::Prefs;
use rune::{AppHandle, Image, ImageCache, Pixels, Tray, Tx};
use rune_kit::diff::DiffState;
use serde_json::Value;

use crate::model::models::{Harness, ModelOption, Provider};
use crate::model::place::{Permission, Place};
use crate::model::thread::{Project, Shelves, ThreadRow, shelve};
use crate::native::{self, Placement};
use crate::net::service::{Service, Task};
use crate::net::session::{SignInStart, User};
use crate::ui::theme::Theme;
use files::{Attachment, Picture};
use look::Look;
use open::OpenThread;

pub const APP_ID: &str = "dev.autopr.desktop";
pub const COMPOSER: &str = "composer";
pub const TRANSCRIPT: &str = "transcript";

pub enum Account {
    Restoring,
    SignedOut { problem: Option<String> },
    Opening,
    Waiting(SignInStart),
    Finishing,
    In(User),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    General,
    Appearance,
    Github,
    Models,
    Sandboxes,
    Git,
    Projects,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Route {
    #[default]
    New,
    Thread(String),
    Settings(Tab),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RowPage {
    #[default]
    Main,
    Snooze,
    Pilots,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PickerAt {
    Start,
    Thread,
}

pub enum Overlay {
    Row { thread: String, page: RowPage },
    Projects,
    Places,
    Permissions(PickerAt),
    Branches,
    Models(PickerAt),
    Git,
    Header,
    Account,
    Scope,
    Palette,
    AddRepository,
    Commit { action: crate::model::git::GitAction },
    Delete { thread: String },
    Rename { thread: String },
    Choice(crate::ui::settings::Choice),
    Disconnect(Account2),
    Picture(String),
    RemoveFolder(String),
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Account2 {
    Github,
    Boat,
}

#[derive(Default)]
pub struct Listed {
    pub recent: Vec<ThreadRow>,
    pub settled: Vec<ThreadRow>,
    pub found: Vec<ThreadRow>,
    pub followed: bool,
    pub ready: bool,
    pub settled_done: bool,
    pub settled_task: Option<Task>,
    pub search_task: Option<Task>,
}

#[derive(Default)]
pub struct Sidebar {
    pub threads: Vec<ThreadRow>,
    pub boat: Listed,
    pub computer: Listed,
    pub shelves: Shelves,
    pub snoozed_open: bool,
    pub settled_open: bool,
    pub settled_shown: usize,
    pub closed_pilots: HashSet<String>,
    pub rev: u64,
}

impl Sidebar {
    pub fn listed(&mut self, place: Place) -> &mut Listed {
        match place {
            Place::Boat => &mut self.boat,
            Place::Computer => &mut self.computer,
        }
    }

    pub fn followed(&self) -> impl Iterator<Item = &Listed> {
        [&self.boat, &self.computer].into_iter().filter(|listed| listed.followed)
    }

    pub fn is_ready(&self) -> bool {
        self.followed().all(|listed| listed.ready)
    }

    pub fn has_all_settled(&self) -> bool {
        self.followed().all(|listed| listed.settled_done)
    }

    fn rows_mut(&mut self, id: &str) -> impl Iterator<Item = &mut ThreadRow> {
        let listed = self.listed(Place::of(id));
        listed.recent.iter_mut().chain(&mut listed.settled).filter(move |row| row.thread_id == id)
    }
}

#[derive(Default)]
pub struct Branches {
    pub current: Option<String>,
    pub names: Vec<String>,
    pub loading: bool,
    pub problem: Option<String>,
}

pub struct Start {
    pub place: Option<Place>,
    pub project: Option<String>,
    pub folder: Option<String>,
    pub worktree: bool,
    pub permission: Permission,
    pub branch: Option<String>,
    pub keep_branch: bool,
    pub model: Option<(Provider, String)>,
    pub effort: Option<String>,
    pub composer: TextEdit,
    pub sending: bool,
    pub problem: Option<String>,
    pub branches: HashMap<String, Branches>,
    pub files: Vec<Attachment>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Github {
    pub loaded: bool,
    pub login: Option<String>,
    pub reconnect: bool,
    pub install_url: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Boat {
    pub loaded: bool,
    pub connected: bool,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Computer {
    pub ready: bool,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Repository {
    pub id: Value,
    pub full_name: String,
    pub owner: String,
    pub name: String,
    pub default_branch: String,
    pub private: bool,
}

#[derive(Default)]
pub struct Repositories {
    pub found: Vec<Repository>,
    pub loading: bool,
    pub problem: Option<String>,
    pub importing: Option<String>,
}

pub struct Notice {
    pub text: String,
    pub bad: bool,
    _timer: Option<Task>,
}

pub struct Desk {
    pub service: Option<Service<Desk>>,
    pub handle: Option<AppHandle<Desk>>,
    pub prefs: Prefs,
    pub look: Look,
    pub broken: Option<String>,
    pub account: Account,
    pub offline: bool,
    pub focused: bool,
    pub route: Route,
    pub before_settings: Route,
    pub sidebar: Sidebar,
    pub projects: Vec<Project>,
    pub projects_ready: bool,
    pub folders_ready: bool,
    pub harness: Option<Harness>,
    pub own_harness: Option<Harness>,
    pub computer: Computer,
    pub settings: Value,
    pub favorites: Vec<String>,
    pub github: Github,
    pub boat: Boat,
    pub start: Start,
    pub open: HashMap<String, OpenThread>,
    pub recency: Vec<String>,
    pub tabs: Vec<String>,
    pub overlay: Option<Overlay>,
    pub search: TextEdit,
    pub entry: TextEdit,
    pub entry_problem: Option<String>,
    pub keys: [[TextEdit; 2]; 2],
    pub key_busy: Option<(Place, Provider)>,
    pub key_problem: Option<(Place, Provider, String)>,
    pub instructions: [TextEdit; 2],
    pub settings_search: TextEdit,
    pub picked: usize,
    pub repositories: Repositories,
    pub notice: Option<Notice>,
    pub tasks: Vec<Task>,
    pub computer_tasks: Vec<Task>,
    pub clock: Option<Task>,
    pub now: f64,
    pub no_diff: DiffState,
    pub tray: Option<Tray>,
    pub placement: Option<Placement>,
    pictures: OnceCell<ImageCache>,
    faces: OnceCell<Vec<(&'static str, Image)>>,
    pub shown: HashMap<String, Picture>,
    pub shown_rev: u64,
    pub dropping: bool,
    pub waiting_folder: Option<std::path::PathBuf>,
    dots: RefCell<Option<(u64, Pixels)>>,
}

impl Desk {
    pub fn new(prefs: Prefs) -> Desk {
        let look = Look::load(&prefs);
        let text = |key: &str| prefs.get::<String>(key).filter(|value| !value.is_empty());
        let model = text("model").and_then(|key| {
            let (provider, model) = key.split_once(':')?;
            Some((Provider::read(provider)?, model.to_owned()))
        });
        let mut composer = TextEdit::new(text("draft").unwrap_or_default());
        composer.focused = true;
        let start = Start {
            place: text("place").as_deref().and_then(Place::read),
            project: text("project"),
            folder: text("folder"),
            worktree: text("worktree").is_some(),
            permission: text("permission").as_deref().and_then(Permission::read).unwrap_or_default(),
            branch: None,
            keep_branch: false,
            model,
            effort: text("effort"),
            composer,
            sending: false,
            problem: None,
            branches: HashMap::new(),
            files: Vec::new(),
        };
        let tabs = text("tabs").map(|tabs| tabs.split(',').map(str::to_owned).collect()).unwrap_or_default();
        let settings = text("settings").and_then(|saved| serde_json::from_str(&saved).ok()).unwrap_or(Value::Null);
        let offline = text("offline").is_some();
        let mut desk = Desk {
            service: None,
            handle: None,
            look,
            prefs,
            broken: None,
            account: Account::Restoring,
            offline,
            focused: true,
            route: Route::New,
            before_settings: Route::New,
            sidebar: Sidebar { settled_shown: 10, ..Sidebar::default() },
            projects: Vec::new(),
            projects_ready: false,
            folders_ready: false,
            harness: None,
            own_harness: None,
            computer: Computer::default(),
            settings: Value::Null,
            favorites: Vec::new(),
            github: Github::default(),
            boat: Boat::default(),
            start,
            open: HashMap::new(),
            recency: Vec::new(),
            tabs,
            overlay: None,
            search: TextEdit::new(""),
            entry: TextEdit::new(""),
            entry_problem: None,
            keys: std::array::from_fn(|_| std::array::from_fn(|_| TextEdit::new(""))),
            key_busy: None,
            key_problem: None,
            instructions: [TextEdit::new(""), TextEdit::new("")],
            settings_search: TextEdit::new(""),
            picked: 0,
            repositories: Repositories::default(),
            notice: None,
            tasks: Vec::new(),
            computer_tasks: Vec::new(),
            clock: None,
            now: now_ms(),
            no_diff: DiffState::new(Vec::new()),
            tray: None,
            placement: None,
            pictures: OnceCell::new(),
            faces: OnceCell::new(),
            shown: HashMap::new(),
            shown_rev: 0,
            dropping: false,
            waiting_folder: None,
            dots: RefCell::new(None),
        };
        desk.read_settings(settings);
        desk
    }

    pub fn is_signed_in(&self) -> bool {
        matches!(self.account, Account::In(_))
    }

    pub fn is_inside(&self) -> bool {
        self.is_signed_in() || (self.offline && matches!(self.account, Account::SignedOut { .. }))
    }

    pub fn start_place(&self) -> Place {
        match self.start.place {
            _ if !self.is_signed_in() => Place::Computer,
            Some(place) => place,
            None if self.projects.iter().any(|project| project.place() == Place::Boat) => Place::Boat,
            None if self.projects.iter().any(|project| project.place() == Place::Computer) => Place::Computer,
            None => Place::Boat,
        }
    }

    pub fn harness_for(&self, place: Place) -> Option<&Harness> {
        match place {
            Place::Boat => self.harness.as_ref(),
            Place::Computer => self.own_harness.as_ref(),
        }
    }

    pub fn place_at(&self, at: PickerAt) -> Place {
        match at {
            PickerAt::Start => self.start_place(),
            PickerAt::Thread => self.current_id().map_or_else(|| self.start_place(), Place::of),
        }
    }

    pub fn permission_at(&self, at: PickerAt) -> Permission {
        match at {
            PickerAt::Start => self.start.permission,
            PickerAt::Thread => {
                self.current().and_then(|open| open.thread.as_ref()).map(crate::model::thread::Thread::permission).unwrap_or_default()
            }
        }
    }

    pub fn has_local_run(&self) -> bool {
        self.sidebar.computer.recent.iter().any(ThreadRow::is_running)
    }

    pub fn dots(&self, key: u64, draw: impl FnOnce() -> Pixels) -> Pixels {
        let mut kept = self.dots.borrow_mut();
        match &*kept {
            Some((known, pixels)) if *known == key => pixels.clone(),
            _ => kept.insert((key, draw())).1.clone(),
        }
    }

    pub fn tick(&mut self) {
        let minute = (self.now / 60_000.0) as u64;
        self.now = now_ms();
        if (self.now / 60_000.0) as u64 != minute {
            self.arrange_sidebar();
        }
        let busy = self.current().is_some_and(|open| open.is_busy(self.now));
        if let (false, true, Some(id)) = (busy, self.focused, self.current_id().map(str::to_owned)) {
            self.refresh_git(&id);
        }
        let wait = std::time::Duration::from_secs(if busy { 1 } else { 20 });
        self.clock = self.service.as_ref().map(|service| service.after(wait, |desk, _| desk.tick()));
    }

    pub fn theme(&self) -> Rc<Theme> {
        self.look.theme()
    }

    pub fn current_id(&self) -> Option<&str> {
        match &self.route {
            Route::Thread(id) => Some(id),
            _ => None,
        }
    }

    pub fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.project_id == id)
    }

    pub fn start_project(&self) -> Option<&Project> {
        let place = self.start_place();
        let chosen = match place {
            Place::Boat => &self.start.project,
            Place::Computer => &self.start.folder,
        };
        let opened = |project: &Project| project.last_opened_at.unwrap_or(project.updated_at);
        chosen.as_deref().and_then(|id| self.project(id)).or_else(|| {
            let known = self.projects.iter().filter(|project| project.place() == place);
            known.max_by(|a, b| opened(a).total_cmp(&opened(b)))
        })
    }

    pub fn start_branch(&self) -> String {
        let project = self.start_project();
        let default = project.and_then(|project| project.default_branch.clone());
        let current = project.filter(|project| project.place() == Place::Computer && !self.start.worktree);
        if let Some(branch) = current.and_then(|project| self.start.branches.get(&project.project_id)?.current.clone()) {
            return branch;
        }
        self.start.branch.clone().or(default).unwrap_or_else(|| "main".into())
    }

    pub fn start_model(&self) -> Option<&ModelOption> {
        let harness = self.harness_for(self.start_place())?;
        if let Some((provider, model)) = &self.start.model {
            return harness.select(Some(*provider), Some(model));
        }
        let saved = self.start_project().and_then(|project| project.agent_settings.as_ref()?.model.as_ref());
        harness.select(saved.and_then(|model| Provider::read(model.provider.as_deref()?)), saved.and_then(|model| model.model_id.as_deref()))
    }

    pub fn thread_model(&self) -> Option<&ModelOption> {
        let open = self.current()?;
        let harness = self.harness_for(Place::of(&open.id))?;
        if let Some((provider, model)) = &open.model {
            return harness.select(Some(*provider), Some(model));
        }
        let thread = open.thread.as_ref()?;
        harness.select(thread.agent_provider.as_deref().and_then(Provider::read), thread.agent_model.as_deref())
    }

    pub fn model_at(&self, at: PickerAt) -> Option<&ModelOption> {
        match at {
            PickerAt::Start => self.start_model(),
            PickerAt::Thread => self.thread_model(),
        }
    }

    pub fn effort_at(&self, at: PickerAt) -> Option<String> {
        let requested = match at {
            PickerAt::Start => self.start.effort.clone(),
            PickerAt::Thread => self.current().and_then(|open| open.effort.clone().or_else(|| open.thread.as_ref()?.agent_reasoning_effort.clone())),
        };
        self.model_at(at)?.effort(requested.as_deref())
    }

    pub fn row(&self, thread: &str) -> Option<&ThreadRow> {
        self.sidebar.threads.iter().find(|row| row.thread_id == thread)
    }

    pub fn title_of(&self, thread: &str) -> String {
        let listed = self.row(thread).map(|row| row.title.clone());
        let open = || self.open.get(thread).map(|open| open.title().to_owned());
        listed.or_else(open).filter(|title| !title.is_empty()).unwrap_or_else(|| "Thread".into())
    }

    pub fn arrange_sidebar(&mut self) {
        let mut threads: Vec<ThreadRow> = Vec::new();
        for listed in [&self.sidebar.boat, &self.sidebar.computer] {
            for row in listed.recent.iter().chain(&listed.settled).chain(&listed.found) {
                if !threads.iter().any(|known| known.thread_id == row.thread_id) {
                    threads.push(row.clone());
                }
            }
        }
        self.sidebar.threads = threads;
        self.sidebar.shelves = shelve(&self.sidebar.threads, "", self.now);
        self.sidebar.rev += 1;
    }

    pub fn visible_order(&self) -> Vec<String> {
        let shelves = &self.sidebar.shelves;
        let crews = shelves.pilots.iter().flat_map(|group| {
            let id = &self.sidebar.threads[group.pilot].thread_id;
            let crew: &[usize] = if self.sidebar.closed_pilots.contains(id) { &[] } else { &group.crew };
            std::iter::once(&group.pilot).chain(crew)
        });
        crews.chain(&shelves.pinned).chain(&shelves.active).map(|index| self.sidebar.threads[*index].thread_id.clone()).collect()
    }

    pub fn say(&mut self, text: impl Into<String>, bad: bool) {
        let timer = self.service.as_ref().map(|service| service.after(std::time::Duration::from_secs(5), |desk, _| desk.notice = None));
        self.notice = Some(Notice { text: text.into(), bad, _timer: timer });
    }

    pub fn remember(&mut self, key: &str, value: &str) {
        if self.prefs.set(key, value).is_err() {
            eprintln!("autopr: could not save {key}");
        }
    }

    pub fn change_look(&mut self, change: impl FnOnce(&mut Look), tx: &mut Tx) {
        change(&mut self.look);
        self.look.save(&mut self.prefs);
        tx.set_color_scheme(self.look.mode.scheme());
        self.sync_tray();
    }

    pub fn window_ready(&mut self, tx: &mut Tx) {
        tx.set_color_scheme(self.look.mode.scheme());
        self.sync_tray();
    }

    fn sync_tray(&mut self) {
        if !self.look.tray {
            self.tray = None;
        } else if self.tray.is_none() {
            self.tray = self.handle.clone().and_then(native::tray);
        }
    }

    pub fn save_session(&mut self) {
        self.keep_draft();
        if let Some(placement) = self.placement.take()
            && self.prefs.set("window", &placement).is_err()
        {
            eprintln!("autopr: could not save the window position");
        }
    }

    pub fn close_overlay(&mut self) {
        self.overlay = None;
        self.entry_problem = None;
    }

    pub fn show(&mut self, overlay: Overlay) {
        self.search = TextEdit::new("");
        self.entry_problem = None;
        self.picked = 0;
        self.overlay = Some(overlay);
    }

    pub fn open_web(&mut self, path: &str, tx: &mut Tx) {
        let Some(service) = &self.service else { return };
        let url = service.config().web(path);
        if tx.open_url(&url).is_err() {
            self.say("Could not open the browser.", true);
        }
    }
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |since| since.as_millis() as f64)
}
