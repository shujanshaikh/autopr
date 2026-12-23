use std::borrow::Cow;

use rune::time::LocalTime;
use rune::{Align, Cx, El, GrowthSpec, ScrollSpec, Side, col, el, icon, memo, row, text};

use super::parts::{Item, badge, hanging, icon_button, popover, provider_logo, separator, spinner};
use super::theme::{Theme, mono, sans, title as title_font};
use super::{icons, logos};
use crate::app::{Account, Desk, Overlay, Route, RowPage, Tab};
use crate::model::place::Place;
use crate::model::thread::{Activity, Project, Signal, ThreadRow, relative_time};

pub const WIDTH: f32 = 288.0;
pub const RAIL: f32 = 64.0;

enum Entry {
    Heading { title: &'static str, new: bool },
    Pilot { index: usize, working: usize, open: bool },
    Thread { index: usize, crew: bool, shelved: bool },
    Label(&'static str),
    Fold { title: String, open: bool, snoozed: bool },
    More(usize),
    Empty,
}

fn entries(desk: &Desk) -> Vec<Entry> {
    let side = &desk.sidebar;
    let shelves = &side.shelves;
    let mut list = Vec::with_capacity(side.threads.len() + 8);
    if !shelves.pilots.is_empty() {
        list.push(Entry::Heading { title: "Pilots", new: true });
        for group in &shelves.pilots {
            let open = !side.closed_pilots.contains(&side.threads[group.pilot].thread_id);
            let busy = |index: &&usize| side.threads[**index].is_running();
            let working = std::iter::once(&group.pilot).chain(&group.crew).filter(busy).count();
            list.push(Entry::Pilot { index: group.pilot, working, open });
            if open {
                list.extend(group.crew.iter().map(|index| Entry::Thread { index: *index, crew: true, shelved: false }));
            }
        }
    }
    list.push(Entry::Heading { title: "Threads", new: true });
    if side.is_ready() && shelves.pinned.is_empty() && shelves.active.is_empty() {
        list.push(Entry::Empty);
    }
    let plain = |index: &usize| Entry::Thread { index: *index, crew: false, shelved: false };
    if !shelves.pinned.is_empty() {
        list.push(Entry::Label("Pinned"));
        list.extend(shelves.pinned.iter().map(plain));
        if !shelves.active.is_empty() {
            list.push(Entry::Label(""));
        }
    }
    list.extend(shelves.active.iter().map(plain));
    let shelved = |index: &usize| Entry::Thread { index: *index, crew: false, shelved: true };
    if !shelves.snoozed.is_empty() {
        list.push(Entry::Fold { title: format!("Snoozed {}", shelves.snoozed.len()), open: side.snoozed_open, snoozed: true });
        if side.snoozed_open {
            list.extend(shelves.snoozed.iter().map(shelved));
        }
    }
    if !shelves.settled.is_empty() {
        let more = if side.has_all_settled() { "" } else { "+" };
        list.push(Entry::Fold { title: format!("Settled {}{more}", shelves.settled.len()), open: side.settled_open, snoozed: false });
        if side.settled_open {
            list.extend(shelves.settled.iter().map(shelved));
            if !side.has_all_settled() {
                list.push(Entry::More(25));
            }
        }
    }
    list
}

fn entry_key<'a>(desk: &'a Desk, entry: &Entry) -> Cow<'a, str> {
    match entry {
        Entry::Pilot { index, .. } | Entry::Thread { index, .. } => desk.sidebar.threads[*index].thread_id.as_str().into(),
        Entry::Heading { title, .. } => format!("heading-{title}").into(),
        Entry::Label(title) => format!("label-{title}").into(),
        Entry::Fold { snoozed, .. } => format!("fold-{snoozed}").into(),
        Entry::More(_) => "more".into(),
        Entry::Empty => "empty".into(),
    }
}

