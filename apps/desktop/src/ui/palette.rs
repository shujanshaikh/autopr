use rune::{El, Key, ScrollSpec, Tx, col, el, icon, row, text, text_input};

use super::icons;
use super::parts::{popover, shortcut};
use super::theme::{Theme, sans};
use crate::app::{Desk, Tab};
use crate::model::thread::ThreadRow;

pub const SEARCH: &str = "palette-search";

#[derive(Clone)]
enum Choice {
    New,
    AddRepository,
    OpenFolder,
    Settings(Tab),
    Thread(String),
    Project(String),
}

struct Hit {
    section: &'static str,
    glyph: &'static rune::Icon,
    label: String,
    trailing: String,
    choice: Choice,
}

fn found(search: &str, words: &str) -> bool {
    let words = words.to_lowercase();
    search.split_whitespace().all(|word| words.contains(word))
}

fn hits(desk: &Desk) -> Vec<Hit> {
    let search = desk.search.text.trim().to_lowercase();
    let action = |glyph, label: &str, keys: &str, choice| Hit { section: "Actions", glyph, label: label.into(), trailing: shortcut(keys), choice };
    let actions = [
        action(&icons::COMPOSE, "New thread", "mod+N", Choice::New),
        action(&icons::SETTINGS, "Settings", "mod+,", Choice::Settings(Tab::General)),
        action(&icons::FOLDER, "Open a folder", "mod+O", Choice::OpenFolder),
        action(&icons::PLUS, "Add a repository", "", Choice::AddRepository),
        action(&icons::CONTRAST, "Appearance", "", Choice::Settings(Tab::Appearance)),
        action(&icons::KEY, "Model keys", "", Choice::Settings(Tab::Models)),
        action(&icons::GIT_HUB, "GitHub connection", "", Choice::Settings(Tab::Github)),
    ];
    let shown = if search.is_empty() { 2 } else { actions.len() };
    let mut list: Vec<Hit> = actions.into_iter().take(shown).filter(|hit| found(&search, &hit.label)).collect();
    let project = |id: &str| desk.project(id).map(|project| project.name().to_owned()).unwrap_or_default();
    let mut threads: Vec<&ThreadRow> = desk.sidebar.threads.iter().filter(|thread| found(&search, &thread.title)).collect();
    for thread in desk.sidebar.boat.found.iter().chain(&desk.sidebar.computer.found) {
        if !threads.iter().any(|known| known.thread_id == thread.thread_id) {
            threads.push(thread);
        }
    }
    threads.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
    list.extend(threads.into_iter().take(50).map(|thread| Hit {
        section: "Threads",
        glyph: if thread.pilot.is_some() { &icons::PLANE } else { &icons::CHAT },
        label: thread.title.clone(),
        trailing: project(&thread.project_id),
        choice: Choice::Thread(thread.thread_id.clone()),
    }));
    if !search.is_empty() {
        list.extend(desk.projects.iter().filter(|project| found(&search, &project.repo_full_name)).map(|project| Hit {
            section: "New thread in",
            glyph: &icons::FOLDER,
            label: project.repo_full_name.clone(),
            trailing: String::new(),
            choice: Choice::Project(project.project_id.clone()),
        }));
    }
    list
}

fn run(desk: &mut Desk, choice: &Choice, tx: &mut Tx) {
    match choice {
        Choice::New => desk.new_thread(tx),
        Choice::AddRepository => desk.add_repository(),
        Choice::OpenFolder => desk.choose_folder(tx),
        Choice::Settings(tab) => desk.show_settings(*tab),
        Choice::Thread(id) => desk.open_thread(id, tx),
        Choice::Project(id) => {
            desk.pick_project(id);
            desk.new_thread(tx);
        }
    }
}

pub fn view(desk: &Desk, t: &Theme) -> El {
    let hits = hits(desk);
    let picked = desk.picked.min(hits.len().saturating_sub(1));
    let count = hits.len();
    let chosen = hits.get(picked).map(|hit| hit.choice.clone());
    let mut rows = Vec::with_capacity(hits.len() + 3);
    let mut section = "";
    for (index, hit) in hits.into_iter().enumerate() {
        if hit.section != section {
            section = hit.section;
            rows.push(el().px(8.0).pt(8.0).pb(4.0).child(text(section).font(sans(12.0, 500.0)).color(t.muted)));
        }
        let choice = hit.choice;
        rows.push(
            row()
                .key(format!("hit-{index}"))
                .w_full()
                .h(36.0)
                .px(8.0)
                .gap(8.0)
                .center_y()
                .radius(6.0)
                .fill(if index == picked { t.pick } else { rune::Color::TRANSPARENT })
                .role("option")
                .a11y_selected(index == picked)
                .label(hit.label.as_str())
                .on_hover_change(move |desk: &mut Desk, inside, _| {
                    if inside {
                        desk.picked = index;
                    }
                })
                .on_press(move |desk: &mut Desk, tx: &mut Tx| run(desk, &choice, tx))
                .child(icon(hit.glyph, 16.0).color(t.muted))
                .child(text(hit.label).font(sans(14.0, 400.0)).color(t.fg).truncate().grow(1.0).shrink())
                .child(text(hit.trailing).font(sans(12.0, 400.0)).color(t.muted.alpha(0.7))),
        );
    }
    if rows.is_empty() {
        rows.push(el().w_full().h(120.0).center().child(text("Nothing found").font(sans(13.0, 400.0)).color(t.muted)));
    }
    let field = text_input(&desk.search, sans(13.0, 400.0))
        .key(SEARCH)
        .single_line()
        .grow(1.0)
        .color(t.fg)
        .caret(t.fg, t.primary.alpha(0.35))
        .label("Search threads and actions")
        .placeholder("Search threads and actions…", t.muted.alpha(0.7))
        .autofocus()
        .on_edit(|desk: &mut Desk| &mut desk.search)
        .on_input_change(|desk: &mut Desk, _| desk.search_threads())
        .on_input_key(move |desk: &mut Desk, event, tx| {
            match event.key {
                Key::Down => desk.picked = (picked + 1) % count.max(1),
                Key::Up => desk.picked = (picked + count.max(1) - 1) % count.max(1),
                Key::Enter => {
                    if let Some(choice) = &chosen {
                        run(desk, choice, tx);
                    }
                }
                Key::Tab => {
                    let words = desk.search.text.to_owned();
                    desk.new_thread(tx);
                    if !words.trim().is_empty() {
                        desk.start.composer = rune::TextEdit::new(words);
                    }
                }
                _ => return false,
            }
            tx.scroll_into_view(format!("hit-{}", desk.picked));
            true
        });
    let card = popover(t, 512.0)
        .key("palette")
        .role("dialog")
        .label("Command palette")
        .modal(true, |desk: &mut Desk| desk.close_overlay())
        .child(
            row()
                .w_full()
                .h(34.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
                .child(icon(&icons::SEARCH, 16.0).color(t.muted))
                .child(field),
        )
        .child(col().key("palette-list").w_full().max_h(388.0).padding(6.0).scroll(ScrollSpec { stick_bottom: false }).children(rows))
        .child(
            row()
                .w_full()
                .h(34.0)
                .px(12.0)
                .center_y()
                .border_sides([1.0, 0.0, 0.0, 0.0], t.border)
                .child(text("Tab starts a new thread with what you typed").font(sans(12.0, 400.0)).color(t.muted)),
        );
    super::start::veil().child(col().h_full().child(el().h_frac(0.18)).child(card))
}
