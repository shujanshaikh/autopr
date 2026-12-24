use std::borrow::Cow;

use rune::{Color, El, GrowthSpec, ScrollSpec, SurfaceFit, Tx, col, el, icon, memo, rich, row, text};
use rune_kit::Markdown;

use super::files::file_icon;
use super::parts::{Kind, badge, button, counts, icon_button, shimmer, spinner};
use super::theme::{Theme, mono, sans};
use super::{changes, composer, git, icons};
use crate::app::files::Picture;
use crate::app::open::{Line, LineKind, Loaded, OpenThread};
use crate::app::{Desk, Overlay, TRANSCRIPT};
use crate::model::message::{Part, Role, ToolCall, ToolState, format_cost, format_duration, output_text};
use crate::model::tools::{
    StepDetail, StepIcon, StepLine, ToolKind, command_of, explore_summary, file_change, file_directory, file_name, step_line, tool_kind,
};

const COLUMN: f32 = 896.0;
const PANEL_CHAT: f32 = 420.0;
const OUTPUT_LINES: usize = 400;

pub fn page(desk: &Desk, t: &Theme, open: &OpenThread, width: f32) -> El {
    let chat_width = if open.panel { PANEL_CHAT.max(width - 960.0).min(width * 0.5) } else { width };
    let chat = col().w(chat_width).h_full().child(transcript(desk, t, open, chat_width)).child(composer::dock(desk, t, open, chat_width));
    let body = row().w_full().grow(1.0).min_h(0.0).child(chat);
    let body = if open.panel { body.child(changes::panel(desk, t, open, width - chat_width)) } else { body };
    col().key(format!("thread-{}", open.id)).w_full().h_full().child(header(desk, t, open)).child(body).children(git::progress(t, open))
}