pub fn view(desk: &Desk, t: &Theme, cx: &mut Cx<Desk>) -> El {
    let lead = cx.chrome_insets().leading;
    let list: std::rc::Rc<Vec<Entry>> = std::rc::Rc::new(entries(desk));
    let (keys, rows) = (list.clone(), list.clone());
    let version = (desk.sidebar.rev, desk.sidebar.snoozed_open, desk.sidebar.settled_open, desk.sidebar.closed_pilots.len());
    let selected = desk.current_id().map(str::to_owned);
    let minute = (desk.now / 60_000.0) as u64;
    let theme_key = t.key;
    col()
        .w(WIDTH)
        .h_full()
        .child(header(t, lead))
        .child(
            col().key("sidebar-scroll").grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(
                col()
                    .key("sidebar-rows")
                    .w_full()
                    .px(16.0)
                    .pb(16.0)
                    .growth(GrowthSpec::default())
                    .virtual_rows(
                        list.len(),
                        59.0,
                        move |desk: &Desk, index| Cow::Owned(entry_key(desk, &keys[index]).into_owned()),
                        move |desk: &Desk, index| {
                            let t = desk.theme();
                            let entry = &rows[index];
                            match entry {
                                Entry::Thread { index, crew, shelved } => {
                                    let thread = &desk.sidebar.threads[*index];
                                    let current = selected.as_deref() == Some(thread.thread_id.as_str());
                                    let menu = matches!(&desk.overlay, Some(Overlay::Row { thread: open, .. }) if *open == thread.thread_id);
                                    let version = (desk.sidebar.rev, current, menu, minute, theme_key, *crew, *shelved);
                                    memo(format!("row-{}", thread.thread_id), version, || {
                                        thread_row(desk, &t, thread, current, menu, *crew, *shelved)
                                    })
                                }
                                entry => plain_entry(desk, &t, entry, selected.as_deref()),
                            }
                        },
                    )
                    .virtual_rows_version(version),
            ),
        )
        .child(footer(desk, t))
}

fn header(t: &Theme, lead: f32) -> El {
    let ink = t.fg(0.6);
    row()
        .w_full()
        .h(56.0)
        .pt(8.0)
        .pl(lead.max(20.0))
        .pr(20.0)
        .center_y()
        .window_drag()
        .child(
            el().size(32.0, 32.0)
                .pl(4.0)
                .center_y()
                .role("button")
                .label("Autopr home")
                .on_press(|desk: &mut Desk, tx: &mut rune::Tx| desk.new_thread(tx))
                .child(icon(&logos::AUTOPR_LOGO, 24.0).color(t.fg)),
        )
        .child(el().grow(1.0))
        .child(
            row()
                .gap(4.0)
                .child(icon_button(t, &icons::SEARCH, 32.0, 16.0, "Search", ink).on_press(Desk::toggle_palette))
                .child(icon_button(t, &icons::COMPOSE, 32.0, 16.0, "New thread", ink).on_press(Desk::new_thread))
                .child(icon_button(t, &icons::PANEL_LEFT, 32.0, 16.0, "Hide sidebar", ink).on_press(Desk::toggle_sidebar)),
        )
}

pub fn rail(desk: &Desk, t: &Theme, cx: &mut Cx<Desk>) -> El {
    let ink = t.fg(0.6);
    let top = if cx.chrome_insets().leading > 0.0 { 48.0 } else { 16.0 };
    col()
        .w(RAIL)
        .h_full()
        .pt(top)
        .items_center()
        .window_drag()
        .child(
            el().size(32.0, 32.0)
                .center()
                .role("button")
                .label("Show sidebar")
                .help("Show sidebar")
                .on_press(Desk::toggle_sidebar)
                .child(icon(&logos::AUTOPR_LOGO, 24.0).color(t.fg)),
        )
        .child(el().h(20.0))
        .child(icon_button(t, &icons::COMPOSE, 32.0, 16.0, "New thread", ink).on_press(Desk::new_thread))
        .child(el().h(8.0))
        .child(icon_button(t, &icons::SEARCH, 32.0, 16.0, "Search", ink).on_press(Desk::toggle_palette))
        .child(el().h(8.0))
        .children(desk.is_signed_in().then(|| web_button(t, &icons::GIT_PULL_REQUEST, "Pull requests", "/pulls").size(32.0, 32.0)))
        .child(el().grow(1.0))
        .child(el().w(48.0).h(1.0).fill(t.border.alpha(0.6)))
        .child(el().size(64.0, 60.0).center().pb(8.0).child(avatar(desk, t)))
}

