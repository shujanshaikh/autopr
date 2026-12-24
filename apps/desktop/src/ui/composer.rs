use rune::{Align, Color, Cursor, El, Key, KeyEvent, ScrollSpec, Side, SurfaceFit, Tx, col, el, icon, row, text, text_input};

use super::icons;
use super::parts::{Item, Kind, button, hanging, icon_button, popover, provider_logo, shortcut, spinner};
use super::theme::{Theme, mono, sans};
use crate::app::files::{Attachment, Upload};
use crate::app::open::OpenThread;
use crate::app::turn::Send;
use crate::app::{COMPOSER, Desk, Overlay, PickerAt};
use crate::model::models::effort_label;
use crate::model::place::{Permission, Place};

fn wanted(desk: &Desk, event: &KeyEvent, busy: bool) -> Option<Send> {
    let mods = event.mods;
    let send = |words: String| if words == "interrupt" { Send::Interrupt } else { Send::Queue };
    if mods.cmd && mods.alt {
        return Some(Send::Queue);
    }
    if !busy {
        return Some(if mods.cmd { Send::Interrupt } else { Send::Queue });
    }
    if mods.cmd {
        return Some(send(desk.preference("modEnterBehavior", "interrupt")));
    }
    if mods.alt {
        return Some(send(desk.preference("altEnterBehavior", "queue")));
    }
    match desk.preference("enterBehavior", "queue").as_str() {
        "newline" => None,
        words => Some(send(words.to_owned())),
    }
}

fn on_key(desk: &mut Desk, event: &KeyEvent, tx: &mut Tx) -> bool {
    if event.key != Key::Enter || event.mods.shift {
        return false;
    }
    let waiting = desk.current().filter(|open| open.composer.text.trim().is_empty() && open.files.is_empty()).and_then(OpenThread::approval);
    if let Some(waiting) = waiting.filter(|_| event.mods.cmd).map(|approval| approval.id.clone()) {
        desk.answer(&waiting, "once");
        return true;
    }
    let busy = desk.current().is_some_and(|open| open.is_busy(crate::app::now_ms()));
    let Some(how) = wanted(desk, event, busy) else { return false };
    desk.submit(how, tx);
    true
}

pub fn input(edit: &rune::TextEdit, t: &Theme, placeholder: &str) -> El {
    col()
        .key("message")
        .min_w(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .cursor(Cursor::Text)
        .on_press(|_: &mut Desk, tx: &mut Tx| tx.focus(COMPOSER, false))
        .child(words(edit, t, placeholder))
}

fn words(edit: &rune::TextEdit, t: &Theme, placeholder: &str) -> El {
    text_input(edit, rune::TextStyle { line_height: 22.75, ..sans(14.0, 400.0) })
        .key(COMPOSER)
        .w_full()
        .color(t.fg)
        .placeholder(placeholder, t.muted.alpha(0.6))
        .caret(t.fg, t.primary.alpha(0.35))
        .label("Message")
        .on_edit(Desk::composer_mut)
        .on_input_key(on_key)
        .on_input_paste(|desk: &mut Desk, content, _| desk.paste(content))
}

fn waiting_hint() -> &'static str {
    if cfg!(target_os = "macos") { "⌘Return allows this once" } else { "Ctrl+Enter allows this once" }
}

fn mid_run_hint(desk: &Desk) -> &'static str {
    match desk.preference("enterBehavior", "queue").as_str() {
        "interrupt" => "Interrupt with a follow-up",
        "newline" => "Write a follow-up",
        _ if cfg!(target_os = "macos") => "Queue a follow-up · ⌘Return to interrupt",
        _ => "Queue a follow-up · Ctrl+Enter to interrupt",
    }
}

pub fn send_button(t: &Theme, ready: bool, size: f32) -> El {
    let button = el()
        .size(size, size)
        .center()
        .radius(6.0)
        .fill(t.primary)
        .role("button")
        .label("Send")
        .child(icon(&icons::ARROW_UP, 14.0).color(t.on_primary));
    if ready {
        button.hover_fill(t.primary.mix(t.fg, 0.12)).press_scale(0.96).on_press(|desk: &mut Desk, tx: &mut Tx| desk.submit(Send::Queue, tx))
    } else {
        button.disabled(true)
    }
}