fn header(desk: &Desk, t: &Theme, open: &OpenThread) -> El {
    let cost = open.cost();
    let changed = open.status().map_or(0, |status| status.changed_files.len());
    let changed = if changed == 0 { open.changes.state.files().len() } else { changed };
    let mark = (changed > 0).then(|| {
        let words = if changed > 99 { "99+".to_owned() } else { changed.to_string() };
        row()
            .pin(None, Some(-2.0), Some(-2.0), None)
            .h(12.0)
            .px(4.0)
            .radius(6.0)
            .fill(t.primary)
            .center()
            .child(text(words).font(mono(8.0, 400.0)).color(t.on_primary))
    });
    let id = open.id.clone();
    row()
        .w_full()
        .h(48.0)
        .px(10.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .child(
            row()
                .h(32.0)
                .max_w(420.0)
                .shrink()
                .px(10.0)
                .gap(8.0)
                .center_y()
                .radius(8.0)
                .fill(t.fg(0.08))
                .on_double_press(move |desk: &mut Desk| desk.start_rename(&id))
                .child(icon(&icons::CHAT, 14.0).color(t.fg(0.7)))
                .child(el().shrink().child(text(open.title()).font(sans(13.0, 500.0)).color(t.fg).truncate())),
        )
        .child(el().w(3.0))
        .child(icon_button(t, &icons::PLUS, 32.0, 16.0, "New thread", t.muted).on_press(Desk::new_thread))
        .child(el().grow(1.0))
        .children(git::split_button(desk, t, open))
        .children((cost > 0.0).then(|| {
            row()
                .h(32.0)
                .px(8.0)
                .ml(4.0)
                .center()
                .help("Model cost of this thread at API prices")
                .child(text(format_cost(cost)).font(sans(13.0, 400.0)).color(t.muted))
        }))
        .child(
            icon_button(t, &icons::MORE_HORIZONTAL, 32.0, 16.0, "Thread actions", t.muted)
                .key("thread-menu")
                .on_press(|desk: &mut Desk| desk.show(Overlay::Header)),
        )
        .child(
            icon_button(t, &icons::PANEL_RIGHT, 32.0, 16.0, "Changes", if open.panel { t.fg } else { t.muted })
                .fill(if open.panel { t.fg(0.08) } else { Color::TRANSPARENT })
                .on_press(|desk: &mut Desk| desk.toggle_panel())
                .children(mark),
        )
}

fn transcript(desk: &Desk, t: &Theme, open: &OpenThread, width: f32) -> El {
    if open.missing {
        return blank(t, "This thread is gone", "It was deleted, or it belongs to another account.");
    }
    if open.lines.len() <= 1 && !(open.latest_ready && open.messages.is_empty()) {
        return el().grow(1.0).center().child(spinner(16.0, t.fg(0.4)));
    }
    if open.messages.is_empty() && open.starting.is_none() {
        return blank(t, "Ask the agent to inspect, run, edit, or explain this repository.", "Write a message below to start.");
    }
    let id = open.id.clone();
    let key_id = id.clone();
    let narrow = width < 640.0;
    let gutter = if narrow { 48.0 } else { 16.0 };
    let (theme_key, count) = (t.key, open.lines.len());
    let side = ((width - COLUMN) / 2.0).max(0.0) + gutter;
    let rows = col().key("lines").w_full().px(side).pb(48.0).growth(GrowthSpec::default()).virtual_rows(
        count,
        40.0,
        move |desk: &Desk, index| {
            Cow::Owned(desk.open.get(&key_id).and_then(|open| open.lines.get(index)).map(|line| line.key.clone()).unwrap_or_default())
        },
        move |desk: &Desk, index| {
            let Some(open) = desk.open.get(&id) else { return el() };
            let Some(line) = open.lines.get(index) else { return el() };
            let t = desk.theme();
            let second = match line.kind {
                LineKind::Run { active: true, .. } | LineKind::Waiting { .. } => (desk.now / 1000.0) as u64,
                LineKind::Prompt | LineKind::File { .. } => desk.shown_rev,
                _ => 0,
            };
            memo(format!("{}:{}", open.id, line.key), (line.rev, line.message, theme_key, second, narrow), || line_view(desk, &t, open, line))
        },
    );
    el().grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(
            col()
                .key(format!("{TRANSCRIPT}-{}", open.id))
                .w_full()
                .h_full()
                .justify_end()
                .scroll(ScrollSpec::stick_bottom())
                .on_near_top(80.0, |desk: &mut Desk, near| {
                    if near && desk.current().is_some_and(|open| open.first_shown() == 0 && !open.earlier_done) {
                        desk.show_earlier();
                    }
                })
                .on_scroll_tail_gap(120.0, |desk: &mut Desk, away| {
                    if let Some(open) = desk.current_mut() {
                        open.away_from_end = away;
                    }
                })
                .child(rows),
        )
        .children(open.away_from_end.then(|| scroll_to_end(t, &open.id)))
        .children((desk.overlay.is_none()).then(|| el().absolute(0.0, 0.0)))
}

fn scroll_to_end(t: &Theme, id: &str) -> El {
    let key = format!("{TRANSCRIPT}-{id}");
    el().pin(Some(0.0), None, Some(0.0), Some(8.0)).h(32.0).justify_center().raise().child(
        row()
            .h(32.0)
            .px(12.0)
            .gap(6.0)
            .center_y()
            .radius(10.0)
            .fill(t.soft)
            .border(1.0, t.fg(0.1))
            .shadow(6.0, 18.0, Color::srgb(0).alpha(0.3))
            .hover_fill(t.accent)
            .role("button")
            .label("Scroll to end")
            .on_press(move |_: &mut Desk, tx: &mut Tx| tx.scroll_to_bottom(key.clone()))
            .child(icon(&icons::ARROW_DOWN, 14.0).color(t.fg(0.85)))
            .child(text("Scroll to end").font(sans(13.0, 400.0)).color(t.fg(0.85))),
    )
}

fn blank(t: &Theme, title: &str, detail: &str) -> El {
    el().grow(1.0).center().px(24.0).child(
        col()
            .max_w(420.0)
            .gap(8.0)
            .child(text(title).font(sans(16.0, 500.0)).color(t.fg).wrap())
            .child(text(detail).font(sans(13.0, 400.0)).color(t.muted).wrap()),
    )
}

pub fn open_link(url: &str, tx: &mut Tx) {
    let known = ["http://", "https://", "mailto:"].iter().any(|scheme| url.starts_with(scheme));
    if known && let Err(problem) = tx.open_url(url) {
        eprintln!("autopr: could not open a link: {problem:?}");
    }
}

fn markdown(t: &Theme, source: &str, streaming: bool) -> El {
    let words = Markdown::new(source).on_link_tx(|_: &mut Desk, url, tx| open_link(url, tx));
    let words = if streaming { words.reveal(0.18) } else { words };
    words.render(&t.markdown)
}

fn line_view(desk: &Desk, t: &Theme, open: &OpenThread, line: &Line) -> El {
    let message = line.message;
    let part = |index: usize| open.part(message, index);
    match &line.kind {
        LineKind::Room => el().h(16.0),
        LineKind::Earlier => {
            let label = if open.earlier_loading { "Loading earlier messages…" } else { "Show earlier messages" };
            el().w_full().h(56.0).center().child(
                row()
                    .h(28.0)
                    .px(12.0)
                    .center()
                    .radius(8.0)
                    .hover_fill(t.fg(0.06))
                    .role("button")
                    .on_press(|desk: &mut Desk| desk.show_earlier())
                    .child(text(label).font(sans(12.0, 400.0)).color(t.muted)),
            )
        }
        LineKind::Prompt => prompt(desk, t, open, message),
        LineKind::Run { facts, active, steps, open: unfolded } => {
            let started = facts.started_at.or(open.starting).unwrap_or(desk.now);
            let seconds = if *active { Some((desk.now - started) / 1000.0) } else { facts.seconds };
            let verb = if *active { "Working" } else { "Worked" };
            let words = seconds.map_or_else(|| verb.to_owned(), |seconds| format!("{verb} for {}", format_duration(seconds)));
            let label = text(words).font(sans(13.0, 400.0)).color(t.muted);
            let label = if *active { shimmer(label) } else { label };
            let id = open.messages.get(message).map(|message| message.id.clone()).unwrap_or_default();
            let head = row().h(18.0).gap(6.0).center_y().child(label);
            let head = if *steps {
                head.hover_group()
                    .role("button")
                    .on_press(move |desk: &mut Desk| {
                        if let Some(open) = desk.current_mut() {
                            open.toggle_step(&id);
                        }
                    })
                    .child(
                        icon(if *unfolded { &icons::CHEVRON_UP } else { &icons::CHEVRON_DOWN }, 14.0)
                            .color(t.muted)
                            .group_opacity(if *unfolded { 0.6 } else { 0.0 }, 0.6),
                    )
            } else {
                head
            };
            row().w_full().pt(17.0).pb(if *unfolded { 6.0 } else { 11.0 }).child(head)
        }
        LineKind::Usage { text: words } => el().pb(4.0).child(text(words).font(sans(12.0, 400.0)).color(t.muted.alpha(0.7))),
        LineKind::Thought { part: index, open: unfolded } => {
            let Some(Part::Reasoning { text: words, streaming }) = part(*index) else { return el() };
            let label = text(if *streaming { "Thinking" } else { "Thought for a moment" }).font(sans(13.0, 400.0)).color(t.muted);
            let label = if *streaming { shimmer(label) } else { label };
            let head = step_row(t, line).child(icon(&icons::LIGHTBULB, 14.0).color(t.muted.alpha(0.6))).child(label);
            let body = unfolded.then(|| {
                el().w_full()
                    .ml(7.0)
                    .mb(8.0)
                    .pl(16.0)
                    .border_sides([0.0, 0.0, 0.0, 1.0], t.border)
                    .opacity(0.75)
                    .child(markdown(t, words, *streaming))
            });
            col().w_full().child(head).children(body)
        }
        LineKind::Explore { parts, .. } => {
            let calls: Vec<&ToolCall> = parts.iter().filter_map(|index| tool(part(*index))).collect();
            let (summary, running) = explore_summary(&calls);
            let verb = text(if running { "Exploring" } else { "Explored" }).font(sans(13.0, 400.0)).color(t.muted);
            step_row(t, line)
                .child(icon(&icons::SEARCH, 14.0).color(t.muted.alpha(0.6)))
                .child(if running { shimmer(verb) } else { verb })
                .child(text(summary).font(sans(13.0, 400.0)).color(t.muted.alpha(0.6)))
        }
        LineKind::Tool { part: index, open: unfolded, nested } => {
            let Some(call) = tool(part(*index)) else { return el() };
            let head = tool_row(t, line, message, *index, call);
            let body = unfolded.then(|| tool_body(t, open, call));
            col().w_full().pl(if *nested { 24.0 } else { 0.0 }).child(head).children(body)
        }
        LineKind::StepText { part: index } => {
            let Some(Part::Text { text: words, streaming }) = part(*index) else { return el() };
            el().w_full().py(8.0).opacity(0.75).child(markdown(t, words, *streaming))
        }
        LineKind::Compaction => row()
            .w_full()
            .my(8.0)
            .gap(12.0)
            .center_y()
            .child(el().h(1.0).grow(1.0).fill(t.border.alpha(0.6)))
            .child(text("Earlier steps summarized to free up context").font(sans(12.0, 400.0)).color(t.muted))
            .child(el().h(1.0).grow(1.0).fill(t.border.alpha(0.6))),
        LineKind::Text { part: index, lead } => {
            let Some(Part::Text { text: words, streaming }) = part(*index) else { return el() };
            el().w_full().pt(if *lead { 11.0 } else { 0.0 }).child(markdown(t, words, *streaming))
        }
        LineKind::File { part: index } => part(*index).and_then(|part| attachment(desk, t, part)).unwrap_or_else(el),
        LineKind::Files { files, open: unfolded } => changed_files(t, open, message, files, *unfolded),
        LineKind::Foot => foot(t, message),
        LineKind::Problem { text: words } => problem(t, words),
        LineKind::Waiting { started_at } => {
            let seconds = ((desk.now - started_at) / 1000.0).max(0.0);
            let label = if seconds < 1.0 { "Starting".to_owned() } else { format!("Working for {}", format_duration(seconds)) };
            el().pt(14.0).pb(24.0).child(shimmer(text(label).font(sans(13.0, 400.0)).color(t.muted)))
        }
    }
}

fn tool(part: Option<&Part>) -> Option<&ToolCall> {
    match part {
        Some(Part::Tool(call)) => Some(call),
        _ => None,
    }
}

fn prompt(desk: &Desk, t: &Theme, open: &OpenThread, index: usize) -> El {
    let Some(message) = open.messages.get(index) else { return el() };
    let words = open.reply_text(index);
    let copy = words.clone();
    let files = message.parts.iter().filter_map(|part| match part {
        Part::File { .. } => attachment(desk, t, part),
        _ => None,
    });
    let files: Vec<El> = files.collect();
    let label = if message.metadata["autopilot"].is_object() || message.metadata["autopilot"] == true {
        Some("Sent automatically by Autopr autopilot")
    } else if message.role == Role::System {
        Some("Autopr")
    } else {
        None
    };
    col()
        .w_full()
        .py(10.0)
        .gap(6.0)
        .items_end()
        .hover_group()
        .children(label.map(|label| text(label).font(sans(11.0, 400.0)).color(t.muted)))
        .children((!files.is_empty()).then(|| row().max_w_full().gap(8.0).flex_wrap().justify_end().children(files)))
        .children((!words.is_empty()).then(|| {
            el().max_w(576.0).px(14.0).py(10.0).radius(10.0).fill(t.fg(0.06)).child(
                text(words)
                    .font(rune::TextStyle { line_height: 23.8, ..sans(14.0, 400.0) })
                    .color(t.fg(0.85))
                    .wrap_anywhere()
                    .shrink()
                    .selectable(true),
            )
        }))
        .child(
            icon_button(t, &icons::COPY, 24.0, 14.0, "Copy message", t.muted)
                .group_opacity(0.0, 1.0)
                .on_press(move |_: &mut Desk, tx: &mut Tx| tx.copy(copy.clone())),
        )
}

fn attachment(desk: &Desk, t: &Theme, part: &Part) -> Option<El> {
    let Part::File { url, name, media_type, key } = part else { return None };
    let id = key.as_ref().unwrap_or(url);
    let label = name.as_deref().unwrap_or("Attached image");
    let frame = || el().size(144.0, 96.0).radius(10.0).fill(t.fg(0.05)).border(1.0, t.border).label(label);
    match desk.shown.get(id) {
        Some(Picture::Ready(image)) => {
            let open = id.clone();
            let shown = frame().role("button").on_press(move |desk: &mut Desk| desk.show_picture(&open));
            return Some(shown.pixels_fit(image.pixels(), SurfaceFit::Fill));
        }
        Some(Picture::Loading) => return Some(frame().center().child(spinner(16.0, t.muted))),
        Some(Picture::Failed) | None => {}
    }
    Some(file_link(t, url, name.as_deref().unwrap_or(media_type)))
}

fn file_link(t: &Theme, url: &str, name: &str) -> El {
    let link = url.to_owned();
    row()
        .h(28.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .border(1.0, t.border)
        .fill(t.soft)
        .role("link")
        .on_press(move |_: &mut Desk, tx: &mut Tx| open_link(&link, tx))
        .child(icon(&icons::PICTURE, 14.0).color(t.muted))
        .child(text(name).font(mono(12.0, 400.0)).color(t.muted).max_w(320.0).truncate())
}

fn step_row(t: &Theme, line: &Line) -> El {
    let key = line.key.clone();
    row().w_full().h(32.0).gap(10.0).center_y().radius(4.0).role("button").hover_fill(t.fg(0.025)).on_press(move |desk: &mut Desk| {
        if let Some(open) = desk.current_mut() {
            open.toggle_step(&key);
        }
    })
}

fn step_icon(icon: StepIcon) -> &'static rune::Icon {
    match icon {
        StepIcon::Terminal => &icons::TERMINAL,
        StepIcon::File => &icons::FILE,
        StepIcon::Pencil => &icons::PENCIL,
        StepIcon::Plus => &icons::PLUS,
        StepIcon::Chat => &icons::CHAT,
        StepIcon::Bot => &icons::BOT,
        StepIcon::Users => &icons::USERS,
        StepIcon::Wrench => &icons::WRENCH,
        StepIcon::Failed => &icons::X,
    }
}

fn tool_row(t: &Theme, line: &Line, message: usize, index: usize, call: &ToolCall) -> El {
    let StepLine { icon: glyph, verb, detail, running } = step_line(call);
    let ink = if glyph == StepIcon::Failed { t.danger.alpha(0.8) } else { t.muted.alpha(0.6) };
    let verb = text(verb).font(sans(13.0, 400.0)).color(t.muted);
    let faint = t.muted.alpha(0.6);
    let detail = match detail {
        StepDetail::Nothing => None,
        StepDetail::Command(command) => Some(text(command).font(mono(12.0, 400.0)).color(faint).truncate().shrink()),
        StepDetail::Text(words) => Some(text(words).font(sans(13.0, 400.0)).color(faint).truncate().shrink()),
        StepDetail::File(path) => Some(
            row()
                .shrink()
                .gap(4.0)
                .center_y()
                .child(file_icon(t, &path, 14.0))
                .child(text(file_name(&path)).font(sans(13.0, 400.0)).color(t.primary_text).truncate().shrink()),
        ),
    };
    let key = line.key.clone();
    step_row(t, line)
        .on_press(move |desk: &mut Desk| {
            if let Some(open) = desk.current_mut() {
                open.toggle_step(&key);
            }
            desk.load_tool_output(message, index);
        })
        .child(icon(step_icon(glyph), 14.0).color(ink))
        .child(if running { shimmer(verb) } else { verb })
        .children(detail)
}

fn plain_output(t: &Theme, words: &str, ink: Color) -> El {
    if words.trim().is_empty() {
        return text("No output").font(sans(12.0, 400.0)).color(t.muted.alpha(0.6));
    }
    let shown: String = words.lines().take(OUTPUT_LINES).collect::<Vec<_>>().join("\n");
    let hidden = words.lines().count().saturating_sub(OUTPUT_LINES);
    let style = rune::TextStyle { line_height: 19.0, ..mono(12.0, 400.0) };
    col()
        .w_full()
        .max_h(320.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(text(shown).font(style).color(ink).wrap_anywhere().selectable(true))
        .children((hidden > 0).then(|| text(format!("{hidden} more lines")).font(sans(12.0, 400.0)).color(t.muted.alpha(0.6))))
}

fn tool_body(t: &Theme, open: &OpenThread, call: &ToolCall) -> El {
    let frame = col().ml(24.0).mt(2.0).mb(8.0).radius(8.0).border(1.0, t.border.alpha(0.8)).fill(t.fg(0.02));
    if let Some(change) = file_change(&call.name, &call.input)
        && call.state != ToolState::OutputError
    {
        return frame.child(change_view(t, change.path.as_deref().unwrap_or(""), &change.old, &change.new));
    }
    let loaded = open.tool_output.get(&call.id);
    let output = call.output.as_ref();
    let deferred = output.is_some_and(|output| output["deferredContent"].is_object());
    let result = match (&call.error, loaded) {
        (Some(error), _) => plain_output(t, error, t.danger.alpha(0.85)),
        (_, Some(Loaded::Ready(content))) => plain_output(t, content, t.muted),
        (_, Some(Loaded::Failed(problem))) => text(problem).font(sans(12.0, 400.0)).color(t.muted).wrap(),
        (_, Some(Loaded::Waiting)) => shimmer(text("Loading output").font(sans(12.0, 400.0)).color(t.muted)),
        _ if deferred => shimmer(text("Loading output").font(sans(12.0, 400.0)).color(t.muted)),
        _ => match output {
            None if call.state.is_streaming() => shimmer(text("Waiting for output").font(sans(12.0, 400.0)).color(t.muted)),
            None => plain_output(t, "", t.muted),
            Some(output) => match output_text(output) {
                Some(words) => plain_output(t, words, t.muted),
                None => plain_output(t, &serde_json::to_string_pretty(output).unwrap_or_default(), t.muted),
            },
        },
    };
    let frame = frame.px(12.0).py(10.0).gap(8.0);
    if tool_kind(&call.name) == ToolKind::Command {
        let style = rune::TextStyle { line_height: 19.5, ..mono(12.0, 400.0) };
        let command = row()
            .w_full()
            .gap(8.0)
            .child(text("$").font(style).color(t.muted.alpha(0.55)))
            .child(text(command_of(&call.input)).font(style).color(t.muted).wrap_anywhere().selectable(true).grow(1.0));
        return frame.child(command).child(result);
    }
    let fields = call.input.as_object().into_iter().flatten().map(|(name, value)| {
        let value = value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string());
        row()
            .w_full()
            .gap(12.0)
            .child(text(name).font(mono(12.0, 400.0)).color(t.muted.alpha(0.7)))
            .child(text(value).font(mono(12.0, 400.0)).color(t.fg(0.9)).truncate().shrink())
    });
    frame.children(fields).child(el().h(1.0).w_full().fill(t.border.alpha(0.5))).child(result)
}

fn change_view(t: &Theme, path: &str, old: &str, new: &str) -> El {
    use similar::{ChangeTag, TextDiff};
    let diff = TextDiff::from_lines(old, new);
    let style = rune::TextStyle { line_height: 19.0, ..mono(12.0, 400.0) };
    let language = rune_kit::syntax::lang_for_path(path);
    let total = diff.iter_all_changes().count();
    let lines = diff.iter_all_changes().take(OUTPUT_LINES).map(|change| {
        let (fill, bar) = match change.tag() {
            ChangeTag::Insert => (t.added.alpha(0.1), t.added),
            ChangeTag::Delete => (t.removed.alpha(0.1), t.removed),
            ChangeTag::Equal => (Color::TRANSPARENT, Color::TRANSPARENT),
        };
        let number = change.new_index().or(change.old_index()).map_or(0, |index| index + 1);
        let words = change.value().trim_end_matches('\n');
        let spans = language.map(|language| t.syntax_spans(language, words)).unwrap_or_default();
        row()
            .w_full()
            .min_h(19.0)
            .fill(fill)
            .border_sides([0.0, 0.0, 0.0, 3.0], bar)
            .child(el().w(44.0).pr(12.0).justify_end().child(text(number.to_string()).font(style).color(t.muted.alpha(0.6))))
            .child(rich(words.to_owned(), spans).font(style).color(t.fg(0.9)).grow(1.0).wrap_anywhere().selectable(true))
    });
    let more = total.saturating_sub(OUTPUT_LINES);
    col()
        .w_full()
        .max_h(520.0)
        .py(6.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .children(lines)
        .children((more > 0).then(|| el().px(12.0).py(4.0).child(text(format!("{more} more lines")).font(sans(12.0, 400.0)).color(t.muted))))
}

fn changed_files(t: &Theme, open: &OpenThread, message: usize, files: &[crate::model::diff::FileCount], unfolded: bool) -> El {
    let id = open.messages.get(message).map(|message| message.id.clone()).unwrap_or_default();
    let (added, removed) = files.iter().fold((0, 0), |sum, file| (sum.0 + file.additions, sum.1 + file.deletions));
    let label = format!("{} {} changed", files.len(), if files.len() == 1 { "file" } else { "files" });
    let head = row()
        .w_full()
        .h(25.0)
        .gap(6.0)
        .center_y()
        .role("button")
        .on_press(move |desk: &mut Desk| {
            if let Some(open) = desk.current_mut() {
                open.toggle_files(&id);
            }
        })
        .child(icon(if unfolded { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT }, 12.0).color(t.muted.alpha(0.5)))
        .child(text(label).font(sans(12.0, 500.0)).color(t.muted))
        .child(counts(t, added, removed, 10.0).opacity(0.8));
    let list = unfolded.then(|| {
        col().ml(5.0).mt(4.0).py(2.0).pl(10.0).gap(1.0).border_sides([0.0, 0.0, 0.0, 1.0], t.border.alpha(0.6)).children(files.iter().map(|file| {
            let path = file.file.clone();
            let directory = file_directory(&file.file);
            let short: Vec<&str> = directory.split('/').filter(|part| !part.is_empty()).collect();
            let short = short[short.len().saturating_sub(2)..].join("/");
            row()
                .w_full()
                .h(22.0)
                .px(6.0)
                .gap(8.0)
                .center_y()
                .radius(4.0)
                .hover_fill(t.soft)
                .role("button")
                .label(format!("Open {path} in changes"))
                .on_press(move |desk: &mut Desk, tx: &mut Tx| desk.show_file(&path, tx))
                .child(file_icon(t, &file.file, 14.0).opacity(0.7))
                .child(
                    row()
                        .grow(1.0)
                        .shrink()
                        .gap(6.0)
                        .center_y()
                        .child(text(file_name(&file.file)).font(mono(11.0, 400.0)).color(t.fg(0.9)))
                        .child(text(short).font(mono(10.0, 400.0)).color(t.muted.alpha(0.5)).truncate().shrink()),
                )
                .child(counts(t, file.additions, file.deletions, 10.0))
        }))
    });
    col().w_full().mt(12.0).child(head).children(list)
}

fn foot(t: &Theme, message: usize) -> El {
    let action = |glyph, help: &str| icon_button(t, glyph, 24.0, 14.0, help, t.muted).group_opacity(0.0, 1.0);
    row()
        .w_full()
        .h(38.0)
        .ml(-6.0)
        .gap(2.0)
        .hover_group()
        .child(action(&icons::GIT_FORK, "Fork from this reply").on_press(move |desk: &mut Desk| desk.fork(message)))
        .child(action(&icons::COPY, "Copy reply").on_press(move |desk: &mut Desk, tx: &mut Tx| {
            if let Some(open) = desk.current() {
                tx.copy(open.reply_text(message));
            }
        }))
}

pub fn problem(t: &Theme, words: &str) -> El {
    el().w_full().py(12.0).child(
        row()
            .w_full()
            .px(14.0)
            .py(10.0)
            .radius(10.0)
            .border(1.0, t.danger.alpha(0.25))
            .fill(t.danger.alpha(0.05))
            .child(text(words).font(sans(13.0, 400.0)).color(t.danger).wrap_anywhere().selectable(true).grow(1.0)),
    )
}

pub fn unloaded(desk: &Desk, t: &Theme, id: &str) -> El {
    let project = desk.row(id).and_then(|row| desk.project(&row.project_id)).map(|project| project.name().to_owned());
    el().w_full().h_full().center().child(
        col()
            .gap(12.0)
            .items_center()
            .children(project.map(|name| badge(t, &name)))
            .child(text("This thread is not open.").font(sans(13.0, 400.0)).color(t.muted))
            .child(button(t, Kind::Quiet, "New thread", true).on_press(Desk::new_thread)),
    )
}