fn plain_entry(desk: &Desk, t: &Theme, entry: &Entry, selected: Option<&str>) -> El {
    match entry {
        Entry::Heading { title, new } => row()
            .w_full()
            .h(40.0)
            .pl(8.0)
            .pr(8.0)
            .center_y()
            .child(text(*title).font(title_font(13.0)).color(t.fg))
            .child(el().grow(1.0))
            .children(new.then(|| icon_button(t, &icons::PLUS, 24.0, 14.0, "New thread", t.fg(0.5)).on_press(Desk::new_thread))),
        Entry::Pilot { index, working, open } => pilot_row(desk, t, &desk.sidebar.threads[*index], *working, *open, selected),
        Entry::Label("") => el().h(1.0).w_full().my(6.0).fill(t.fg(0.06)),
        Entry::Label(title) => row()
            .w_full()
            .h(26.0)
            .px(10.0)
            .gap(8.0)
            .center_y()
            .child(text(*title).font(sans(11.5, 500.0)).color(t.fg(0.45)))
            .child(el().h(1.0).grow(1.0).fill(t.fg(0.06))),
        Entry::Fold { title, open, snoozed } => {
            let snoozed = *snoozed;
            row()
                .w_full()
                .h(28.0)
                .mt(12.0)
                .px(10.0)
                .center_y()
                .radius(6.0)
                .role("button")
                .label(title.as_str())
                .hover_fill(t.sidebar_accent.alpha(0.6))
                .on_press(move |desk: &mut Desk| {
                    let open = if snoozed { &mut desk.sidebar.snoozed_open } else { &mut desk.sidebar.settled_open };
                    *open = !*open;
                    desk.sidebar.rev += 1;
                })
                .child(text(title).font(sans(12.0, 400.0)).color(t.fg(0.45)))
                .child(el().grow(1.0))
                .child(icon(if *open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT }, 12.0).color(t.fg(0.45)))
        }
        Entry::More(count) => row()
            .w_full()
            .h(30.0)
            .mt(4.0)
            .center()
            .radius(6.0)
            .border(1.0, t.fg(0.12))
            .border_dash(3.0, 3.0)
            .role("button")
            .hover_fill(t.sidebar_accent.alpha(0.6))
            .on_press(Desk::show_more_settled)
            .child(text(format!("Show {count} more")).font(sans(12.0, 400.0)).color(t.fg(0.5))),
        Entry::Empty => el().px(10.0).py(6.0).child(text("Threads you start show up here.").font(sans(12.0, 400.0)).color(t.fg(0.45)).wrap()),
        Entry::Thread { .. } => el(),
    }
}

fn face(desk: &Desk, pilot: &ThreadRow) -> El {
    let name = pilot.pilot.as_ref().map_or("", |pilot| pilot.face.as_str());
    el().size(20.0, 20.0).radius(6.0).pixels(desk.face(name))
}

fn pilot_row(desk: &Desk, t: &Theme, pilot: &ThreadRow, working: usize, open: bool, selected: Option<&str>) -> El {
    let id = pilot.thread_id.clone();
    let (fold, press) = (id.clone(), id.clone());
    let current = selected == Some(pilot.thread_id.as_str());
    let count = (working > 0).then(|| text(format!("{working} working")).font(sans(11.0, 400.0)).color(t.fg(0.45)));
    let line = row()
        .w_full()
        .h(36.0)
        .pl(4.0)
        .pr(8.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .fill(if current { t.sidebar_accent } else { rune::Color::TRANSPARENT })
        .hover_fill(if current { t.sidebar_accent } else { t.sidebar_accent.alpha(0.6) })
        .role("button")
        .label(pilot.title.as_str())
        .on_press(move |desk: &mut Desk, tx: &mut rune::Tx| desk.open_thread(&press, tx))
        .child(
            el().size(20.0, 20.0)
                .center()
                .role("button")
                .label(if open { "Fold crew" } else { "Show crew" })
                .on_press(move |desk: &mut Desk| {
                    if !desk.sidebar.closed_pilots.remove(&fold) {
                        desk.sidebar.closed_pilots.insert(fold.clone());
                    }
                    desk.sidebar.rev += 1;
                })
                .child(icon(if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT }, 12.0).color(t.fg(0.45))),
        )
        .child(face(desk, pilot))
        .child(
            el().grow(1.0)
                .shrink()
                .pl(2.0)
                .child(text(&pilot.title).font(sans(13.0, 500.0)).color(t.fg(if current { 1.0 } else { 0.75 })).truncate_fade()),
        )
        .children(count);
    el().w_full().pb(4.0).child(line)
}

