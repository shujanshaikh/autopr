use std::f32::consts::{FRAC_PI_2, PI};

use rune::{Align, Color, Cx, El, Pixels, ScrollSpec, Side, Tx, col, el, icon, row, text, text_input};

use super::composer::{add_button, attachments, card, input, model_button, permission_button, send_button};
use super::icons;
use super::parts::{Item, hanging, icon_button, popover, separator, shimmer};
use super::theme::{Theme, mono, sans};
use super::thread::problem;
use crate::app::{Desk, Overlay, PickerAt, Tab};
use crate::model::place::Place;

fn dot(t: &Theme) -> Pixels {
    const SIZE: u32 = 24;
    const SCALE: f32 = SIZE as f32 / 6.0;
    let ink = if t.dark { 0xff } else { 0x00 };
    let mut bytes = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let distance = (x as f32 + 0.5 - SCALE * 3.0).hypot(y as f32 + 0.5 - SCALE * 3.0) / SCALE;
            let cover = ((1.2 - distance) / 0.4).clamp(0.0, 1.0);
            let alpha = cover * if t.dark { 0.17 } else { 0.16 };
            bytes.extend([ink, ink, ink, (alpha * 255.0).round() as u8]);
        }
    }
    Pixels::from_rgba(SIZE, SIZE, bytes)
}

pub fn page(desk: &Desk, t: &Theme, cx: &mut Cx<Desk>, width: f32) -> El {
    let (_, window) = cx.window_size();
    let height = (window / desk.look.scale - 56.0).max(0.0);
    let start = &desk.start;
    let column = (width - 48.0).min(736.0);
    let pattern = desk.dots(t.key, || dot(t));
    let grid =
        el().absolute(0.0, 0.0).size(width, height * 0.62).pixels_tile(&pattern, [6.0, 6.0]).mask_linear(PI, [(0.0, 1.0), (1.0, 0.0)]).a11y_hidden();
    let dense = el()
        .absolute(0.0, 0.0)
        .size(width, height * 0.45)
        .clip_rounded(0.0)
        .mask_linear(PI, [(0.0, 1.0), (1.0, 0.0)])
        .child(
            el().absolute(-3.0, -3.0)
                .size(width + 6.0, height * 0.45 + 6.0)
                .pixels_tile(&pattern, [6.0, 6.0])
                .mask_linear(FRAC_PI_2, [(0.0, 0.57), (0.3, 1.0), (1.0, 0.0)]),
        )
        .a11y_hidden();
    el().w_full().h_full().child(grid).child(dense).child(
        col().w_full().h_full().center().child(
            col()
                .w(column)
                .gap(8.0)
                .child(toolbar(desk, t))
                .child(
                    card(desk, t)
                        .children(attachments(t, &start.files))
                        .child(input(&start.composer, t, "Ask anything…").w_full().min_h(74.0).max_h(260.0).px(16.0).pt(14.0))
                        .child(bottom_bar(desk, t)),
                )
                .children(start.problem.as_ref().map(|words| problem(t, words)))
                .children(connect_hint(desk, t)),
        ),
    )
}

fn chip(t: &Theme, key: &str, glyph: &'static rune::Icon, label: El, chevron: bool) -> El {
    row()
        .key(key)
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .hover_fill(t.fg(0.05))
        .role("button")
        .child(icon(glyph, 14.0).color(t.muted))
        .child(label.color(t.muted))
        .children(chevron.then(|| icon(&icons::CHEVRON_DOWN, 14.0).color(t.muted.alpha(0.6))))
}

