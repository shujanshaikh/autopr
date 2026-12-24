use rune::{Align, Color, El, Side, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::diff::{DiffLook, DiffMode, DiffState, DiffView, FoldRow};

use super::icons;
use super::parts::{Item, hanging, icon_button, popover, separator, spinner};
use super::theme::{DiffColors, Theme, css_mix, mono, sans};
use crate::app::open::{Changes, OpenThread};
use crate::app::{Desk, Overlay};
use crate::model::diff::Scope;

const HEADER: f32 = 32.0;

pub fn reveal(changes: &mut Changes, file: &str, tx: &mut Tx) {
    let short = file.rsplit('/').next().unwrap_or(file);
    let found = changes.state.file_index(file).or_else(|| {
        let files = changes.state.files();
        files
            .iter()
            .position(|known| file.ends_with(known.path()) || known.path().ends_with(file))
            .or_else(|| files.iter().position(|known| known.path().rsplit('/').next() == Some(short)))
    });
    if let Some(index) = found {
        changes.state.set_collapsed(index, false);
        changes.state.scroll_to_file(index, tx);
    }
}

fn state(desk: &Desk) -> &DiffState {
    match desk.current() {
        Some(open) => &open.changes.state,
        None => &desk.no_diff,
    }
}

fn state_mut(desk: &mut Desk) -> &mut DiffState {
    let id = desk.current_id().map(str::to_owned);
    match id.and_then(|id| desk.open.get_mut(&id)) {
        Some(open) => &mut open.changes.state,
        None => &mut desk.no_diff,
    }
}

pub fn panel(desk: &Desk, t: &Theme, open: &OpenThread, width: f32) -> El {
    let changes = &open.changes;
    let count = changes.state.files().len();
    let omitted: Vec<&str> =
        changes.diff.iter().flat_map(|diff| &diff.files).filter(|file| file.patch_omitted).map(|file| file.file.as_str()).collect();
    let too_large = (count > 0 && !omitted.is_empty()).then(|| {
        let words = match omitted.as_slice() {
            [file] => format!("{file} is too large to show."),
            files => format!("{} files are too large to show: {}", files.len(), files.join(", ")),
        };
        row()
            .key("too-large")
            .w_full()
            .px(12.0)
            .py(8.0)
            .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
            .child(text(words).font(sans(12.0, 400.0)).color(t.muted).wrap())
    });
    let body = if count > 0 {
        diff(desk, t, &open.id)
    } else {
        let words = match (&changes.problem, changes.loading, &changes.diff) {
            (Some(problem), ..) => Some(problem.as_str()),
            (None, true, _) => None,
            (None, false, Some(diff)) if diff.files.iter().any(|file| file.patch_omitted) => Some("These files are too large to show."),
            _ => Some("No changes yet."),
        };
        el().grow(1.0).w_full().center().px(24.0).child(match words {
            Some(words) => text(words).font(sans(13.0, 400.0)).color(t.muted).wrap(),
            None => spinner(16.0, t.fg(0.4)),
        })
    };
    col().w(width).h_full().border_sides([0.0, 0.0, 0.0, 1.0], t.border).child(tabs(t)).child(toolbar(desk, t, open)).children(too_large).child(body)
}

fn tabs(t: &Theme) -> El {
    row().w_full().h(44.0).px(10.0).center_y().border_sides([0.0, 0.0, 1.0, 0.0], t.border).child(
        row()
            .h(28.0)
            .px(10.0)
            .gap(8.0)
            .center_y()
            .radius(6.0)
            .fill(t.fg(0.08))
            .child(icon(&icons::DIFF, 14.0).color(t.fg))
            .child(text("Diffs").font(sans(13.0, 500.0)).color(t.fg))
            .child(icon_button(t, &icons::X, 18.0, 11.0, "Close changes", t.fg(0.6)).on_press(|desk: &mut Desk| desk.toggle_panel())),
    )
}

fn toolbar(desk: &Desk, t: &Theme, open: &OpenThread) -> El {
    let changes = &open.changes;
    let files = changes.state.files();
    let (added, removed) = files.iter().fold((0, 0), |(added, removed), file| (added + file.additions(), removed + file.deletions()));
    let label = if changes.scope == Scope::Branch { "Changes".to_owned() } else { changes.scope.label() };
    let split = desk.look.split;
    let mode = |glyph, on: bool, split: bool, help: &str| {
        icon_button(t, glyph, 24.0, 14.0, help, if on { t.fg } else { t.muted })
            .radius(6.0)
            .fill(if on { t.fg(0.1) } else { Color::TRANSPARENT })
            .on_press(move |desk: &mut Desk, tx: &mut Tx| desk.split_diffs(split, tx))
    };
    let count = files.len() + changes.diff.iter().flat_map(|diff| &diff.files).filter(|file| file.patch_omitted).count();
    let summary = (!files.is_empty()).then(|| {
        row()
            .gap(8.0)
            .center_y()
            .child(text(format!("{count} file{}", if count == 1 { "" } else { "s" })).font(sans(13.0, 400.0)).color(t.muted))
            .child(super::parts::counts(t, added, removed, 12.0))
    });
    row()
        .w_full()
        .h(40.0)
        .pl(10.0)
        .pr(12.0)
        .gap(6.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .child(
            row()
                .key("scope")
                .h(28.0)
                .px(6.0)
                .gap(6.0)
                .center_y()
                .radius(6.0)
                .hover_fill(t.fg(0.06))
                .role("button")
                .label("Choose which changes to show")
                .on_press(|desk: &mut Desk| desk.show(Overlay::Scope))
                .child(text(label).font(sans(14.0, 500.0)).color(t.fg))
                .child(icon(&icons::CHEVRON_DOWN, 12.0).color(t.muted)),
        )
        .children(summary)
        .child(el().grow(1.0))
        .child(if changes.loading && !files.is_empty() {
            el().size(28.0, 28.0).center().child(spinner(14.0, t.muted))
        } else {
            icon_button(t, &icons::REFRESH, 28.0, 14.0, "Refresh changes", t.muted).on_press(|desk: &mut Desk| {
                if let Some(id) = desk.current_id().map(str::to_owned) {
                    desk.load_changes(&id);
                }
            })
        })
        .child(
            icon_button(t, &icons::CHECK_CHECK, 28.0, 14.0, "Mark every file as viewed", t.muted).on_press(|desk: &mut Desk| desk.view_all_files()),
        )
        .child(row().h(28.0).px(2.0).center_y().radius(8.0).fill(t.fg(0.04)).child(mode(&icons::ROWS, !split, false, "Unified")).child(mode(
            &icons::COLUMNS,
            split,
            true,
            "Split",
        )))
}

fn diff(desk: &Desk, t: &Theme, id: &str) -> El {
    let tint = |color: Color, amount: f32| css_mix(t.panel, color, amount);
    let (added, removed) = match desk.look.diff {
        DiffColors::GreenRed => (Color::srgb(0x07c480), Color::srgb(0xff2e3f)),
        DiffColors::BlueOrange => (t.added, t.removed),
    };
    let look = DiffLook::from_kit(&t.kit)
        .bg(t.panel)
        .text(t.fg)
        .muted(t.muted)
        .faint(t.muted.alpha(0.8))
        .border(t.panel)
        .header(t.panel)
        .added(tint(added, 0.04), tint(added, 0.04), tint(added, 0.2))
        .removed(tint(removed, 0.04), tint(removed, 0.04), tint(removed, 0.25))
        .added_bar(added)
        .removed_bar(removed)
        .added_number(added)
        .removed_number(removed)
        .separator(t.soft);
    DiffView::new(state, state_mut)
        .key(format!("diff-{id}"))
        .fold_row(FoldRow::LineInfo)
        .look(look)
        .syntax_theme(t.diff_syntax)
        .code_font(TextStyle { line_height: 19.0, ..mono(12.0, 400.0) })
        .header_height(HEADER)
        .file_header(file_header)
        .scroll_bar(true)
        .build(desk, &t.kit)
        .grow(1.0)
        .min_h(0.0)
}

fn file_header(desk: &Desk, file: usize, collapsed: bool) -> El {
    let t = desk.theme();
    let Some(patch) = state(desk).files().get(file) else { return el() };
    let path = patch.path().to_owned();
    let viewed = desk.current().is_some_and(|open| open.changes.viewed.contains(&path));
    let ink = match (&patch.old_path, &patch.new_path) {
        (None, _) => t.added,
        (_, None) => t.removed,
        _ => t.file_tint(super::theme::FileTint::Blue),
    };
    let (copy, toggle) = (path.clone(), path.clone());
    let mark = el()
        .size(16.0, 16.0)
        .center()
        .radius(4.0)
        .border(1.0, t.fg(0.2))
        .fill(if viewed { t.primary } else { Color::TRANSPARENT })
        .role("checkbox")
        .label("Viewed")
        .help("Viewed")
        .a11y_selected(viewed)
        .on_press(move |desk: &mut Desk| desk.view_file(&toggle))
        .children(viewed.then(|| icon(&icons::CHECK, 11.0).color(t.on_primary)));
    row()
        .w_full()
        .h(HEADER)
        .pl(20.0)
        .pr(20.0)
        .gap(8.0)
        .center_y()
        .fill(t.panel)
        .child(
            row()
                .grow(1.0)
                .shrink()
                .h_full()
                .gap(8.0)
                .center_y()
                .role("button")
                .label(path.as_str())
                .on_press(move |desk: &mut Desk| {
                    let state = state_mut(desk);
                    let collapsed = state.collapsed(file);
                    state.set_collapsed(file, !collapsed);
                })
                .child(icon(if collapsed { &icons::CHEVRON_RIGHT } else { &icons::CHEVRON_DOWN }, 14.0).color(t.fg(0.8)))
                .child(el().size(14.0, 14.0).center().radius(4.0).border(1.5, ink).child(el().size(4.0, 4.0).radius(2.0).fill(ink)))
                .child(text(path.as_str()).font(sans(13.0, 400.0)).color(t.fg(if viewed { 0.5 } else { 0.95 })).truncate().shrink()),
        )
        .child(super::parts::counts(&t, patch.additions(), patch.deletions(), 12.0))
        .child(icon_button(&t, &icons::COPY, 24.0, 13.0, "Copy path", t.muted).on_press(move |desk: &mut Desk, tx: &mut Tx| {
            tx.copy(copy.clone());
            desk.say("Path copied", false);
        }))
        .child(mark)
}

pub fn scope_menu(t: &Theme, open: &OpenThread) -> El {
    let changes = &open.changes;
    let item = |label: String, detail: Option<String>, scope: Scope| {
        let item = Item::new(label).checked(t, changes.scope == scope);
        let item = match detail {
            Some(detail) => item.detail(detail),
            None => item,
        };
        item.build(t, move |desk, _| desk.pick_scope(scope.clone()))
    };
    let title = |words: &str| el().px(8.0).pt(6.0).pb(4.0).child(text(words).font(sans(11.0, 500.0)).color(t.muted));
    let mut rows = vec![
        item("Branch changes".into(), None, Scope::Branch),
        item("Uncommitted".into(), None, Scope::Uncommitted),
        item("Last turn".into(), None, Scope::Turn("latest".into())),
    ];
    if let Some(diff) = &changes.diff {
        if !diff.turns.is_empty() {
            rows.extend([separator(t), title("Turns")]);
            rows.extend(diff.turns.iter().take(12).map(|turn| item(turn.label.clone(), None, Scope::Turn(turn.id.clone()))));
        }
        if !diff.commits.is_empty() {
            rows.extend([separator(t), title("Commits")]);
            rows.extend(
                diff.commits
                    .iter()
                    .take(20)
                    .map(|commit| item(commit.subject.clone(), Some(commit.sha.chars().take(7).collect()), Scope::Commit(commit.sha.clone()))),
            );
        }
    }
    let menu = popover(t, 280.0)
        .key("scope-menu")
        .role("menu")
        .child(col().w_full().padding(4.0).max_h(400.0).scroll(rune::ScrollSpec { stick_bottom: false }).children(rows));
    hanging(menu, "scope", Side::Bottom, Align::Start)
}

impl Desk {
    pub fn split_diffs(&mut self, split: bool, tx: &mut Tx) {
        self.change_look(|look| look.split = split, tx);
        let mode = if split { DiffMode::Split } else { DiffMode::Unified };
        for open in self.open.values_mut() {
            open.changes.state.set_mode(mode);
        }
    }

    fn view_file(&mut self, path: &str) {
        let Some(open) = self.current_mut() else { return };
        let viewed = open.changes.viewed.insert(path.to_owned());
        if !viewed {
            open.changes.viewed.remove(path);
        }
        if let Some(index) = open.changes.state.file_index(path) {
            open.changes.state.set_collapsed(index, viewed);
        }
    }

    fn view_all_files(&mut self) {
        let Some(open) = self.current_mut() else { return };
        let paths: Vec<String> = open.changes.state.files().iter().map(|file| file.path().to_owned()).collect();
        let all = paths.iter().all(|path| open.changes.viewed.contains(path));
        for (index, path) in paths.into_iter().enumerate() {
            open.changes.state.set_collapsed(index, !all);
            if all {
                open.changes.viewed.remove(&path);
            } else {
                open.changes.viewed.insert(path);
            }
        }
    }
}