fn activity(t: &Theme, thread: &ThreadRow, now: f64) -> El {
    let label = |words: &str, weight: f32| text(words).font(sans(11.0, weight));
    match thread.activity {
        Activity::Working => row().gap(4.0).center_y().child(spinner(12.0, t.fg(0.65))).child(label("Working", 400.0).color(t.fg(0.65))),
        Activity::Failed => label("Failed", 400.0).color(t.danger),
        Activity::NeedsYou => label("Needs you", 500.0).color(t.warn),
        Activity::Waiting => {
            row().gap(4.0).center_y().child(icon(&icons::CLOCK, 12.0).color(t.fg(0.55))).child(label("Waiting", 400.0).color(t.fg(0.55)))
        }
        Activity::Idle => label(&relative_time(thread.updated_at, now), 400.0).color(t.fg(0.4)),
    }
}

fn signal(t: &Theme, signal: Signal) -> El {
    let (glyph, words, ink) = match signal {
        Signal::Checks => (&icons::CIRCLE_DASHED, "Checks", t.fg(0.6)),
        Signal::Failing => (&icons::CIRCLE_X, "PR failing", t.danger),
        Signal::Ready => (&icons::CIRCLE_CHECK, "PR ready", t.good),
    };
    row().gap(4.0).center_y().child(icon(glyph, 12.0).color(ink)).child(text(words).font(sans(11.5, 500.0)).color(ink))
}

pub fn pull_request(t: &Theme, thread: &ThreadRow) -> Option<El> {
    let pull_request = thread.pull_request.as_ref()?;
    let state = pull_request.imported.as_ref();
    let (glyph, ink) = match state.map(|state| (state.state.as_str(), state.draft)) {
        Some(("merged", _)) => (&icons::GIT_MERGE, rune::oklch(0.7, 0.16, 300.0)),
        Some(("closed", _)) => (&icons::GIT_PULL_REQUEST_CLOSED, t.danger),
        Some((_, true)) => (&icons::GIT_PULL_REQUEST_DRAFT, t.fg(0.5)),
        _ => (&icons::GIT_PULL_REQUEST, t.good),
    };
    Some(
        row()
            .gap(6.0)
            .center_y()
            .child(icon(glyph, 14.0).color(ink))
            .child(text(format!("#{}", pull_request.number)).font(mono(10.0, 400.0)).color(ink)),
    )
}

fn thread_row(desk: &Desk, t: &Theme, thread: &ThreadRow, current: bool, menu: bool, crew: bool, shelved: bool) -> El {
    let id = thread.thread_id.clone();
    let (press, more, secondary) = (id.clone(), id.clone(), id.clone());
    let project = desk.project(&thread.project_id).map(Project::name).unwrap_or("");
    let title = if thread.title.is_empty() { "New thread" } else { &thread.title };
    let ink = t.fg(if current {
        1.0
    } else if shelved {
        0.55
    } else {
        0.7
    });
    let rest = if menu { 0.0 } else { 1.0 };
    let more_button = el().pin(None, Some(5.0), Some(6.0), None).child(
        icon_button(t, &icons::MORE_HORIZONTAL, 24.0, 14.0, "Thread actions", t.fg(0.5))
            .key(format!("more-{id}"))
            .group_opacity(1.0 - rest, 1.0)
            .on_press(move |desk: &mut Desk| desk.show(Overlay::Row { thread: more.clone(), page: RowPage::Main })),
    );
    let meta_height = if thread.pull_request.is_some() || thread.pull_request_signal.is_some() { 18.0 } else { 16.0 };
    let height = if shelved { 36.0 } else { 37.5 + meta_height };
    let top = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .children(shelved.then(|| if thread.is_snoozed(desk.now) { icon(&icons::CLOCK, 12.0).color(t.fg(0.35)) } else { badge(t, project) }))
        .child(
            el().grow(1.0).shrink().child(text(title).font(rune::TextStyle { line_height: 17.55, ..sans(13.0, 500.0) }).color(ink).truncate_fade()),
        )
        .child(el().group_opacity(rest, 0.0).child(activity(t, thread, desk.now)));
    let meta = (!shelved).then(|| {
        row()
            .w_full()
            .h(meta_height)
            .mt(4.0)
            .gap(6.0)
            .center_y()
            .children(thread.pull_request_signal.map(|state| signal(t, state)))
            .child(badge(t, project))
            .child(el().grow(1.0).shrink().child(text(project).font(sans(11.5, 400.0)).color(t.fg(0.45)).truncate_fade()))
            .children((desk.is_signed_in() && thread.place() == Place::Computer).then(|| icon(&icons::MONITOR, 12.0).color(t.fg(0.45))))
            .children(thread.provider().map(|provider| provider_logo(provider, 12.0).color(t.fg(0.45)).opacity(0.7)))
            .children(pull_request(t, thread))
    });
    let unread = thread
        .unread_at
        .is_some()
        .then(|| el().absolute(0.0, if shelved { 10.0 } else { 12.0 }).size(2.0, if shelved { 16.0 } else { 32.0 }).radius(1.0).fill(t.primary));
    let base = col()
        .w_full()
        .px(10.0)
        .py(if shelved { 0.0 } else { 8.0 })
        .radius(6.0)
        .hover_group()
        .role("button")
        .label(title)
        .a11y_selected(current)
        .fill(if current { t.sidebar_accent } else { rune::Color::TRANSPARENT })
        .hover_fill(if current { t.sidebar_accent } else { t.sidebar_accent.alpha(0.6) })
        .on_press(move |desk: &mut Desk, tx: &mut rune::Tx| desk.open_thread(&press, tx))
        .on_secondary_press(move |desk: &mut Desk, _, _| desk.show(Overlay::Row { thread: secondary.clone(), page: RowPage::Main }))
        .child(top)
        .children(meta)
        .children(unread)
        .child(more_button);
    let base = if shelved { base.h(height).justify_center() } else { base.h(height) };
    let framed = el().w_full().pb(4.0);
    if crew { framed.pl(20.0).child(el().absolute(13.0, 0.0).w(1.0).h(height + 4.0).fill(t.fg(0.08))).child(base) } else { framed.child(base) }
}

