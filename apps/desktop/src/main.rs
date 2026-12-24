#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod model;
mod native;
mod net;
mod ui;

use rune::credentials::Credentials;
use rune::prefs::Prefs;
use rune::{App, AppSpec, Titlebar};

use app::{APP_ID, Desk};
use net::config::{Config, URL_SCHEME};
use net::service::Service;

const FONTS: &[&[u8]] = &[include_bytes!("../assets/fonts/Inter.ttf"), include_bytes!("../assets/fonts/JetBrainsMono.ttf")];

#[cfg(target_os = "macos")]
const FAMILIES: (&str, &str) = ("system-ui", "ui-monospace");
#[cfg(not(target_os = "macos"))]
const FAMILIES: (&str, &str) = ("Inter", "JetBrains Mono");

type Scene = (&'static str, fn(&mut Desk));

#[cfg(feature = "inspect")]
const SCENES: &[Scene] = app::demo::SCENES;
#[cfg(not(feature = "inspect"))]
const SCENES: &[Scene] = &[];

fn main() {
    rune::handoff::Handoff::new().init();
    let headless = rune::is_headless();
    rune::set_app_id(APP_ID);
    rune::url_schemes([URL_SCHEME]);
    if !headless {
        if !rune::single_instance(APP_ID) {
            return;
        }
        native::register_notifications();
    }
    let prefs = if headless { Prefs::memory() } else { Prefs::open(APP_ID) };
    let placement = prefs.get("window").map(native::read_placement);
    let spec = AppSpec::<Desk> {
        min_size: Some((720.0, 480.0)),
        on_key: Some(Desk::on_key),
        scenes: SCENES,
        fonts: FONTS,
        families: FAMILIES,
        ..AppSpec::new("Autopr", (1280.0, 820.0), || Desk::new(Prefs::memory()), ui::shell::view)
    };
    let mut window = App::new(spec)
        .srgb_blend(true)
        .titlebar(Titlebar::new(48.0).traffic_lights(20.0, 18.0).own_frame(true))
        .keep_running()
        .on_placement(native::keep_placement)
        .on_close_request(native::close_window)
        .on_quit_request_with_reason(native::before_quit)
        .on_quit(|desk: &mut Desk, _| desk.save_session())
        .on_open_url(Desk::open_link)
        .on_open_files(Desk::open_paths)
        .on_focus(Desk::window_focused);
    if let Some(placement) = placement {
        window = window.window_placement(placement);
    }
    let window = native::menus().into_iter().fold(window, App::menu_item);
    let handle = window.handle();
    if !headless {
        native::follow_notification_clicks(handle.clone());
    }
    let (start, ready) = (handle.clone(), handle);
    window
        .init(move || {
            let mut desk = Desk::new(prefs);
            if headless {
                return desk;
            }
            desk.handle = Some(start.clone());
            let config = Config::load().unwrap_or_else(|problem| {
                desk.broken = Some(problem);
                Config::default()
            });
            match Service::new(config, start, Credentials::system()) {
                Ok(service) => desk.service = Some(service),
                Err(problem) => desk.broken = Some(problem),
            }
            desk.begin();
            desk
        })
        .on_ready(move |_| {
            rune::handoff::signal_ready();
            ready.update(Desk::window_ready);
        })
        .run();
}
