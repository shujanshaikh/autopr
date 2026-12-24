use rune::{Align, Color, El, ScrollSpec, Side, TextEdit, TextStyle, Tx, col, el, icon, row, text, text_input};
use serde_json::{Value, json};

use super::icons;
use super::palettes::PALETTES;
use super::parts::{Item, badge, field, hanging, popover, provider_logo, switch};
use super::sidebar::avatar;
use super::theme::{DiffColors, PaletteInks, PaletteSource, Theme, mono, sans, title as heading};
use crate::app::look::{Mode, TEXT_SIZES};
use crate::app::{Account, Account2, Desk, Overlay, PickerAt, Tab};
use crate::model::models::Provider;
use crate::model::place::{Permission, Place};

const NAV: f32 = 240.0;
const COLUMN: f32 = 640.0;

impl Tab {
    const GROUPS: [(&'static str, &'static [Tab]); 3] = [
        ("Account", &[Tab::General, Tab::Appearance, Tab::Github]),
        ("Agents", &[Tab::Models, Tab::Sandboxes, Tab::Git]),
        ("Workspace", &[Tab::Projects]),
    ];

    fn about(self) -> (&'static str, &'static str, &'static rune::Icon, &'static str) {
        match self {
            Tab::General => (
                "General",
                "Input, this computer, and your account.",
                &icons::SLIDERS,
                "enter input keyboard notifications tray menu bar sign out desktop",
            ),
            Tab::Appearance => {
                ("Appearance", "Theme, text size, and diffs.", &icons::CONTRAST, "theme dark light mode text size diff colors split unified")
            }
            Tab::Github => ("GitHub", "The account the agent pushes with.", &icons::GIT_HUB, "connect repositories installation"),
            Tab::Models => ("Models", "Your own keys for the models you use.", &icons::SPARKLE, "api key anthropic openai chatgpt"),
            Tab::Sandboxes => (
                "Where threads run",
                "This computer, and your Boat account.",
                &icons::MONITOR,
                "boat sandboxes cleanup machine computer permissions local",
            ),
            Tab::Git => ("Git", "Commits, pull requests, and branches.", &icons::GIT_BRANCH, "commit style branch naming instructions"),
            Tab::Projects => ("Projects", "Folders and repositories you work on.", &icons::FOLDER, "repository folder default model"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    Enter,
    ModEnter,
    AltEnter,
    CommitStyle,
    BranchNaming,
    Retention,
    Permission,
    TextSize,
    DiffView,
    DiffColors,
}

impl Choice {
    fn key(self) -> String {
        format!("choice-{self:?}")
    }

    fn preference(self) -> Option<(&'static str, &'static str)> {
        match self {
            Choice::Enter => Some(("enterBehavior", "queue")),
            Choice::ModEnter => Some(("modEnterBehavior", "interrupt")),
            Choice::AltEnter => Some(("altEnterBehavior", "queue")),
            Choice::CommitStyle => Some(("commitStyle", "repository")),
            Choice::BranchNaming => Some(("branchNaming", "static")),
            Choice::Retention => Some(("sandboxRetentionDays", "30")),
            _ => None,
        }
    }

    fn options(self) -> Vec<(String, &'static str)> {
        let list: &[(&str, &str)] = match self {
            Choice::Enter => &[("queue", "Queue"), ("interrupt", "Interrupt"), ("newline", "Newline")],
            Choice::ModEnter | Choice::AltEnter => &[("queue", "Queue"), ("interrupt", "Interrupt")],
            Choice::CommitStyle => {
                &[("repository", "Repository conventions"), ("conventional", "Conventional Commits"), ("custom", "Custom instructions")]
            }
            Choice::BranchNaming => &[("static", "Static prefix"), ("semantic", "Semantic prefix"), ("custom", "Custom instructions")],
            Choice::Retention => &[("7", "7 days"), ("14", "14 days"), ("30", "30 days")],
            Choice::DiffView => &[("unified", "Unified"), ("split", "Split")],
            Choice::DiffColors => &[("green-red", "Green/red"), ("blue-orange", "Blue/orange")],
            Choice::Permission => return Permission::ALL.iter().map(|mode| (mode.id().to_owned(), mode.label())).collect(),
            Choice::TextSize => return TEXT_SIZES.iter().map(|(label, scale)| (scale.to_string(), *label)).collect(),
        };
        list.iter().map(|(value, label)| ((*value).to_owned(), *label)).collect()
    }

    fn value(self, desk: &Desk) -> String {
        if let Some((key, default)) = self.preference() {
            return desk.preference(key, default);
        }
        match self {
            Choice::Permission => desk.start.permission.id().into(),
            Choice::DiffView => if desk.look.split { "split" } else { "unified" }.into(),
            Choice::DiffColors => if desk.look.diff == DiffColors::BlueOrange { "blue-orange" } else { "green-red" }.into(),
            _ => desk.look.scale.to_string(),
        }
    }

    fn pick(self, desk: &mut Desk, value: &str, tx: &mut Tx) {
        desk.close_overlay();
        if let Some((key, _)) = self.preference() {
            let value = value.parse::<u32>().map_or_else(|_| json!(value), |days| json!(days));
            return desk.prefer(key, value);
        }
        match self {
            Choice::Permission => desk.pick_permission(PickerAt::Start, Permission::read(value).unwrap_or_default()),
            Choice::DiffView => desk.split_diffs(value == "split", tx),
            Choice::DiffColors => {
                let colors = if value == "blue-orange" { DiffColors::BlueOrange } else { DiffColors::GreenRed };
                desk.change_look(|look| look.diff = colors, tx);
            }
            _ => desk.change_look(|look| look.scale = value.parse().unwrap_or(1.0), tx),
        }
    }
}

pub fn choice_menu(desk: &Desk, t: &Theme, choice: Choice) -> El {
    let current = choice.value(desk);
    let items = choice.options().into_iter().map(|(value, label)| {
        let chosen = value == current;
        Item::new(label).checked(t, chosen).build(t, move |desk, tx| choice.pick(desk, &value, tx))
    });
    hanging(popover(t, 200.0).key("choice-menu").role("menu").padding(4.0).children(items), &choice.key(), Side::Bottom, Align::End)
}

fn select(desk: &Desk, t: &Theme, choice: Choice, width: f32) -> El {
    let current = choice.value(desk);
    let label = choice.options().into_iter().find(|(value, _)| *value == current).map_or("", |(_, label)| label);
    row()
        .key(choice.key())
        .size(width, 32.0)
        .pl(12.0)
        .pr(8.0)
        .center_y()
        .radius(4.0)
        .border(1.0, t.border)
        .hover_fill(t.fg(0.05))
        .role("combobox")
        .label(label)
        .on_press(move |desk: &mut Desk| desk.show(Overlay::Choice(choice)))
        .child(text(label).font(sans(12.0, 400.0)).color(t.fg).truncate().grow(1.0).shrink())
        .child(icon(&icons::CHEVRON_DOWN, 14.0).color(t.muted))
}

fn small_button(t: &Theme, glyph: Option<&'static rune::Icon>, label: &str) -> El {
    row()
        .h(32.0)
        .px(12.0)
        .gap(6.0)
        .center()
        .radius(4.0)
        .border(1.0, t.border)
        .hover_fill(t.fg(0.05))
        .role("button")
        .label(label)
        .children(glyph.map(|glyph| icon(glyph, 14.0).color(t.fg(0.85))))
        .child(text(label).font(sans(12.0, 500.0)).color(t.fg(0.85)))
}

fn section(t: &Theme, title: &str, rows: impl IntoIterator<Item = El>) -> El {
    let rows =
        rows.into_iter().enumerate().map(|(index, row)| if index == 0 { row } else { row.border_sides([1.0, 0.0, 0.0, 0.0], t.border.alpha(0.7)) });
    col()
        .w_full()
        .gap(12.0)
        .child(text(title).font(heading(13.0)).color(t.fg))
        .child(col().w_full().radius(6.0).border(1.0, t.border.alpha(0.8)).children(rows))
}

fn words(t: &Theme, label: &str, detail: &str) -> El {
    col()
        .grow(1.0)
        .shrink()
        .gap(2.0)
        .child(text(label).font(TextStyle { line_height: 20.0, ..sans(13.0, 500.0) }).color(t.fg))
        .children((!detail.is_empty()).then(|| text(detail).font(TextStyle { line_height: 20.0, ..sans(12.0, 400.0) }).color(t.muted).wrap()))
}

fn setting(t: &Theme, label: &str, detail: &str, control: Option<El>) -> El {
    row().w_full().min_h(56.0).px(16.0).py(12.0).gap(16.0).center_y().child(words(t, label, detail)).children(control)
}

fn note(t: &Theme, words: &str) -> El {
    text(words).font(TextStyle { line_height: 20.0, ..sans(12.0, 400.0) }).color(t.muted).wrap()
}

pub fn page(desk: &Desk, t: &Theme, tab: Tab) -> El {
    let (title, detail, ..) = tab.about();
    let content = match tab {
        Tab::General => general(desk, t),
        Tab::Appearance => appearance(desk, t),
        Tab::Github => github(desk, t),
        Tab::Models => models(desk, t),
        Tab::Sandboxes => sandboxes(desk, t),
        Tab::Git => git(desk, t),
        Tab::Projects => projects(desk, t),
    };
    row().w_full().h_full().child(nav(desk, t, tab)).child(
        col().key(format!("settings-{title}")).grow(1.0).h_full().scroll(ScrollSpec { stick_bottom: false }).child(
            col().w_full().px(24.0).pt(56.0).pb(64.0).items_center().child(
                col()
                    .w_full()
                    .max_w(COLUMN)
                    .gap(32.0)
                    .child(
                        col()
                            .gap(4.0)
                            .pb(4.0)
                            .child(text(title).font(heading(20.0)).color(t.fg))
                            .child(text(detail).font(sans(13.0, 400.0)).color(t.muted)),
                    )
                    .children(content),
            ),
        ),
    )
}

fn nav(desk: &Desk, t: &Theme, tab: Tab) -> El {
    let search = desk.settings_search.text.trim().to_lowercase();
    let entry = |known: Tab| {
        let (label, _, glyph, _) = known.about();
        let on = known == tab;
        row()
            .w_full()
            .h(32.0)
            .px(8.0)
            .gap(10.0)
            .center_y()
            .radius(4.0)
            .fill(if on { t.panel } else { Color::TRANSPARENT })
            .hover_fill(t.panel)
            .role("tab")
            .a11y_selected(on)
            .label(label)
            .on_press(move |desk: &mut Desk| desk.show_settings(known))
            .child(icon(glyph, 16.0).color(if on { t.fg } else { t.muted }))
            .child(text(label).font(sans(13.0, 400.0)).color(if on { t.fg } else { t.muted }))
    };
    let groups = Tab::GROUPS.iter().filter_map(|(title, tabs)| {
        let shown: Vec<El> = tabs
            .iter()
            .filter(|known| {
                let (label, _, _, more) = known.about();
                search.split_whitespace().all(|word| label.to_lowercase().contains(word) || more.contains(word))
            })
            .map(|known| entry(*known))
            .collect();
        (!shown.is_empty()).then(|| {
            col().w_full().gap(1.0).pb(16.0).child(el().px(8.0).pb(6.0).child(text(*title).font(sans(11.0, 500.0)).color(t.muted))).children(shown)
        })
    });
    let person = match &desk.account {
        Account::In(user) => Some(
            row().w_full().h(60.0).px(2.0).gap(10.0).center_y().border_sides([1.0, 0.0, 0.0, 0.0], t.border.alpha(0.7)).child(avatar(desk, t)).child(
                col()
                    .grow(1.0)
                    .shrink()
                    .child(text(user.name()).font(sans(13.0, 500.0)).color(t.fg).truncate())
                    .child(text(&user.email).font(sans(11.0, 400.0)).color(t.muted).truncate()),
            ),
        ),
        _ => None,
    };
    col()
        .w(NAV)
        .h_full()
        .px(10.0)
        .pt(10.0)
        .fill(t.sidebar)
        .border_sides([0.0, 1.0, 0.0, 0.0], t.border.alpha(0.8))
        .child(
            row()
                .w_full()
                .h(32.0)
                .px(8.0)
                .gap(8.0)
                .center_y()
                .radius(4.0)
                .hover_fill(t.panel)
                .role("button")
                .label("Back to your threads")
                .on_press(Desk::close_settings)
                .child(icon(&icons::ARROW_LEFT, 16.0).color(t.fg(0.8)))
                .child(text("Settings").font(sans(13.0, 500.0)).color(t.fg)),
        )
        .child(
            row()
                .w_full()
                .h(32.0)
                .mt(12.0)
                .mb(12.0)
                .px(10.0)
                .gap(8.0)
                .center_y()
                .radius(4.0)
                .border(1.0, t.border)
                .child(icon(&icons::SEARCH, 14.0).color(t.muted))
                .child(
                    text_input(&desk.settings_search, sans(13.0, 400.0))
                        .key("settings-search")
                        .single_line()
                        .grow(1.0)
                        .color(t.fg)
                        .caret(t.fg, t.primary.alpha(0.35))
                        .label("Search settings")
                        .placeholder("Search settings", t.muted)
                        .on_edit(|desk: &mut Desk| &mut desk.settings_search),
                ),
        )
        .children(groups)
        .child(el().grow(1.0))
        .children(person)
}

fn toggle(t: &Theme, label: &str, on: bool, change: impl Fn(&mut crate::app::look::Look) + Copy + 'static) -> El {
    switch(t, on).label(label).on_press(move |desk: &mut Desk, tx: &mut Tx| desk.change_look(change, tx))
}

fn general(desk: &Desk, t: &Theme) -> Vec<El> {
    let (command, option) = if cfg!(target_os = "macos") { ("⌘Return", "⌥Return") } else { ("Ctrl+Enter", "Alt+Enter") };
    let tray = if cfg!(target_os = "macos") { "Keep Autopr in the menu bar" } else { "Keep Autopr in the tray" };
    let input = section(
        t,
        "Input",
        [
            setting(
                t,
                "Enter behavior",
                &format!("What pressing Enter does mid-run. Newline keeps {command} and {option} sending."),
                Some(select(desk, t, Choice::Enter, 128.0)),
            ),
            setting(
                t,
                &format!("{command} behavior"),
                &format!("What pressing {command} does mid-run."),
                Some(select(desk, t, Choice::ModEnter, 128.0)),
            ),
            setting(
                t,
                &format!("{option} behavior"),
                &format!("What pressing {option} does mid-run."),
                Some(select(desk, t, Choice::AltEnter, 128.0)),
            ),
        ],
    );
    let computer = section(
        t,
        "This computer",
        [
            setting(
                t,
                "Notifications",
                "Tell you when a thread finishes, fails, or needs you while you are elsewhere.",
                Some(toggle(t, "Notifications", desk.look.notify, |look| look.notify = !look.notify)),
            ),
            setting(
                t,
                tray,
                "Closing the window leaves Autopr running, so notifications still arrive.",
                Some(toggle(t, tray, desk.look.tray, |look| look.tray = !look.tray)),
            ),
        ],
    );
    let account = match &desk.account {
        Account::In(user) => Some(section(
            t,
            "Account",
            [
                setting(t, &user.name(), &user.email, None),
                setting(
                    t,
                    "Sign out",
                    "End your session on this device.",
                    Some(small_button(t, Some(&icons::LOG_OUT), "Sign out").on_press(|desk: &mut Desk| desk.sign_out())),
                ),
            ],
        )),
        _ => Some(section(
            t,
            "Account",
            [signed_out(t, "You are signed out", "Sign in to run threads on Boat and see them on the web and your phone.")],
        )),
    };
    [input, computer].into_iter().chain(account).collect()
}

fn preview(inks: &PaletteInks, width: f32) -> El {
    let height = (width / 1.5).round();
    let line =
        |left: f32, top: f32, wide: f32, color: Color| el().absolute(width * left, height * top).size(width * wide, 2.0).radius(1.0).fill(color);
    el().size(width, height)
        .fill(inks.sidebar.color())
        .child(line(0.06, 0.11, 0.11, inks.border.color()))
        .child(
            el().absolute(width * 0.24, height * 0.11)
                .size(width * 0.76, height * 0.89)
                .corners([6.0, 0.0, 0.0, 0.0])
                .fill(inks.panel.color())
                .border_sides([1.0, 0.0, 0.0, 1.0], inks.border.color()),
        )
        .child(line(0.32, 0.27, 0.35, inks.fg.color().alpha(0.7)))
        .child(line(0.32, 0.4, 0.23, inks.muted.color().alpha(0.7)))
        .child(
            row()
                .absolute(width * 0.32, height * 0.64)
                .size(width * 0.62, height * 0.23)
                .px(4.0)
                .justify_end()
                .center_y()
                .radius(4.0)
                .fill(inks.bg.color())
                .border(1.0, inks.border.color())
                .child(el().size(6.0, 6.0).radius(3.0).fill(inks.primary.color())),
        )
}

fn tile(t: &Theme, label: &str, checked: bool, width: f32, picture: El, pick: impl Fn(&mut Desk, &mut Tx) + 'static) -> El {
    col()
        .gap(6.0)
        .items_center()
        .role("radio")
        .a11y_selected(checked)
        .label(label)
        .on_press(pick)
        .child(
            el().size(width + 2.0, (width / 1.5).round() + 2.0)
                .padding(1.0)
                .radius(6.0)
                .clip_rounded(6.0)
                .border(if checked { 2.0 } else { 1.0 }, if checked { t.primary } else { t.border })
                .child(picture),
        )
        .child(text(label).font(sans(12.0, 400.0)).color(if checked { t.fg } else { t.muted }).truncate())
}

fn appearance(desk: &Desk, t: &Theme) -> Vec<El> {
    let own = &PALETTES[0];
    let modes = Mode::ALL.map(|mode| {
        let picture = match mode {
            Mode::Light => preview(&own.light, 62.0),
            Mode::Dark => preview(&own.dark, 62.0),
            Mode::System => el()
                .size(62.0, 41.0)
                .child(preview(&own.light, 62.0))
                .child(el().absolute(31.0, 0.0).size(31.0, 41.0).clip_rounded(0.0).child(preview(&own.dark, 62.0).absolute(-31.0, 0.0))),
        };
        tile(t, mode.label(), desk.look.mode == mode, 62.0, picture, move |desk, tx| desk.change_look(|look| look.mode = mode, tx))
    });
    let current = super::theme::palette(&desk.look.palette).id;
    let theme = |source: &'static PaletteSource| {
        let inks = if t.dark { &source.dark } else { &source.light };
        tile(t, source.label, source.id == current, 109.0, preview(inks, 109.0), move |desk, tx| {
            desk.change_look(|look| look.palette = source.id.into(), tx)
        })
    };
    let themes = PALETTES.chunks(5).map(|line| row().gap(12.0).children(line.iter().map(theme)));
    vec![
        section(
            t,
            "Mode",
            [row()
                .w_full()
                .px(16.0)
                .py(12.0)
                .gap(16.0)
                .center_y()
                .child(note(t, "Follow your system, or keep Autopr light or dark.").grow(1.0).shrink())
                .child(row().gap(10.0).children(modes))],
        ),
        section(t, "Theme", [col().w_full().padding(16.0).gap(16.0).children(themes)]),
        section(
            t,
            "Text and code",
            [
                setting(t, "Text size", "Scales the whole window.", Some(select(desk, t, Choice::TextSize, 128.0))),
                setting(t, "Diff view", "How code changes are laid out in threads.", Some(select(desk, t, Choice::DiffView, 128.0))),
                setting(
                    t,
                    "Diff colors",
                    "Blue/orange is easier to tell apart with red-green color blindness.",
                    Some(select(desk, t, Choice::DiffColors, 128.0)),
                ),
            ],
        ),
    ]
}

fn signed_out(t: &Theme, label: &str, detail: &str) -> El {
    setting(t, label, detail, Some(small_button(t, None, "Sign in").on_press(|desk: &mut Desk| desk.sign_in())))
}

fn github(desk: &Desk, t: &Theme) -> Vec<El> {
    if !desk.is_signed_in() {
        let detail = "Threads on Boat push with your GitHub account. Threads on this computer use the Git and GitHub CLI you already have.";
        return vec![section(t, "Connection", [signed_out(t, "Your GitHub account", detail)])];
    }
    let github = &desk.github;
    let detail = match (&github.login, github.reconnect) {
        _ if !github.loaded => "Checking your GitHub connection.".to_owned(),
        (Some(login), false) => format!("Signed in as @{login}. The agent commits, pushes, and opens pull requests as you."),
        (Some(login), true) => format!("Reconnect needed for @{login}. Until then the agent can't push or open pull requests."),
        (None, _) => "Connect once so the agent can push and open pull requests as you.".to_owned(),
    };
    let control = github.loaded.then(|| match (&github.login, github.reconnect) {
        (Some(_), false) => small_button(t, None, "Disconnect").on_press(|desk: &mut Desk| desk.show(Overlay::Disconnect(Account2::Github))),
        (login, _) => small_button(t, Some(&icons::GIT_HUB), if login.is_some() { "Reconnect" } else { "Connect GitHub" })
            .on_press(|desk: &mut Desk, tx: &mut Tx| desk.connect(Account2::Github, tx)),
    });
    let manage = github.install_url.clone().map(|url| {
        setting(
            t,
            "Repositories",
            "Choose which repositories the Autopr GitHub App can reach. Only those show up in the project picker.",
            Some(small_button(t, None, "Manage on GitHub").on_press(move |_: &mut Desk, tx: &mut Tx| super::thread::open_link(&url, tx))),
        )
    });
    vec![section(t, "Connection", std::iter::once(setting(t, "Your GitHub account", &detail, control)).chain(manage))]
}

fn key_page(provider: Provider) -> &'static str {
    match provider {
        Provider::Anthropic => "https://platform.claude.com/settings/keys",
        Provider::Openai => "https://platform.openai.com/api-keys",
    }
}

fn models(desk: &Desk, t: &Theme) -> Vec<El> {
    let about = |place: Place| match place {
        Place::Computer => "Kept in your system's keychain. They go straight from this computer to the provider.",
        Place::Boat => "Encrypted on the server and kept out of thread machines. The web and mobile apps use them too.",
    };
    let group = |place: Place| {
        col()
            .w_full()
            .gap(24.0)
            .child(col().gap(4.0).child(text(place.label()).font(heading(13.0)).color(t.fg)).child(note(t, about(place))))
            .children(Provider::ALL.map(|provider| key_row(desk, t, place, provider)))
    };
    let mut rows = vec![group(Place::Computer)];
    if desk.is_signed_in() {
        rows.push(el().w_full().h(1.0).fill(t.border.alpha(0.7)));
        rows.push(group(Place::Boat));
        if desk.harness.as_ref().is_some_and(|harness| harness.chatgpt) {
            rows.push(note(t, "GPT runs on Boat use your ChatGPT plan. Change that in Settings on the web."));
        }
    }
    rows
}

fn key_row(desk: &Desk, t: &Theme, place: Place, provider: Provider) -> El {
    let hint = desk.harness_for(place).and_then(|harness| harness.key_hints.iter().find(|(known, _)| *known == provider)).map(|(_, hint)| hint);
    let (own, index) = (place as usize, provider as usize);
    let side = match hint {
        Some(hint) => text(format!("API key ending in {hint}")).font(sans(13.0, 400.0)).color(t.muted),
        None => row()
            .gap(4.0)
            .center_y()
            .role("link")
            .on_press(move |_: &mut Desk, tx: &mut Tx| super::thread::open_link(key_page(provider), tx))
            .child(text("Get an API key").font(sans(13.0, 400.0)).color(t.muted))
            .child(icon(&icons::ARROW_UP_RIGHT, 14.0).color(t.muted)),
    };
    let placeholder = if hint.is_some() { "Paste a new key to replace it".to_owned() } else { format!("Paste your {} API key", provider.label()) };
    let input = text_input(&desk.keys[own][index], sans(13.0, 400.0))
        .key(format!("key-{}-{}", place.id(), provider.id()))
        .single_line()
        .secure()
        .color(t.fg)
        .label(format!("{} API key", provider.label()))
        .placeholder(placeholder, t.muted.alpha(0.7))
        .on_edit(move |desk: &mut Desk| &mut desk.keys[own][index])
        .on_submit(move |desk: &mut Desk, _| desk.save_key(place, provider));
    let busy = desk.key_busy == Some((place, provider));
    let ready = !busy && !desk.keys[own][index].text.trim().is_empty();
    let save = super::parts::button(t, super::parts::Kind::Primary, if hint.is_some() { "Replace" } else { "Save" }, ready);
    let save = if ready { save.on_press(move |desk: &mut Desk| desk.save_key(place, provider)) } else { save };
    let remove = hint.map(|_| {
        super::parts::button(t, super::parts::Kind::Quiet, "Remove", true).on_press(move |desk: &mut Desk| desk.remove_key(place, provider))
    });
    let problem =
        desk.key_problem.as_ref().filter(|(at, known, _)| (*at, *known) == (place, provider)).map(|(_, _, words)| note(t, words).color(t.danger));
    col()
        .w_full()
        .gap(12.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(provider_logo(provider, 20.0).color(t.fg))
                .child(text(provider.label()).font(sans(16.0, 500.0)).color(t.fg).grow(1.0))
                .child(side),
        )
        .child(row().w_full().gap(8.0).center_y().child(field(t, input).grow(1.0).shrink()).child(save).children(remove))
        .children(problem)
}

fn this_computer(desk: &Desk, t: &Theme) -> El {
    let computer = &desk.computer;
    let status = match &computer.problem {
        Some(problem) => {
            let again = small_button(t, Some(&icons::REFRESH), "Try again").on_press(|desk: &mut Desk| desk.retry_computer());
            setting(t, "Not available", problem, Some(again))
        }
        None if computer.ready => setting(t, "Ready", "Threads work in your own folders, with the tools and Git account you already use here.", None),
        None => setting(t, "Starting", "Looking for the tools threads need.", None),
    };
    let permission = desk.start.permission;
    section(t, "This computer", [status, setting(t, "New threads", permission.detail(), Some(select(desk, t, Choice::Permission, 144.0)))])
}

fn sandboxes(desk: &Desk, t: &Theme) -> Vec<El> {
    let careful = note(
        t,
        "Threads on this computer are not in a sandbox. A command you allow can do whatever you can do here. They stop when Autopr quits or this computer sleeps.",
    );
    let mut sections = vec![this_computer(desk, t), careful];
    if desk.is_signed_in() {
        sections.extend(boat(desk, t));
    } else {
        let detail = "Threads on Boat work on their own machine and keep going when this computer is off.";
        sections.push(section(t, "Boat account", [signed_out(t, "Your Boat account", detail)]));
    }
    sections
}

fn boat(desk: &Desk, t: &Theme) -> Vec<El> {
    let boat = &desk.boat;
    let detail = match (boat.connected, &boat.name) {
        (true, Some(name)) => format!("{name}. Boat bills you directly for these sandboxes."),
        (true, None) => "Boat bills you directly for these sandboxes.".into(),
        (false, _) => "Threads run in sandboxes on your own Boat account. Connect it to start a thread.".into(),
    };
    let control = boat.loaded.then(|| {
        if boat.connected {
            small_button(t, None, "Disconnect").on_press(|desk: &mut Desk| desk.show(Overlay::Disconnect(Account2::Boat)))
        } else {
            small_button(t, None, "Connect").on_press(|desk: &mut Desk, tx: &mut Tx| desk.connect(Account2::Boat, tx))
        }
    });
    let account = row()
        .w_full()
        .min_h(56.0)
        .px(16.0)
        .py(12.0)
        .gap(16.0)
        .center_y()
        .child(
            el().size(36.0, 36.0).center().radius(6.0).fill(Color::srgb(0x263fa9)).child(icon(&icons::SAILBOAT, 18.0).color(Color::srgb(0xffffff))),
        )
        .child(words(t, "Your Boat account", &detail))
        .children(control);
    vec![
        section(t, "Boat account", [account]),
        section(
            t,
            "Cleanup",
            [setting(
                t,
                "Delete unused sandboxes after",
                "Work that was never pushed is deleted with the sandbox. The thread stays.",
                Some(select(desk, t, Choice::Retention, 128.0)),
            )],
        ),
        note(
            t,
            "When a pull request merges, its sandbox is deleted right away unless it still has unpushed work. Your next message in the thread starts a new one.",
        ),
    ]
}

const MAX_INSTRUCTIONS: usize = 2_000;

fn instructions(desk: &Desk, t: &Theme, index: usize, key: &'static str, label: &str, placeholder: &str) -> El {
    let input = text_input(&desk.instructions[index], sans(13.0, 400.0))
        .key(format!("instructions-{index}"))
        .min_h(72.0)
        .color(t.fg)
        .label(label)
        .placeholder(placeholder, t.muted.alpha(0.7))
        .on_edit(move |desk: &mut Desk| &mut desk.instructions[index])
        .on_focus_lost(move |desk: &mut Desk, _| {
            let words: String = desk.instructions[index].text.chars().take(MAX_INSTRUCTIONS).collect();
            if words != desk.instructions[index].text.as_str() {
                desk.instructions[index] = TextEdit::new(words.clone());
                desk.say("Instructions can be 2,000 characters long. The rest was removed.", true);
            }
            if words != desk.preference(key, "") {
                desk.prefer(key, Value::String(words));
            }
        });
    col()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(6.0)
        .child(text(label).font(sans(12.0, 500.0)).color(t.fg(0.9)))
        .child(field(t, input).py(8.0).items_start())
        .child(text("Saved when you leave the field. Agents use these instructions for every project.").font(sans(11.5, 400.0)).color(t.muted))
}

fn git(desk: &Desk, t: &Theme) -> Vec<El> {
    let style = desk.preference("commitStyle", "repository");
    let naming = desk.preference("branchNaming", "static");
    let about_style = match style.as_str() {
        "conventional" => "Conventional Commit prefixes, with short pull request titles and descriptions.",
        "custom" => "Agents follow your instructions below for commit messages and pull requests.",
        _ => "Match the repository's recent commit messages and its pull request template.",
    };
    let about_naming = match naming.as_str() {
        "semantic" => "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.",
        "custom" => "The model follows your instructions below.",
        _ => "Every branch starts with autopr/, such as autopr/add-search or autopr/login-timeout.",
    };
    let commits = (style == "custom").then(|| {
        instructions(
            desk,
            t,
            0,
            "commitInstructions",
            "Commit and pull request instructions",
            "Start commit subjects with the ticket, such as ABC-123: fix login timeout. Keep pull request descriptions to three bullets.",
        )
    });
    let branches = (naming == "custom").then(|| {
        instructions(
            desk,
            t,
            1,
            "branchInstructions",
            "Branch naming instructions",
            "Use the ticket and a short description, such as abc-123/login-timeout.",
        )
    });
    vec![
        section(
            t,
            "Commits & pull requests",
            std::iter::once(setting(t, "Commit and pull request writing", about_style, Some(select(desk, t, Choice::CommitStyle, 192.0))))
                .chain(commits),
        ),
        section(
            t,
            "Branches",
            std::iter::once(setting(t, "Worktree branch naming", about_naming, Some(select(desk, t, Choice::BranchNaming, 176.0)))).chain(branches),
        ),
    ]
}

fn projects(desk: &Desk, t: &Theme) -> Vec<El> {
    let folders = desk.projects.iter().filter(|project| project.place() == Place::Computer).map(|project| {
        let (id, drop) = (project.project_id.clone(), project.project_id.clone());
        let path = super::start::short_path(project.path.as_deref().unwrap_or_default());
        row()
            .key(project.project_id.as_str())
            .w_full()
            .h(48.0)
            .pl(16.0)
            .pr(10.0)
            .gap(12.0)
            .center_y()
            .hover_fill(t.fg(0.03))
            .role("button")
            .label(project.name())
            .help("Start a thread in this folder")
            .on_press(move |desk: &mut Desk, tx: &mut Tx| {
                desk.pick_project(&id);
                desk.new_thread(tx);
            })
            .child(badge(t, project.name()))
            .child(text(project.name()).font(sans(13.0, 500.0)).color(t.fg))
            .child(text(path).font(mono(11.0, 400.0)).color(t.muted).truncate().grow(1.0).shrink())
            .child(
                super::parts::icon_button(t, &icons::X, 28.0, 14.0, "Remove from Autopr", t.muted)
                    .on_press(move |desk: &mut Desk| desk.show(Overlay::RemoveFolder(drop.clone()))),
            )
    });
    let open = add_row(t, "Open a folder").on_press(|desk: &mut Desk, tx: &mut Tx| desk.choose_folder(tx));
    let folders = section(t, "Folders on this computer", folders.chain([open]));
    if !desk.is_signed_in() {
        return vec![folders];
    }
    let rows = desk.projects.iter().filter(|project| project.place() == Place::Boat).map(|project| {
        let id = project.project_id.clone();
        let (owner, name) = project.repo_full_name.split_once('/').unwrap_or(("", &project.repo_full_name));
        row()
            .key(project.project_id.as_str())
            .w_full()
            .h(48.0)
            .px(16.0)
            .gap(12.0)
            .center_y()
            .hover_fill(t.fg(0.03))
            .role("button")
            .label(project.repo_full_name.as_str())
            .help("Start a thread in this project")
            .on_press(move |desk: &mut Desk, tx: &mut Tx| {
                desk.pick_project(&id);
                desk.new_thread(tx);
            })
            .child(badge(t, project.name()))
            .child(
                row()
                    .grow(1.0)
                    .shrink()
                    .child(text(format!("{owner}/")).font(sans(13.0, 400.0)).color(t.muted))
                    .child(text(name).font(sans(13.0, 500.0)).color(t.fg).truncate().shrink()),
            )
            .child(icon(&icons::GIT_BRANCH, 12.0).color(t.muted))
            .child(text(project.default_branch.as_deref().unwrap_or("main")).font(mono(11.0, 400.0)).color(t.muted))
            .child(icon(&icons::CHEVRON_RIGHT, 14.0).color(t.muted.alpha(0.6)))
    });
    let add = add_row(t, "Add a repository").on_press(|desk: &mut Desk| desk.add_repository());
    vec![folders, section(t, "Repositories", rows.chain([add]))]
}

fn add_row(t: &Theme, label: &str) -> El {
    row()
        .w_full()
        .h(48.0)
        .px(16.0)
        .gap(12.0)
        .center_y()
        .hover_fill(t.fg(0.03))
        .role("button")
        .label(label)
        .child(icon(&icons::PLUS, 16.0).color(t.muted))
        .child(text(label).font(sans(13.0, 500.0)).color(t.fg))
}