pub fn avatar(desk: &Desk, t: &Theme) -> El {
    let initial = match &desk.account {
        Account::In(user) => user.initial(),
        _ => String::new(),
    };
    el().size(28.0, 28.0)
        .key("account")
        .center()
        .radius(14.0)
        .border(1.0, t.fg(0.12))
        .hover_fill(t.fg(0.06))
        .role("button")
        .label("Account")
        .on_press(|desk: &mut Desk| desk.show(Overlay::Account))
        .child(if initial.is_empty() {
            icon(&icons::SETTINGS, 14.0).color(t.fg(0.7))
        } else {
            text(initial).font(mono(10.0, 500.0)).color(t.fg(0.9))
        })
}

fn web_button(t: &Theme, glyph: &'static rune::Icon, help: &str, path: &'static str) -> El {
    icon_button(t, glyph, 28.0, 16.0, help, t.fg(0.6)).on_press(move |desk: &mut Desk, tx: &mut rune::Tx| desk.open_web(path, tx))
}

fn footer(desk: &Desk, t: &Theme) -> El {
    el().w_full().px(8.0).pb(8.0).child(
        row()
            .w_full()
            .h(53.0)
            .px(12.0)
            .gap(2.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], t.border.alpha(0.6))
            .child(avatar(desk, t))
            .child(el().grow(1.0))
            .children(desk.is_signed_in().then(|| web_button(t, &icons::GIT_PULL_REQUEST, "Pull requests", "/pulls")))
            .children(desk.is_signed_in().then(|| web_button(t, &icons::DRIVE, "Drive", "/drive"))),
    )
}

