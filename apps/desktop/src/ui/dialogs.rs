use rune::{Align, El, Side, SurfaceFit, Tx, col, el, icon, row, text, text_input};

use super::icons;
use super::parts::{Item, Kind, button, counts, dialog, field, hanging, heading, popover, separator, shortcut};
use super::theme::{Theme, mono, sans};
use crate::app::files::Picture;
use crate::app::open::OpenThread;
use crate::app::{Account2, Desk};
use crate::model::place::Place;

fn actions(t: &Theme, confirm: El) -> El {
    row()
        .w_full()
        .gap(8.0)
        .justify_end()
        .child(button(t, Kind::Quiet, "Cancel", true).on_press(|desk: &mut Desk| desk.close_overlay()))
        .child(confirm)
}

pub fn rename(desk: &Desk, t: &Theme, thread: &str) -> El {
    let (submit, press) = (thread.to_owned(), thread.to_owned());
    let input = text_input(&desk.entry, sans(13.0, 400.0))
        .key("rename")
        .single_line()
        .color(t.fg)
        .label("Thread title")
        .autofocus()
        .select_all_on_focus(true)
        .on_edit(|desk: &mut Desk| &mut desk.entry)
        .on_submit(move |desk: &mut Desk, _| desk.rename(&submit));
    dialog(
        t,
        420.0,
        [
            heading(t, "Rename thread", None),
            field(t, input),
            actions(t, button(t, Kind::Primary, "Rename", true).on_press(move |desk: &mut Desk| desk.rename(&press))),
        ],
    )
}

pub fn delete(desk: &Desk, t: &Theme, thread: &str) -> El {
    let id = thread.to_owned();
    let title = format!("Delete “{}”?", desk.title_of(thread));
    let worktree = desk.open.get(thread).and_then(|open| open.thread.as_ref()).is_none_or(|thread| thread.worktree);
    let detail = match Place::of(thread) {
        Place::Boat => "This deletes the conversation and its machine, with any work that was never pushed. It cannot be undone.",
        Place::Computer if worktree => {
            "This deletes the conversation. If it has its own worktree, that goes too, with any work that was never committed. Your folder stays as it is."
        }
        Place::Computer => "This deletes the conversation. The files in your folder stay as they are.",
    };
    dialog(
        t,
        420.0,
        [
            heading(t, &title, Some(detail)),
            actions(t, button(t, Kind::Danger, "Delete", true).on_press(move |desk: &mut Desk, tx: &mut Tx| desk.delete_thread(&id, tx))),
        ],
    )
}

pub fn disconnect(t: &Theme, account: Account2) -> El {
    let (title, detail) = match account {
        Account2::Github => ("Disconnect GitHub?", "The agent can't push or open pull requests until you connect again."),
        Account2::Boat => ("Disconnect Boat?", "Disconnecting stops Autopr from reaching the sandboxes on your Boat account."),
    };
    let confirm = button(t, Kind::Danger, "Disconnect", true).on_press(move |desk: &mut Desk| desk.disconnect(account));
    dialog(t, 420.0, [heading(t, title, Some(detail)), actions(t, confirm)])
}

pub fn remove_folder(desk: &Desk, t: &Theme, id: &str) -> El {
    let title = format!("Remove {}?", desk.project(id).map_or("this folder", |project| project.name()));
    let id = id.to_owned();
    let confirm = button(t, Kind::Danger, "Remove", true).on_press(move |desk: &mut Desk, tx: &mut Tx| desk.remove_folder(&id, tx));
    let detail =
        "This deletes its threads and their worktrees from Autopr, with any work in them that was never committed. The folder itself stays as it is.";
    dialog(t, 420.0, [heading(t, &title, Some(detail)), actions(t, confirm)])
}

pub fn quit(t: &Theme) -> El {
    let detail = "An agent is still working on this computer. Quitting stops it. What it did so far is kept, and you can continue later.";
    let confirm = button(t, Kind::Primary, "Quit anyway", true).on_press(|_: &mut Desk, tx: &mut Tx| tx.quit());
    dialog(t, 420.0, [heading(t, "Quit Autopr?", Some(detail)), actions(t, confirm)])
}