fn toolbar(desk: &Desk, t: &Theme) -> El {
    let place = desk.start_place();
    let known = desk.start_project();
    let ready = if place == Place::Boat { desk.projects_ready } else { desk.folders_ready || desk.computer.problem.is_some() };
    let label = match (known, place) {
        (Some(project), _) => project.name().to_owned(),
        (None, _) if !ready => "Loading".into(),
        (None, Place::Boat) => "Add a repository".into(),
        (None, Place::Computer) => "Open a folder".into(),
    };
    let glyph = if place == Place::Boat { &icons::SAILBOAT } else { &icons::MONITOR };
    let where_it_runs = chip(t, "places", glyph, text(place.label()).font(sans(13.0, 400.0)), true)
        .help("Where this thread runs")
        .on_press(|desk: &mut Desk| desk.show(Overlay::Places));
    let folder = chip(t, "projects", &icons::FOLDER, text(label).font(sans(13.0, 400.0)), true)
        .help(known.and_then(|project| project.path.clone()).unwrap_or_default())
        .on_press(|desk: &mut Desk, tx: &mut Tx| {
            if desk.start_project().is_some() {
                desk.show(Overlay::Projects);
            } else {
                desk.add_project(tx);
            }
        });
    let picks = place == Place::Boat || desk.start.worktree;
    let branch = known.filter(|project| place == Place::Boat || project.git).map(|_| {
        let chip = chip(t, "branches", &icons::GIT_BRANCH, text(desk.start_branch()).font(mono(12.0, 400.0)), picks);
        if picks { chip.on_press(|desk: &mut Desk| desk.show_branches()) } else { chip.help("The branch checked out in this folder") }
    });
    row().w_full().h(28.0).gap(2.0).center_y().child(where_it_runs).child(folder).child(el().grow(1.0)).children(branch)
}

fn branch_toggle(desk: &Desk, t: &Theme) -> Option<El> {
    let label = |words: String| text(words).font(sans(13.0, 400.0));
    if desk.start_place() == Place::Computer {
        desk.start_project().filter(|project| project.git)?;
        let worktree = desk.start.worktree;
        let (glyph, words) = if worktree { (&icons::GIT_BRANCH_PLUS, "New worktree") } else { (&icons::FOLDER, "Current folder") };
        let help = if worktree { "Works in its own copy on a new branch, so your folder stays as it is" } else { "Works right in this folder" };
        return Some(
            chip(t, "branch-mode", glyph, label(words.into()), false).help(help).on_press(move |desk: &mut Desk| desk.pick_worktree(!worktree)),
        );
    }
    let keep = desk.start.keep_branch;
    let words = if keep { format!("Work on {}", desk.start_branch()) } else { "New branch".into() };
    let glyph = if keep { &icons::GIT_BRANCH } else { &icons::GIT_BRANCH_PLUS };
    let toggle = chip(t, "branch-mode", glyph, label(words), false);
    let help = if keep { "Commit straight to this branch" } else { "Start a new branch for this thread" };
    Some(toggle.help(help).on_press(|desk: &mut Desk| desk.start.keep_branch = !desk.start.keep_branch))
}

fn bottom_bar(desk: &Desk, t: &Theme) -> El {
    let send = if desk.start.sending { shimmer(send_button(t, false, 32.0)) } else { send_button(t, true, 32.0) };
    let local = desk.start_place() == Place::Computer;
    row()
        .key("start-bar")
        .w_full()
        .h(48.0)
        .px(8.0)
        .gap(2.0)
        .center_y()
        .child(add_button(t))
        .child(model_button(desk, t, PickerAt::Start, 12.0))
        .children(branch_toggle(desk, t))
        .children(local.then(|| permission_button(desk, t, PickerAt::Start, 13.0)))
        .child(el().grow(1.0))
        .child(send)
}

pub fn places_menu(desk: &Desk, t: &Theme) -> El {
    let current = desk.start_place();
    let items = [Place::Computer, Place::Boat].map(|place| {
        let (glyph, detail) = match place {
            Place::Computer => (&icons::MONITOR, "Works in a folder here, with your own tools. Stops when Autopr quits"),
            Place::Boat if !desk.is_signed_in() => (&icons::SAILBOAT, "Sign in to run threads on your Boat account"),
            Place::Boat => (&icons::SAILBOAT, "Works on its own machine and keeps going when this computer is off"),
        };
        Item::new(place.label()).glyph(glyph).detail(detail).checked(t, place == current).build(t, move |desk, _| desk.pick_place(place))
    });
    hanging(popover(t, 320.0).key("places-menu").role("menu").padding(4.0).children(items), "places", Side::Top, Align::Start)
}