fn stop_button(t: &Theme) -> El {
    el().size(30.0, 30.0)
        .center()
        .radius(6.0)
        .fill(t.fg)
        .role("button")
        .label("Stop the agent")
        .help("Stop the agent")
        .hover_fill(t.fg(0.88))
        .on_press(|desk: &mut Desk| desk.stop())
        .child(icon(&icons::STOP, 14.0).color(t.bg))
}

pub fn add_button(t: &Theme) -> El {
    icon_button(t, &icons::PLUS, 30.0, 16.0, "Add photos and videos", t.muted).on_press(|desk: &mut Desk, tx: &mut Tx| desk.choose_files(tx))
}

pub fn attachments(t: &Theme, files: &[Attachment]) -> Option<El> {
    if files.is_empty() {
        return None;
    }
    let tiles = files.iter().map(|file| {
        let id = file.id.clone();
        let picture = file.picture.as_ref().map(|image| el().size(56.0, 56.0).radius(8.0).pixels_fit(image.pixels(), SurfaceFit::Fill));
        let video = file.media_type.starts_with("video/").then(|| {
            row()
                .h_full()
                .pl(12.0)
                .pr(28.0)
                .gap(8.0)
                .center_y()
                .child(icon(&icons::PLAY, 14.0).color(t.muted))
                .child(text(&file.name).font(sans(12.0, 400.0)).color(t.fg(0.85)).max_w(180.0).truncate())
        });
        let cover = |fill: Color, child: El| el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).radius(8.0).center().fill(fill).child(child);
        let state = match &file.upload {
            Upload::Sending => Some(cover(t.panel.alpha(0.7), spinner(16.0, t.muted)).label("Uploading")),
            Upload::Failed(problem) => Some(cover(t.danger.alpha(0.15), icon(&icons::CIRCLE_ALERT, 16.0).color(t.danger)).help(problem.as_str())),
            Upload::Ready(_) => None,
        };
        el().key(format!("file-{}", file.id))
            .h(56.0)
            .min_w(56.0)
            .radius(8.0)
            .fill(t.fg(0.05))
            .border(1.0, t.border)
            .hover_group()
            .help(file.name.as_str())
            .children(picture)
            .children(video)
            .children(state)
            .child(
                el().pin(None, Some(4.0), Some(4.0), None)
                    .size(20.0, 20.0)
                    .center()
                    .radius(10.0)
                    .fill(t.panel.alpha(0.9))
                    .border(1.0, t.border)
                    .group_opacity(0.0, 1.0)
                    .role("button")
                    .label(format!("Remove {}", file.name))
                    .on_press(move |desk: &mut Desk| desk.detach(&id))
                    .child(icon(&icons::X, 12.0).color(t.muted)),
            )
    });
    Some(row().w_full().px(12.0).pt(12.0).gap(8.0).flex_wrap().children(tiles))
}

pub fn card(desk: &Desk, t: &Theme) -> El {
    col()
        .key("message-card")
        .w_full()
        .on_drop_files(|desk: &mut Desk, paths, tx| desk.drop_paths(paths, tx))
        .on_drop_hover(|desk: &mut Desk, over, _| desk.dropping = over)
        .radius(10.0)
        .fill(t.soft)
        .border(1.0, if desk.dropping { t.primary } else { t.fg(0.08) })
        .shadow(12.0, 32.0, Color::srgb(0).alpha(if t.dark { 0.5 } else { 0.08 }))
}

pub fn model_button(desk: &Desk, t: &Theme, at: PickerAt, size: f32) -> El {
    let model = desk.model_at(at);
    let effort = desk.effort_at(at).map(|effort| effort_label(&effort));
    let label = model.map_or_else(
        || if desk.harness_for(desk.place_at(at)).is_none() { "Models" } else { "Add a model key" }.to_owned(),
        |model| model.label.clone(),
    );
    row()
        .key("model")
        .h(28.0)
        .px(6.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .hover_fill(t.fg(0.05))
        .role("button")
        .label("Choose a model")
        .on_press(move |desk: &mut Desk| desk.show_models(at))
        .children(model.map(|model| provider_logo(model.provider, 16.0).color(if at == PickerAt::Start { t.fg } else { t.muted })))
        .child(text(label).font(sans(size, 500.0)).color(t.fg(0.9)))
        .children(effort.map(|effort| text(effort).font(sans(size, 500.0)).color(t.muted.alpha(0.7))))
        .child(icon(&icons::CHEVRON_UP, 12.0).color(t.muted.alpha(0.6)))
}

fn permission_icon(mode: Permission) -> &'static rune::Icon {
    match mode {
        Permission::Ask => &icons::LOCK,
        Permission::Edits => &icons::PENCIL,
        Permission::Full => &icons::ALERT_TRIANGLE,
    }
}

