use rune::{Align, Color, El, Side, Tx, el, icon, row, text, text_input};

use super::icons;
use super::parts::{Item, Kind, button, dialog, field, hanging, icon_button, popover, spinner};
use super::theme::{Theme, mono, sans};
use crate::app::open::OpenThread;
use crate::app::{Desk, Overlay};
use crate::model::git::{GitAction, Operation, Tone, next_step};

fn glyph(action: GitAction) -> &'static rune::Icon {
    match action {
        GitAction::Commit => &icons::GIT_COMMIT,
        GitAction::Push | GitAction::CommitPush => &icons::UPLOAD,
        GitAction::Pull => &icons::DOWNLOAD,
        GitAction::ViewPr => &icons::EXTERNAL_LINK,
        GitAction::CreatePr | GitAction::PushCreatePr | GitAction::CommitPushCreatePr => &icons::GIT_PULL_REQUEST,
    }
}

pub fn split_button(desk: &Desk, t: &Theme, open: &OpenThread) -> Option<El> {
    open.thread.as_ref()?;
    let status = open.status();
    let resolution = open.git_actions();
    let step = next_step(&resolution, status);
    let running =
        open.operation.as_ref().filter(|operation| operation.running()).and_then(|operation| GitAction::from_id(&operation.requested_action));
    let known = open.thread.as_ref().and_then(|thread| thread.pull_request.as_ref()).filter(|_| status.is_none());
    let (action, label) = match known {
        Some(pull_request) => (Some(GitAction::ViewPr), format!("PR #{}", pull_request.number)),
        None => (resolution.primary, step.label.clone()),
    };
    let blocked = action.filter(|_| known.is_none()).and_then(|action| resolution.reason(action)).map(str::to_owned);
    let ship = step.tone == Tone::Ship && known.is_none() && blocked.is_none();
    let (fill, ink, edge, hover) = if ship {
        (t.fg, t.bg, Color::TRANSPARENT, t.fg(0.88))
    } else {
        (Color::TRANSPARENT, t.fg(if action.is_some() && blocked.is_none() { 0.95 } else { 0.5 }), t.fg(0.1), t.fg(0.06))
    };
    let lead = match running {
        Some(_) => spinner(14.0, ink),
        None => icon(action.map_or(&icons::GIT_BRANCH, glyph), 14.0).color(ink),
    };
    let words = running.map_or(label, |action| action.busy_label().to_owned());
    let main = row()
        .h_full()
        .px(12.0)
        .gap(6.0)
        .center_y()
        .corners([8.0, 0.0, 0.0, 8.0])
        .role("button")
        .label(words.as_str())
        .help(blocked.clone().or(resolution.primary_reason.clone().filter(|_| known.is_none())).or(step.detail.clone()).unwrap_or_default())
        .child(lead)
        .child(text(words).font(sans(14.0, 500.0)).color(ink))
        .children(step.detail.filter(|_| ship && running.is_none()).map(|detail| text(detail).font(sans(12.0, 400.0)).color(ink.alpha(0.65))));
    let main = match action.filter(|_| running.is_none() && blocked.is_none()) {
        Some(action) => main.hover_fill(hover).on_press(move |desk: &mut Desk, tx: &mut Tx| desk.git_action(action, tx)),
        None => main,
    };
    let lit = matches!(desk.overlay, Some(Overlay::Git));
    let more = el()
        .key("git-menu")
        .size(28.0, 30.0)
        .center()
        .corners([0.0, 8.0, 8.0, 0.0])
        .border_sides([0.0, 0.0, 0.0, 1.0], if ship { t.bg.alpha(0.2) } else { t.fg(0.1) })
        .fill(if lit { hover } else { Color::TRANSPARENT })
        .hover_fill(hover)
        .role("button")
        .label("Git actions")
        .on_press(|desk: &mut Desk| desk.show(Overlay::Git))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(ink.alpha(0.7)));
    Some(row().h(32.0).center_y().radius(8.0).fill(fill).border(1.0, edge).child(main).child(more))
}

pub fn menu(t: &Theme, open: &OpenThread) -> El {
    let resolution = open.git_actions();
    let busy = open.operation.as_ref().is_some_and(Operation::running);
    let items = GitAction::ALL.map(|action| {
        let reason = if busy { Some("Another Git action is running.") } else { resolution.reason(action) };
        let item = Item::new(action.label()).glyph(glyph(action)).disabled(reason.is_some());
        let item = match reason {
            Some(reason) => item.detail(reason),
            None => item,
        };
        item.build(t, move |desk, tx| desk.git_action(action, tx))
    });
    hanging(popover(t, 288.0).key("git-actions").role("menu").padding(4.0).children(items), "git-menu", Side::Bottom, Align::End)
}