fn connect_hint(desk: &Desk, t: &Theme) -> Option<El> {
    let place = desk.start_place();
    let (words, label, tab) = if let Some(problem) = desk.computer.problem.as_deref().filter(|_| place == Place::Computer) {
        (problem, "See more", Tab::Sandboxes)
    } else if desk.harness_for(place).is_some_and(|harness| !harness.is_connected()) {
        ("Autopr runs on your own model key.", "Add a key", Tab::Models)
    } else if place == Place::Boat && desk.boat.loaded && !desk.boat.connected {
        ("Threads run on a machine in your Boat account.", "Connect Boat", Tab::Sandboxes)
    } else {
        return None;
    };
    Some(
        row()
            .w_full()
            .pt(4.0)
            .px(8.0)
            .gap(6.0)
            .center_y()
            .child(text(words).font(sans(12.0, 400.0)).color(t.muted))
            .child(text(label).font(sans(12.0, 500.0)).color(t.primary_text).role("button").on_press(move |desk: &mut Desk| desk.show_settings(tab))),
    )
}

pub fn search_box(desk: &Desk, t: &Theme, key: &str, placeholder: &str) -> El {
    row()
        .w_full()
        .h(36.0)
        .px(10.0)
        .gap(8.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .child(icon(&icons::SEARCH, 14.0).color(t.muted))
        .child(
            text_input(&desk.search, sans(13.0, 400.0))
                .key(key)
                .single_line()
                .grow(1.0)
                .color(t.fg)
                .caret(t.fg, t.primary.alpha(0.35))
                .label(placeholder)
                .placeholder(placeholder, t.muted.alpha(0.7))
                .autofocus()
                .on_edit(|desk: &mut Desk| &mut desk.search)
                .on_input_change(|desk: &mut Desk, _| desk.picked = 0),
        )
}

pub fn list(key: &str, height: f32) -> El {
    col().key(key).w_full().max_h(height).padding(4.0).scroll(ScrollSpec { stick_bottom: false })
}

fn matching(search: &str, name: &str) -> bool {
    let name = name.to_lowercase();
    search.to_lowercase().split_whitespace().all(|word| name.contains(word))
}

pub fn projects_menu(desk: &Desk, t: &Theme) -> El {
    let search = &desk.search.text;
    let chosen = desk.start_project().map(|project| project.project_id.clone());
    let place = desk.start_place();
    let known = desk.projects.iter().filter(|project| project.place() == place);
    let items =
        known.filter(|project| matching(search, &format!("{} {}", project.repo_full_name, project.path.as_deref().unwrap_or("")))).map(|project| {
            let id = project.project_id.clone();
            let current = chosen.as_ref() == Some(&project.project_id);
            let item = Item::new(if place == Place::Boat { project.repo_full_name.as_str() } else { project.name() });
            let item = match &project.path {
                Some(path) => item.detail(short_path(path)),
                None => item,
            };
            item.leading(super::parts::badge(t, project.name())).checked(t, current).build(t, move |desk, _| desk.pick_project(&id))
        });
    let add = if place == Place::Boat { "Add a repository" } else { "Open a folder" };
    let menu = popover(t, 300.0)
        .key("projects-menu")
        .child(search_box(desk, t, "projects-search", "Find a project"))
        .child(list("projects-list", 288.0).children(items))
        .child(
            col()
                .w_full()
                .padding(4.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], t.border)
                .child(Item::new(add).glyph(&icons::PLUS).build(t, |desk, tx| desk.add_project(tx))),
        );
    hanging(menu, "projects", Side::Top, Align::Start)
}

pub fn short_path(path: &str) -> String {
    let home = std::env::home_dir().map(|home| home.to_string_lossy().into_owned()).filter(|home| !home.is_empty());
    match home.and_then(|home| path.strip_prefix(&home).map(str::to_owned)) {
        Some(rest) => format!("~{rest}"),
        None => path.to_owned(),
    }
}