pub fn permission_button(desk: &Desk, t: &Theme, at: PickerAt, size: f32) -> El {
    let mode = desk.permission_at(at);
    let ink = if mode == Permission::Full { t.warn } else { t.muted };
    row()
        .key("permission")
        .h(28.0)
        .px(6.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .hover_fill(t.fg(0.05))
        .role("button")
        .label(format!("Permissions: {}", mode.label()))
        .help(mode.detail())
        .on_press(move |desk: &mut Desk| desk.show(Overlay::Permissions(at)))
        .child(icon(permission_icon(mode), 14.0).color(ink))
        .child(text(mode.label()).font(sans(size, 400.0)).color(ink))
}

pub fn permission_menu(desk: &Desk, t: &Theme, at: PickerAt) -> El {
    let current = desk.permission_at(at);
    let items = Permission::ALL.map(|mode| {
        let item = Item::new(mode.label()).glyph(permission_icon(mode)).detail(mode.detail()).checked(t, mode == current);
        item.build(t, move |desk, _| desk.pick_permission(at, mode))
    });
    hanging(popover(t, 320.0).key("permission-menu").role("menu").padding(4.0).children(items), "permission", Side::Top, Align::Start)
}

fn approval(t: &Theme, open: &OpenThread) -> Option<El> {
    let approval = open.approval()?;
    let more = open.thread.as_ref().map_or(0, |thread| thread.approvals.len()) - 1;
    let answer = |label: &str, kind: Kind, answer: &'static str| {
        let id = approval.id.clone();
        button(t, kind, label, true).on_press(move |desk: &mut Desk| desk.answer(&id, answer))
    };
    Some(
        col()
            .key(format!("approval-{}", approval.id))
            .w_full()
            .mb(8.0)
            .padding(14.0)
            .gap(10.0)
            .radius(10.0)
            .fill(t.soft)
            .border(1.0, t.warn.alpha(0.45))
            .role("alertdialog")
            .label(approval.title.as_str())
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(text(&approval.title).font(sans(13.0, 500.0)).color(t.fg).grow(1.0))
                    .children((more > 0).then(|| text(format!("{more} more waiting")).font(sans(12.0, 400.0)).color(t.muted))),
            )
            .child(
                col()
                    .w_full()
                    .max_h(180.0)
                    .px(12.0)
                    .py(8.0)
                    .radius(8.0)
                    .fill(t.fg(0.05))
                    .scroll(ScrollSpec { stick_bottom: false })
                    .child(text(&approval.detail).font(mono(12.0, 400.0)).color(t.fg(0.9)).wrap_anywhere().selectable(true)),
            )
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .flex_wrap()
                    .child(answer("Allow once", Kind::Primary, "once").help(shortcut("mod+Enter")))
                    .children(approval.remember.as_deref().map(|label| answer(label, Kind::Quiet, "always")))
                    .child(answer("Deny", Kind::Quiet, "deny")),
            ),
    )
}

