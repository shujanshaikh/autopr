use rune::{Align, El, Side, SurfaceFit, Tx, col, el, icon, row, text, text_input};

use super::icons;
use super::parts::{Item, Kind, button, counts, dialog, field, hanging, heading, popover, separator, shortcut};
use super::theme::{Theme, mono, sans};
use crate::app::files::Picture;
use crate::app::open::OpenThread;
use crate::app::{Account2, Desk};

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
    dialog(
        t,
        420.0,
        [
            heading(t, &title, Some("This deletes the conversation and its machine, with any work that was never pushed. It cannot be undone.")),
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
    let path = thread.map(|thread| format!("/project/{}/thread/{id}", thread.project_id));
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