pub fn row_menu(desk: &Desk, t: &Theme, id: &str, page: RowPage) -> El {
    let Some(thread) = desk.row(id) else { return el() };
    let menu = popover(t, 208.0).padding(4.0).key("row-menu").role("menu");
    let act = |run: fn(&mut Desk, &str, &mut rune::Tx)| {
        let id = id.to_owned();
        move |desk: &mut Desk, tx: &mut rune::Tx| run(desk, &id, tx)
    };
    let go = |page: RowPage| {
        let id = id.to_owned();
        move |desk: &mut Desk, _: &mut rune::Tx| desk.overlay = Some(Overlay::Row { thread: id.clone(), page })
    };
    let chevron = || icon(&icons::CHEVRON_RIGHT, 12.0).color(t.fg(0.45));
    let content = match page {
        RowPage::Main => {
            let pinned = thread.pinned_at.is_some();
            let settled = thread.is_settled(desk.now);
            let snoozed = thread.is_snoozed(desk.now);
            let unread = thread.unread_at.is_some();
            let pin = Item::new(if pinned { "Unpin thread" } else { "Pin thread" }).glyph(if pinned { &icons::PIN_OFF } else { &icons::PIN });
            let settle = Item::new(if settled { "Un-settle thread" } else { "Settle thread" })
                .glyph(if settled { &icons::ROTATE_LEFT } else { &icons::CHECK })
                .disabled(thread.is_running());
            let snooze = Item::new(if snoozed { "Wake now" } else { "Snooze" }).glyph(&icons::CLOCK);
            let snooze = if snoozed {
                snooze.build(t, act(|desk, id, _| desk.snooze(id, None)))
            } else {
                snooze.trailing(chevron()).build(t, go(RowPage::Snooze))
            };
            let crew = if thread.pilot_thread_id.is_some() {
                Some(Item::new("Remove from crew").glyph(&icons::LOG_OUT).build(t, act(|desk, id, _| desk.leave_crew(id))))
            } else {
                let others = desk.sidebar.shelves.pilots.iter().any(|group| desk.sidebar.threads[group.pilot].project_id == thread.project_id);
                (others && thread.pilot.is_none())
                    .then(|| Item::new("Add to Pilot").glyph(&icons::ARROW_RIGHT_LEFT).trailing(chevron()).build(t, go(RowPage::Pilots)))
            };
            let pin = pin.build(
                t,
                act(|desk, id, _| {
                    let pinned = desk.row(id).is_some_and(|row| row.pinned_at.is_some());
                    desk.pin(id, !pinned);
                }),
            );
            let settle = settle.build(
                t,
                act(|desk, id, _| {
                    let settled = desk.row(id).is_some_and(|row| row.is_settled(desk.now));
                    desk.settle(id, !settled);
                }),
            );
            let read = Item::new(if unread { "Mark read" } else { "Mark unread" }).glyph(&icons::MAIL).build(
                t,
                act(|desk, id, _| {
                    let unread = desk.row(id).is_some_and(|row| row.unread_at.is_some());
                    desk.mark_unread(id, !unread);
                }),
            );
            menu.children([pin, settle, snooze, separator(t)])
                .child(Item::new("Rename thread").glyph(&icons::PENCIL).build(t, act(|desk, id, _| desk.start_rename(id))))
                .child(Item::new("Regenerate title").glyph(&icons::REFRESH).build(t, act(|desk, id, _| desk.regenerate_title(id))))
                .child(read)
                .children(crew.map(|crew| col().w_full().child(separator(t)).child(crew)))
                .child(separator(t))
                .child(
                    Item::new("Delete")
                        .glyph(&icons::TRASH)
                        .danger()
                        .build(t, act(|desk, id, _| desk.show(Overlay::Delete { thread: id.to_owned() }))),
                )
        }
        RowPage::Snooze => {
            let back = Item::new("Snooze").glyph(&icons::ARROW_LEFT).build(t, go(RowPage::Main));
            let presets = snooze_presets(desk.now as i64, LocalTime::at).into_iter().map(|(label, until)| {
                let id = id.to_owned();
                Item::new(label).build(t, move |desk: &mut Desk, _| desk.snooze(&id, Some(until)))
            });
            menu.child(back).child(separator(t)).children(presets)
        }
        RowPage::Pilots => {
            let back = Item::new("Add to Pilot").glyph(&icons::ARROW_LEFT).build(t, go(RowPage::Main));
            let pilots = desk.sidebar.shelves.pilots.iter().map(|group| &desk.sidebar.threads[group.pilot]);
            let pilots = pilots.filter(|pilot| pilot.project_id == thread.project_id).map(|pilot| {
                let (id, pilot_id) = (id.to_owned(), pilot.thread_id.clone());
                Item::new(pilot.title.as_str()).leading(face(desk, pilot)).build(t, move |desk: &mut Desk, _| desk.join_crew(&id, &pilot_id))
            });
            menu.child(back).child(separator(t)).children(pilots)
        }
    };
    hanging(content, &format!("more-{id}"), Side::Right, Align::End)
}