fn queue(t: &Theme, open: &OpenThread) -> Option<El> {
    if open.queue.is_empty() {
        return None;
    }
    let held = if open.queue.iter().any(|item| item.failed) {
        Some("A message did not send. Send it again to resume the queue.")
    } else {
        open.thread.as_ref().and_then(|thread| thread.issue()).map(|_| "The last run failed. Send a message to resume the queue.")
    };
    let warning = held.map(|words| {
        row()
            .gap(6.0)
            .px(12.0)
            .pt(8.0)
            .center_y()
            .child(icon(&icons::CIRCLE_ALERT, 14.0).color(t.warn))
            .child(text(words).font(sans(11.5, 400.0)).color(t.warn))
    });
    let items = open.queue.iter().map(|item| {
        let (send, edit, drop) = (item.id.clone(), item.id.clone(), item.id.clone());
        let (label, ink) = if item.failed { ("Couldn't send", t.warn) } else { ("Queued", t.muted.alpha(0.6)) };
        let action = |glyph, help: &str| icon_button(t, glyph, 28.0, 13.0, help, t.muted.alpha(0.7));
        row()
            .key(item.id.as_str())
            .w_full()
            .h(32.0)
            .pl(12.0)
            .pr(4.0)
            .gap(8.0)
            .center_y()
            .child(icon(&icons::LIST_END, 14.0).color(t.muted.alpha(0.7)))
            .child(text(item.text.lines().next().unwrap_or("").to_owned()).font(sans(12.0, 400.0)).color(t.fg(0.9)).truncate().grow(1.0).shrink())
            .child(text(label).font(sans(10.5, 400.0)).color(ink))
            .child(
                row()
                    .child(action(&icons::ARROW_UP, "Send now").on_press(move |desk: &mut Desk| desk.send_queued(&send)))
                    .child(
                        action(&icons::PENCIL, "Move back to the composer").on_press(move |desk: &mut Desk, tx: &mut Tx| desk.edit_queued(&edit, tx)),
                    )
                    .child(action(&icons::X, "Discard").on_press(move |desk: &mut Desk| desk.discard_queued(&drop))),
            )
    });
    Some(
        col()
            .mx(12.0)
            .corners([16.0, 16.0, 0.0, 0.0])
            .fill(t.fg(0.04))
            .border_sides([1.0, 1.0, 0.0, 1.0], t.fg(0.08))
            .children(warning)
            .child(col().w_full().max_h(144.0).py(4.0).scroll(ScrollSpec { stick_bottom: false }).children(items)),
    )
}

pub fn dock(desk: &Desk, t: &Theme, open: &OpenThread, width: f32) -> El {
    let busy = open.is_busy(desk.now);
    let empty = open.composer.text.trim().is_empty() && open.files.is_empty();
    let narrow = width < 640.0;
    let placeholder = if open.approval().is_some() {
        waiting_hint()
    } else if busy {
        mid_run_hint(desk)
    } else {
        "Ask anything, or describe the next change"
    };
    let action = if busy && empty { stop_button(t) } else { send_button(t, true, 30.0) };
    let field = row()
        .key("message-row")
        .w_full()
        .items_end()
        .child(input(&open.composer, t, placeholder).grow(1.0).max_h(200.0).pl(16.0).pr(8.0).py(11.6))
        .child(row().padding(7.0).gap(6.0).center_y().child(add_button(t)).child(action));
    let branch = open.thread.as_ref().and_then(|thread| thread.branch()).map(str::to_owned);
    let repository = open.thread.as_ref().and_then(|thread| desk.project(&thread.project_id)).map(|project| project.repo_full_name.clone());
    let local = Place::of(&open.id) == Place::Computer;
    let folder = open.thread.as_ref().and_then(|thread| thread.work_dir.clone());
    let place = row()
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .shrink()
        .center_y()
        .radius(6.0)
        .help(folder.or(repository).unwrap_or_default())
        .child(icon(if local { &icons::MONITOR } else { &icons::SAILBOAT }, 14.0).color(t.muted.alpha(0.8)))
        .children((!narrow).then(|| text(Place::of(&open.id).label()).font(sans(12.5, 400.0)).color(t.muted)))
        .children(branch.as_ref().filter(|_| !narrow).map(|_| text("·").font(sans(12.5, 400.0)).color(t.muted.alpha(0.45))))
        .children(branch.map(|branch| {
            let copy = branch.clone();
            row()
                .gap(4.0)
                .shrink()
                .center_y()
                .role("button")
                .help("Copy branch name")
                .on_press(move |desk: &mut Desk, tx: &mut Tx| {
                    tx.copy(copy.clone());
                    desk.say("Branch name copied", false);
                })
                .child(icon(&icons::GIT_BRANCH, 14.0).color(t.muted.alpha(0.7)))
                .child(text(branch).font(mono(11.5, 400.0)).color(t.muted).truncate().shrink())
        }));
    let status = row()
        .key("message-status")
        .w_full()
        .h(34.0)
        .pt(6.0)
        .px(4.0)
        .gap(4.0)
        .center_y()
        .child(model_button(desk, t, PickerAt::Thread, 12.5))
        .children(local.then(|| permission_button(desk, t, PickerAt::Thread, 12.5)))
        .child(place);
    let side = ((width - 896.0) / 2.0).max(if narrow { 32.0 } else { 16.0 });
    col()
        .w_full()
        .px(side)
        .pb(12.0)
        .children(approval(t, open))
        .children(queue(t, open))
        .child(card(desk, t).children(attachments(t, &open.files)).child(field))
        .child(status)
}