pub fn branches_menu(desk: &Desk, t: &Theme) -> El {
    let search = &desk.search.text;
    let chosen = desk.start_branch();
    let known = desk.start_project().and_then(|project| desk.start.branches.get(&project.project_id));
    let names = known.map(|known| known.names.as_slice()).unwrap_or(&[]);
    let items = names.iter().filter(|name| matching(search, name)).take(200).map(|name| {
        let pick = name.clone();
        Item::new(name.as_str()).glyph(&icons::GIT_BRANCH).checked(t, *name == chosen).build(t, move |desk, _| desk.pick_branch(&pick))
    });
    let note = known.and_then(|known| match (&known.problem, known.loading && names.is_empty()) {
        (Some(problem), _) => Some(problem.clone()),
        (None, true) => Some("Loading branches…".into()),
        _ => None,
    });
    let menu = popover(t, 300.0)
        .key("branches-menu")
        .child(search_box(desk, t, "branches-search", "Find a branch"))
        .children(note.map(|note| el().padding(12.0).child(text(note).font(sans(12.0, 400.0)).color(t.muted).wrap())))
        .child(list("branches-list", 288.0).children(items));
    hanging(menu, "branches", Side::Top, Align::End)
}

pub fn repository_dialog(desk: &Desk, t: &Theme) -> El {
    let state = &desk.repositories;
    let search = &desk.search.text;
    let connected = desk.github.login.is_some() && !desk.github.reconnect;
    let note = |words: &str| el().px(14.0).py(16.0).child(text(words).font(sans(13.0, 400.0)).color(t.muted).wrap());
    let body: El = if !connected {
        let words = if desk.github.reconnect {
            "Your GitHub connection needs to be renewed."
        } else {
            "Connect GitHub to pick a repository. It opens in your browser, then you come back here."
        };
        col().w_full().padding(16.0).gap(12.0).child(text(words).font(sans(13.0, 400.0)).color(t.muted).wrap()).child(row().child(
            super::parts::button(t, super::parts::Kind::Primary, "Connect GitHub", true).on_press(|desk: &mut Desk, tx: &mut Tx| {
                desk.connect(crate::app::Account2::Github, tx);
            }),
        ))
    } else if state.loading && state.found.is_empty() {
        note("Loading your repositories…")
    } else {
        let items = state.found.iter().filter(|repository| matching(search, &repository.full_name)).take(200).map(|repository| {
            let pick = repository.clone();
            let added = desk.projects.iter().any(|project| project.repo_full_name.eq_ignore_ascii_case(&repository.full_name));
            let busy = state.importing.as_deref() == Some(repository.full_name.as_str());
            let trailing = if busy {
                Some("Adding…")
            } else if added {
                Some("Added")
            } else {
                None
            };
            let item = Item::new(repository.full_name.as_str()).glyph(if repository.private { &icons::LOCK } else { &icons::BOOK });
            let item = match trailing {
                Some(words) => item.trailing(text(words).font(sans(11.0, 400.0)).color(t.muted)),
                None => item,
            };
            item.build(t, move |desk, _| desk.import(&pick))
        });
        list("repositories-list", 340.0).children(items)
    };
    let access = desk.github.install_url.as_ref().filter(|_| connected).map(|url| {
        let url = url.clone();
        col().w_full().padding(4.0).child(separator(t)).child(
            Item::new("Missing one? Change repository access on GitHub")
                .glyph(&icons::EXTERNAL_LINK)
                .build(t, move |_, tx| super::thread::open_link(&url, tx)),
        )
    });
    let card = popover(t, 480.0)
        .key("repositories")
        .role("dialog")
        .label("Add a repository")
        .modal(true, |desk: &mut Desk| desk.close_overlay())
        .child(
            row()
                .w_full()
                .h(44.0)
                .px(14.0)
                .center_y()
                .child(text("Add a repository").font(sans(14.0, 600.0)).color(t.fg).grow(1.0))
                .child(icon_button(t, &icons::X, 26.0, 14.0, "Close", t.muted).on_press(|desk: &mut Desk| desk.close_overlay())),
        )
        .children(connected.then(|| search_box(desk, t, "repositories-search", "Search your repositories")))
        .children(state.problem.as_ref().map(|problem| note(problem)))
        .child(body)
        .children(access);
    veil().child(card)
}

pub fn veil() -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).raise().center().backdrop_blur(4.0).fill(Color::srgb(0).alpha(0.2))
}