fn snooze_presets(now: i64, local: impl Fn(i64) -> LocalTime) -> Vec<(&'static str, f64)> {
    const HOUR: i64 = 3_600_000;
    let offset = |at: i64| i64::from(local(at).offset) * 1000;
    let today = (now + offset(now)).div_euclid(24 * HOUR);
    let on = |day: i64, hour: i64| {
        let there = (today + day) * 24 * HOUR + hour * HOUR;
        there - offset(there - offset(now))
    };
    let weekday = (today + 4).rem_euclid(7);
    let to_monday = match (8 - weekday) % 7 {
        0 => 7,
        days => days,
    };
    let evening = on(0, 18);
    let mut presets = vec![("In 1 hour", now + HOUR), ("In 3 hours", now + 3 * HOUR)];
    if evening > now + HOUR {
        presets.push(("This evening", evening));
    }
    presets.push(("Tomorrow", on(1, 9)));
    presets.push(("Next week", on(to_monday, 9)));
    presets.into_iter().map(|(label, at)| (label, at as f64)).collect()
}

pub fn account_menu(desk: &Desk, t: &Theme) -> El {
    let menu = popover(t, 232.0).padding(4.0).key("account-menu").role("menu");
    let Account::In(user) = &desk.account else {
        let content = menu
            .child(Item::new("Settings").glyph(&icons::SETTINGS).build(t, |desk, _| desk.show_settings(Tab::General)))
            .child(Item::new("Appearance").glyph(&icons::CONTRAST).build(t, |desk, _| desk.show_settings(Tab::Appearance)))
            .child(separator(t))
            .child(Item::new("Sign in").glyph(&icons::ARROW_UP_RIGHT).build(t, |desk, _| desk.sign_in()));
        return hanging(content, "account", Side::Top, Align::Start);
    };
    let person = col()
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(2.0)
        .child(text(user.name()).font(sans(13.0, 500.0)).color(t.fg).truncate())
        .child(text(&user.email).font(sans(11.0, 400.0)).color(t.muted).truncate());
    let content = menu
        .child(person)
        .child(separator(t))
        .child(Item::new("Settings").glyph(&icons::SETTINGS).build(t, |desk, _| desk.show_settings(Tab::General)))
        .child(Item::new("Appearance").glyph(&icons::CONTRAST).build(t, |desk, _| desk.show_settings(Tab::Appearance)))
        .child(Item::new("Open Autopr on the web").glyph(&icons::ARROW_UP_RIGHT).build(t, |desk, tx| {
            desk.close_overlay();
            let path = match &desk.route {
                Route::Thread(id) if Place::of(id) == Place::Boat => desk.row(id).map(|row| format!("/project/{}/thread/{id}", row.project_id)),
                _ => None,
            };
            desk.open_web(path.as_deref().unwrap_or("/"), tx);
        }))
        .child(separator(t))
        .child(Item::new("Sign out").glyph(&icons::LOG_OUT).build(t, |desk, _| desk.sign_out()));
    hanging(content, "account", Side::Top, Align::Start)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snoozes_to_nine_on_monday_and_never_the_past() {
        for hour in 0..(24 * 8) {
            let now = 1_766_000_000_000 + hour * 3_600_000;
            for offset in [0, -5 * 3600, 5 * 3600 + 1800] {
                let presets = snooze_presets(now, |at| LocalTime::at_offset(at, offset));
                assert!(presets.iter().all(|(_, until)| *until > now as f64), "{presets:?}");
                let monday = presets.last().unwrap().1 as i64;
                let local = LocalTime::at_offset(monday, offset);
                assert_eq!((local.hour, local.minute), (9, 0));
                assert_eq!(((monday + i64::from(offset) * 1000).div_euclid(86_400_000) + 4) % 7, 1);
                assert!(monday - now <= 8 * 86_400_000);
            }
        }
    }

    #[test]
    fn morning_presets_stay_at_nine_when_the_clocks_change() {
        let change = 1_805_007_600_000;
        let local = |at: i64| LocalTime::at_offset(at, if at < change { -5 * 3600 } else { -4 * 3600 });
        let presets = snooze_presets(change - 14 * 3_600_000, local);
        for label in ["Tomorrow", "Next week"] {
            let at = presets.iter().find(|(known, _)| *known == label).unwrap().1 as i64;
            assert_eq!((local(at).hour, local(at).minute), (9, 0), "{label}");
        }
    }
}