pub fn commit_dialog(desk: &Desk, t: &Theme, action: GitAction) -> El {
    let send = move |desk: &mut Desk| {
        let message = desk.entry.text.trim().to_owned();
        desk.run_git(action, Some(message), None);
    };
    let input = text_input(&desk.entry, sans(13.0, 400.0))
        .key("commit-message")
        .min_h(72.0)
        .color(t.fg)
        .label("Commit message")
        .placeholder("Commit message", t.muted.alpha(0.7))
        .autofocus()
        .on_edit(|desk: &mut Desk| &mut desk.entry);
    dialog(
        t,
        420.0,
        [
            row()
                .gap(8.0)
                .center_y()
                .child(icon(glyph(action), 16.0).color(t.fg(0.8)))
                .child(text(action.label()).font(sans(15.0, 600.0)).color(t.fg)),
            text("Add an optional commit message, or leave it blank to generate one.").font(sans(13.0, 400.0)).color(t.muted).wrap(),
            field(t, input).py(8.0).items_start(),
            row()
                .w_full()
                .gap(8.0)
                .justify_end()
                .child(button(t, Kind::Quiet, "Cancel", true).on_press(|desk: &mut Desk| desk.close_overlay()))
                .child(button(t, Kind::Primary, action.label(), true).on_press(send)),
        ],
    )
}

pub fn progress(t: &Theme, open: &OpenThread) -> Option<El> {
    let operation = open.operation.as_ref().filter(|operation| open.operation_hidden.as_ref() != Some(&operation.operation_id))?;
    let action = GitAction::from_id(&operation.requested_action)?;
    let title = if operation.running() {
        action.pending_label().to_owned()
    } else if operation.failed() {
        format!("{} failed", action.label())
    } else {
        match operation.pull_request_number {
            Some(number) => format!("Pull request #{number} is ready"),
            None => format!("{} finished", action.label()),
        }
    };
    let mark = if operation.running() {
        spinner(16.0, t.fg(0.7))
    } else if operation.failed() {
        icon(&icons::CIRCLE_X, 16.0).color(t.danger)
    } else {
        icon(&icons::CIRCLE_CHECK, 16.0).color(t.good)
    };
    let detail = operation
        .failure
        .as_ref()
        .map(|failure| text(&failure.message).font(sans(12.0, 400.0)).color(t.danger).wrap_anywhere().selectable(true))
        .or_else(|| {
            operation
                .commit_message
                .as_ref()
                .filter(|message| !message.is_empty())
                .map(|message| text(message).font(sans(12.0, 400.0)).color(t.muted).truncate())
        });
    let link = operation.pull_request_url.clone().map(|url| {
        row().child(button(t, Kind::Quiet, "View pull request", true).on_press(move |desk: &mut Desk, tx: &mut Tx| {
            super::thread::open_link(&url, tx);
            desk.hide_operation();
        }))
    });
    let retry = operation.failure.as_ref().filter(|failure| failure.retryable).map(|_| {
        let (message, id) = (operation.commit_message.clone(), operation.operation_id.clone());
        row()
            .child(button(t, Kind::Quiet, "Try again", true).on_press(move |desk: &mut Desk| desk.run_git(action, message.clone(), Some(id.clone()))))
    });
    Some(
        popover(t, 380.0)
            .pin(None, Some(60.0), Some(12.0), None)
            .raise()
            .padding(14.0)
            .gap(8.0)
            .role("status")
            .child(
                row()
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(mark)
                    .child(text(title).font(sans(13.0, 500.0)).color(t.fg).truncate().grow(1.0).shrink())
                    .child(icon_button(t, &icons::X, 22.0, 12.0, "Hide", t.muted).on_press(|desk: &mut Desk| desk.hide_operation())),
            )
            .children(operation.branch.as_ref().map(|branch| {
                row()
                    .w_full()
                    .gap(6.0)
                    .center_y()
                    .child(icon(&icons::GIT_BRANCH, 12.0).color(t.muted))
                    .child(text(branch).font(mono(11.5, 400.0)).color(t.muted).truncate().shrink())
            }))
            .children(detail)
            .children(link)
            .children(retry),
    )
}
