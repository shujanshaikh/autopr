use std::process::{Command, Stdio};

use rune::{
    AppHandle, CloseResponse, MenuItem, QuitReason, QuitResponse, Shortcut, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec, Tx, WindowPlacement,
};
use rune_notify::{Click, Identity, Notification};

use crate::app::{Desk, Overlay, Tab};
use crate::net::config::URL_SCHEME;

fn identity() -> Identity {
    Identity::new(crate::app::APP_ID, "Autopr").activation(URL_SCHEME)
}

pub fn register_notifications() {
    if let Err(problem) = rune_notify::register(&identity()) {
        eprintln!("autopr: notifications are off: {problem}");
    }
}

pub fn follow_notification_clicks(handle: AppHandle<Desk>) {
    rune_notify::on_click(move |click: Click| {
        let thread = click.get("thread").unwrap_or(&click.id).to_owned();
        match click.activation_token() {
            Some(token) => handle.activate(token),
            None => handle.open(),
        }
        handle.update(move |desk, tx| desk.open_thread(&thread, tx));
    });
}

pub fn notify(thread: &str, title: &str, body: &str) {
    if rune::is_headless() {
        return;
    }
    rune_notify::post(&Notification::new(thread, title).body(body).info("thread", thread));
}

pub fn tray(handle: AppHandle<Desk>) -> Option<Tray> {
    let events = move |event: TrayEvent| match event {
        TrayEvent::Activate { token: Some(token) } => handle.activate(token),
        TrayEvent::Activate { token: None } => handle.open(),
        TrayEvent::Menu(id) => match id.as_str() {
            "quit" => handle.request_quit(),
            "new" => {
                handle.open();
                handle.update(|desk, tx| desk.new_thread(tx));
            }
            _ => handle.open(),
        },
        _ => {}
    };
    let made = TrayIcon::from_png(include_bytes!("../assets/tray.png")).and_then(|icon| {
        let menu = vec![
            TrayItem::action("open", "Open Autopr"),
            TrayItem::action("new", "New Thread"),
            TrayItem::Separator,
            TrayItem::action("quit", "Quit Autopr"),
        ];
        Tray::new(TraySpec::new(crate::app::APP_ID, "Autopr", icon).tooltip("Autopr").menu(menu), events)
    });
    match made {
        Ok(tray) => Some(tray),
        Err(problem) => {
            eprintln!("autopr: no tray icon: {problem}");
            None
        }
    }
}

fn item(menu: &'static str, id: &'static str, label: &'static str, keys: &str, run: fn(&mut Desk, &mut Tx)) -> MenuItem<Desk> {
    let item = MenuItem::new(label, run).id(id).menu(menu);
    match keys.parse::<Shortcut>() {
        Ok(shortcut) => item.key_equivalent(shortcut),
        Err(_) => item,
    }
}

fn terminals(folder: &str) -> Vec<Command> {
    let run = |program: &str, args: &[&str]| {
        let mut command = Command::new(program);
        command.args(args).current_dir(folder).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        command
    };
    if cfg!(target_os = "macos") {
        return vec![run("open", &["-a", "Terminal", folder])];
    }
    if cfg!(windows) {
        return vec![run("wt", &["-d", folder]), run("cmd", &["/C", "start", "cmd"])];
    }
    let chosen = std::env::var("TERMINAL").ok().filter(|name| !name.is_empty());
    let known =
        ["xdg-terminal-exec", "x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "ghostty", "kitty", "alacritty", "foot", "xterm"];
    chosen.iter().map(String::as_str).chain(known).map(|program| run(program, &[])).collect()
}

pub fn open_terminal(folder: &str) -> bool {
    let Some(mut child) = terminals(folder).into_iter().find_map(|mut command| command.spawn().ok()) else { return false };
    std::thread::spawn(move || child.wait());
    true
}

pub fn quit(desk: &mut Desk, tx: &mut Tx) {
    match &desk.handle {
        Some(handle) => handle.request_quit(),
        None => tx.quit(),
    }
}

pub fn menus() -> Vec<MenuItem<Desk>> {
    vec![
        item("File", "new-thread", "New Thread", "mod+n", Desk::new_thread),
        item("File", "open-folder", "Open Folder…", "mod+o", Desk::choose_folder),
        item("File", "add-repository", "Add Repository…", "", |desk, _| desk.add_repository()),
        item("File", "settings", "Settings…", "mod+,", |desk, _| desk.show_settings(Tab::General)),
        item("View", "search", "Search", "mod+k", Desk::toggle_palette),
        item("View", "sidebar", "Toggle Sidebar", "mod+b", Desk::toggle_sidebar),
        item("View", "changes", "Toggle Changes", "mod+shift+g", |desk, _| desk.toggle_panel()),
        item("Thread", "previous", "Previous Thread", "mod+alt+up", |desk, tx| desk.step_thread(-1, tx)),
        item("Thread", "next", "Next Thread", "mod+alt+down", |desk, tx| desk.step_thread(1, tx)),
        item("Thread", "stop", "Stop the Agent", "mod+.", |desk, _| desk.stop()),
    ]
}

pub fn close_window(desk: &mut Desk, tx: &mut Tx) -> CloseResponse {
    desk.save_session();
    let hides_in_tray = desk.tray.as_ref().is_some_and(|tray| tray.host_shown() != Some(false));
    if !hides_in_tray && !cfg!(target_os = "macos") {
        if desk.has_local_run() {
            desk.show(Overlay::Quit);
            return CloseResponse::Defer;
        }
        tx.quit();
    }
    CloseResponse::Close
}

pub fn before_quit(desk: &mut Desk, reason: QuitReason, _: &mut Tx) -> QuitResponse {
    if reason == QuitReason::SessionEnd || !desk.has_local_run() {
        return QuitResponse::Quit;
    }
    desk.show(Overlay::Quit);
    if let Some(handle) = &desk.handle {
        handle.open();
    }
    QuitResponse::Defer
}

pub type Placement = ((i32, i32), (u32, u32), f64, bool, bool, Option<((i32, i32), (u32, u32))>);

pub fn read_placement(saved: Placement) -> WindowPlacement {
    let (position, content_size, scale, maximized, full_screen, restore) = saved;
    WindowPlacement { position, content_size, scale, maximized, full_screen, restore, ..WindowPlacement::default() }
}

pub fn keep_placement(desk: &mut Desk, place: WindowPlacement, _: &mut Tx) -> bool {
    desk.placement = Some((place.position, place.content_size, place.scale, place.maximized, place.full_screen, place.restore));
    false
}