pub fn thread_menu(t: &Theme, open: &OpenThread) -> El {
    let id = open.id.clone();
    let status = open.git.as_ref();
    let thread = open.thread.as_ref();
    let branch = thread.and_then(|thread| thread.branch()).map(str::to_owned);
    let quiet = |words: String| text(words).font(sans(11.0, 400.0)).color(t.muted).truncate();
    let label = col()
        .w_full()
        .px(8.0)
        .pt(6.0)
        .pb(4.0)
        .gap(1.0)
        .child(text(open.title()).font(sans(13.0, 500.0)).color(t.fg).truncate())
        .children(branch.clone().map(|branch| text(branch).font(mono(11.0, 400.0)).color(t.muted).truncate()))
        .children(status.map(|status| quiet(status.describe())));
    let copy = |label: &str, glyph, words: String, said: &'static str| {
        Item::new(label).glyph(glyph).build(t, move |desk, tx| {
            tx.copy(words.clone());
            desk.close_overlay();
            desk.say(said, false);
        })
    };
    let changed = status.and_then(|status| status.line_counts());
    let changes = row().gap(8.0).center_y().children(changed.map(|(added, removed)| counts(t, added, removed, 11.0))).child(if open.panel {
        icon(&icons::CHECK, 14.0).color(t.fg)
    } else {
        quiet(shortcut("mod+shift+G"))
    });
    let refresh = id.clone();
    let autopilot = thread.filter(|thread| thread.pull_request.is_some()).map(|thread| {
        let (id, on) = (id.clone(), thread.autopilot.as_ref().is_some_and(|autopilot| autopilot.enabled));
        Item::new(if on { "Turn off autopilot" } else { "Turn on autopilot" })
            .glyph(&icons::EYE)
            .build(t, move |desk, _| desk.set_autopilot(&id, !on))
    });
    let pull_request = status.and_then(|status| status.pull_request.as_ref()).map(|pull_request| {
        let url = pull_request.url.clone();
        let item = Item::new("Open pull request")
            .glyph(&icons::EXTERNAL_LINK)
            .trailing(text(format!("#{}", pull_request.number)).font(mono(11.0, 400.0)).color(t.muted))
            .build(t, move |desk, tx| {
                desk.close_overlay();
                super::thread::open_link(&url, tx);
            });
        col().w_full().child(separator(t)).child(item)
    });
    let local = Place::of(&id) == Place::Computer;
    let path = thread.filter(|_| !local).map(|thread| format!("/project/{}/thread/{id}", thread.project_id));
    let folder = thread.and_then(|thread| thread.work_dir.clone()).map(|folder| {
        let words = folder.clone();
        let show = Item::new("Show folder").glyph(&icons::FOLDER).build(t, move |desk, tx| {
            desk.close_overlay();
            if tx.open_path(&folder).is_err() {
                desk.say("Could not open that folder.", true);
            }
        });
        let place = words.clone();
        let terminal = Item::new("Open in terminal").glyph(&icons::TERMINAL).build(t, move |desk, _| {
            desk.close_overlay();
            if !crate::native::open_terminal(&place) {
                desk.say("Could not find a terminal to open.", true);
            }
        });
        [show, terminal, copy("Copy folder path", &icons::COPY, words, "Folder path copied")]
    });
    let menu = popover(t, 288.0)
        .key("thread-actions")
        .role("menu")
        .padding(4.0)
        .child(label)
        .child(separator(t))
        .child(Item::new("Changes").glyph(&icons::DIFF).trailing(changes).build(t, |desk, _| {
            desk.close_overlay();
            desk.toggle_panel();
        }))
        .child(Item::new("Refresh Git status").glyph(&icons::REFRESH).disabled(open.git_loading).build(t, move |desk, _| {
            desk.close_overlay();
            desk.recheck_git(&refresh);
        }))
        .children(autopilot)
        .children(pull_request)
        .child(separator(t))
        .children(branch.map(|branch| copy("Copy branch name", &icons::GIT_BRANCH, branch, "Branch name copied")))
        .children(folder.into_iter().flatten())
        .child(copy("Copy app link", &icons::CHAIN, format!("autopr://thread/{id}"), "Link copied"))
        .children(path.map(|path| {
            Item::new("Open on the web").glyph(&icons::GLOBE).build(t, move |desk, tx| {
                desk.close_overlay();
                desk.open_web(&path, tx);
            })
        }));
    hanging(menu, "thread-menu", Side::Bottom, Align::End)
}

pub fn picture(desk: &Desk, name: &str) -> Option<El> {
    let Some(Picture::Ready(image)) = desk.shown.get(name) else { return None };
    let shown = el().w_full().h_full().pixels_fit(image.pixels(), SurfaceFit::Fit);
    Some(
        super::start::veil()
            .padding(32.0)
            .role("dialog")
            .label("Image")
            .modal(true, |desk: &mut Desk| desk.close_overlay())
            .on_press(|desk: &mut Desk| desk.close_overlay())
            .child(shown),
    )
}
