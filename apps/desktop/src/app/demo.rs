use rune::TextEdit;
use rune_kit::diff::DiffMode;
use serde_json::{Value, json};

use super::files::{Attachment, Picture, Upload, file_part};
use super::open::{OpenThread, ReadDiff};
use super::{Account, Boat, Branches, Computer, Desk, Github, Listed, Overlay, PickerAt, Repository, Route, RowPage, Tab, now_ms};
use crate::model::models::Harness;
use crate::model::place::{Permission, Place};
use crate::net::session::User;
use crate::net::upload::Source;

type Scene = (&'static str, fn(&mut Desk));

pub const SCENES: &[Scene] = &[
    ("new", |desk| {
        fill(desk);
    }),
    ("thread", |desk| open(desk, "t1")),
    ("steps", |desk| {
        open(desk, "t1");
        let Some(thread) = desk.current_mut() else { return };
        thread.toggle_step("a1");
    }),
    ("live", |desk| {
        open(desk, "t2");
        live(desk);
    }),
    ("changes", changes),
    ("split", |desk| {
        changes(desk);
        desk.look.split = true;
        if let Some(open) = desk.current_mut() {
            open.changes.state.set_mode(DiffMode::Split);
        }
    }),
    ("rail", |desk| {
        open(desk, "t1");
        desk.look.sidebar = false;
    }),
    ("files", files),
    ("palette", |desk| {
        open(desk, "t1");
        desk.show(Overlay::Palette);
    }),
    ("models", |desk| {
        open(desk, "t1");
        desk.show_models(PickerAt::Thread);
    }),
    ("row", |desk| {
        open(desk, "t1");
        desk.show(Overlay::Row { thread: "t3".into(), page: RowPage::Main });
    }),
    ("git", |desk| {
        open(desk, "t1");
        desk.show(Overlay::Git);
    }),
    ("header", |desk| {
        open(desk, "t1");
        desk.show(Overlay::Header);
    }),
    ("commit", |desk| {
        open(desk, "t1");
        desk.show(Overlay::Commit { action: crate::model::git::GitAction::CommitPush });
    }),
    ("repository", |desk| {
        fill(desk);
        desk.show(Overlay::AddRepository);
        desk.repositories.found = ["acme/web", "acme/api-gateway", "acme/docs", "acme/infra", "acme/design-tokens"]
            .map(|name| Repository { full_name: name.into(), private: name != "acme/docs", ..Repository::default() })
            .into();
    }),
    ("settings", |desk| settings(desk, Tab::General)),
    ("appearance", |desk| settings(desk, Tab::Appearance)),
    ("github", |desk| settings(desk, Tab::Github)),
    ("keys", |desk| settings(desk, Tab::Models)),
    ("sandboxes", |desk| settings(desk, Tab::Sandboxes)),
    ("commits", |desk| settings(desk, Tab::Git)),
    ("projects", |desk| settings(desk, Tab::Projects)),
    ("local-new", |desk| {
        local(desk);
        desk.start.composer = TextEdit::new("Add a dark mode toggle to the settings page");
    }),
    ("local-worktree", |desk| {
        local(desk);
        desk.start.worktree = true;
        desk.start.permission = Permission::Full;
        desk.show(Overlay::Projects);
    }),
    ("places", |desk| {
        local(desk);
        desk.show(Overlay::Places);
    }),
    ("permissions", |desk| {
        local(desk);
        desk.show(Overlay::Permissions(PickerAt::Start));
    }),
    ("local-thread", local_thread),
    ("offline", |desk| {
        local(desk);
        desk.account = Account::SignedOut { problem: None };
        desk.offline = true;
        desk.projects.retain(|project| project.place() == Place::Computer);
        desk.sidebar.boat = Listed::default();
        desk.arrange_sidebar();
    }),
    ("signed-out", |desk| desk.account = Account::SignedOut { problem: None }),
];

fn shift(value: &mut Value, by: f64) {
    match value {
        Value::Number(number) => {
            if let Some(known) = number.as_f64().filter(|known| *known > 1e12) {
                *value = json!(known + by);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| shift(item, by)),
        Value::Object(fields) => fields.values_mut().for_each(|field| shift(field, by)),
        _ => {}
    }
}

fn data() -> Value {
    let mut data: Value = serde_json::from_str(include_str!("../../assets/demo.json")).expect("demo data is valid JSON");
    let by = now_ms() - data["now"].as_f64().unwrap_or_default();
    shift(&mut data, by);
    data
}

fn read<T: serde::de::DeserializeOwned>(value: &mut Value) -> T {
    serde_json::from_value(value.take()).expect("demo data matches the models")
}

fn fill(desk: &mut Desk) -> Value {
    let mut data = data();
    desk.account = Account::In(User {
        id: "demo".into(),
        email: "sam@example.com".into(),
        first_name: Some("Sam".into()),
        last_name: None,
        profile_picture_url: None,
    });
    desk.projects = read(&mut data["projects"]);
    desk.projects_ready = true;
    desk.harness = Some(Harness::read(&data["harness"]));
    let boat = &mut desk.sidebar.boat;
    boat.recent = read(&mut data["sidebar"]);
    (boat.followed, boat.ready, boat.settled_done) = (true, true, true);
    desk.github = Github { loaded: true, login: Some("sam".into()), reconnect: false, install_url: Some("https://github.com".into()) };
    desk.boat = Boat { loaded: true, connected: true, name: Some("sam@example.com".into()) };
    desk.arrange_sidebar();
    data
}

fn local(desk: &mut Desk) {
    let data = fill(desk);
    let now = now_ms();
    let home = std::env::home_dir().unwrap_or_default().join("code");
    let folder = |id: &str, name: &str, git: bool| {
        let path = home.join(name);
        json!({ "projectId": id, "repoFullName": name, "path": path, "git": git, "defaultBranch": "main", "updatedAt": now })
    };
    let folders = json!([folder("local_p1", "storefront", true), folder("local_p2", "cli", true), folder("local_p3", "notes", false)]);
    desk.projects.extend(serde_json::from_value::<Vec<_>>(folders).expect("the sample folders match the model"));
    desk.folders_ready = true;
    desk.own_harness = Some(Harness::read(&data["harness"]));
    if desk.own_harness.as_ref().is_none_or(|harness| !harness.is_connected()) {
        desk.own_harness.clone_from(&desk.harness);
    }
    desk.computer = Computer { ready: true, problem: None };
    desk.start.place = Some(Place::Computer);
    desk.start.folder = Some("local_p1".into());
    desk.start.branches.insert("local_p1".into(), Branches { current: Some("main".into()), names: vec!["main".into()], ..Branches::default() });
    let row = |id: &str, title: &str, activity: &str, ago: f64| {
        let run = (activity != "idle").then(|| json!({ "status": "running", "runId": "r", "assistantMessageId": "live" }));
        let at = now - ago * 60_000.0;
        json!({
            "threadId": id, "projectId": "local_p1", "title": title, "createdAt": at, "updatedAt": at, "activity": activity,
            "agentProvider": "anthropic", "run": run
        })
    };
    let rows = json!([row("local_t1", "Add a dark mode toggle", "needs_you", 1.0), row("local_t2", "Explain the checkout reducer", "idle", 42.0),]);
    let computer = &mut desk.sidebar.computer;
    computer.recent = serde_json::from_value(rows).expect("the sample threads match the model");
    (computer.followed, computer.ready, computer.settled_done) = (true, true, true);
    desk.arrange_sidebar();
}

fn local_thread(desk: &mut Desk) {
    local(desk);
    let mut shown = OpenThread::new("local_t1".into());
    let asked = "Add a dark mode toggle to the settings page. Follow the system by default.";
    shown.latest = serde_json::from_value(json!([
        { "messageId": "u1", "role": "user", "parts": [{ "type": "text", "text": asked }], "createdAt": now_ms() - 60_000.0 },
    ]))
    .expect("the sample message matches the model");
    (shown.latest_ready, shown.earlier_ready, shown.earlier_done) = (true, true, true);
    shown.follow_run("r1", None);
    shown.apply(&[
        json!({ "type": "start", "messageId": "live", "messageMetadata": { "run": { "startedAt": now_ms() - 58_000.0 } } }),
        json!({ "type": "text-start", "id": "1" }),
        json!({ "type": "text-delta", "id": "1", "delta": "The toggle is in `settings/appearance.tsx` and saves the choice. I'll run the settings tests before I finish." }),
    ]);
    shown.thread = serde_json::from_value(json!({
        "threadId": "local_t1", "projectId": "local_p1", "title": "Add a dark mode toggle", "agentProvider": "anthropic",
        "agentModel": "claude-opus-5-5", "featureBranch": "feat/dark-mode", "permissionMode": "ask", "workDir": "/home/sam/code/storefront",
        "run": { "status": "running", "runId": "r1", "assistantMessageId": "live" },
        "approvals": [{
            "id": "a1", "title": "Run a command", "detail": "pnpm install && pnpm test --filter settings",
            "remember": "Always allow this command in this thread"
        }],
    }))
    .ok();
    shown.collect();
    desk.open.insert("local_t1".into(), shown);
    desk.tabs = vec!["local_t1".into()];
    desk.route = Route::Thread("local_t1".into());
}

fn open(desk: &mut Desk, id: &str) {
    let mut data = fill(desk);
    let mut open = OpenThread::new(id.to_owned());
    open.thread = Some(read(&mut data["threads"][id]));
    open.latest = read(&mut data["messages"][id]);
    open.latest_ready = true;
    open.earlier_ready = true;
    open.earlier_done = true;
    open.collect();
    desk.open.insert(id.to_owned(), open);
    desk.tabs = vec![id.to_owned()];
    desk.route = Route::Thread(id.to_owned());
}

fn live(desk: &mut Desk) {
    let Some(open) = desk.current_mut() else { return };
    if let Some(thread) = &mut open.thread {
        thread.run = serde_json::from_value(json!({ "status": "running", "runId": "r1", "assistantMessageId": "live" })).ok();
    }
    open.latest.truncate(1);
    open.follow_run("r1", None);
    open.queue.push(super::open::Queued { id: "q1".into(), text: "Also check the refund test".into(), files: Vec::new(), failed: false });
    open.apply(&[
        json!({ "type": "start", "messageId": "live", "messageMetadata": { "run": { "startedAt": now_ms() - 42_000.0 } } }),
        json!({ "type": "start-step" }),
        json!({ "type": "tool-input-available", "toolCallId": "1", "toolName": "bash", "input": { "command": "for i in $(seq 40); do pnpm e2e checkout; done" } }),
        json!({ "type": "tool-output-available", "toolCallId": "1", "output": { "ok": true, "text": "OK 38s exit=1\noutput:\n1 failed" } }),
        json!({ "type": "text-start", "id": "2" }),
        json!({ "type": "text-delta", "id": "2", "delta": "One run in eight clicks **Pay** before the Stripe frame has loaded. I am making the test wait for the card field" }),
    ]);
    open.collect();
}

fn files(desk: &mut Desk) {
    open(desk, "t1");
    let image = desk.cache().load(include_bytes!("../../assets/icon.png").as_slice());
    desk.shown.insert("k1".into(), Picture::Ready(image.clone()));
    let Some(open) = desk.current_mut() else { return };
    let part = file_part("graph.png", "image/png", "k1", "https://files.example.com/graph.png", 48_210);
    open.latest[0].parts.insert(0, part.clone());
    open.collect();
    let file = |id: &str, name: &str, media_type, upload, picture| Attachment {
        id: id.into(),
        name: name.into(),
        media_type,
        upload,
        picture,
        source: Source::Bytes(Default::default()),
        place: Place::Boat,
    };
    open.files = vec![
        file("1", "graph.png", "image/png", Upload::Ready(part), Some(image.clone())),
        file("2", "error.png", "image/png", Upload::Sending, Some(image.clone())),
        file("3", "repro.mov", "video/quicktime", Upload::Ready(json!({})), None),
        file("4", "broken.png", "image/png", Upload::Failed("Could not upload that file.".into()), Some(image)),
    ];
}

fn changes(desk: &mut Desk) {
    open(desk, "t1");
    let diff = ReadDiff::read(data()["diff"].take(), DiffMode::Unified).expect("demo diff parses");
    let Some(open) = desk.current_mut() else { return };
    open.panel = true;
    open.changes.show(diff);
}

fn settings(desk: &mut Desk, tab: Tab) {
    local(desk);
    desk.show_settings(tab);
}
