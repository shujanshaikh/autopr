use rune::{Color, Cx, El, Tx, col, el, icon, row, text};

use super::parts::{Kind, button, icon_button, spinner};
use super::theme::{Theme, sans};
use super::{changes, dialogs, git, icons, logos, models, palette, settings, sidebar, start, thread};
use crate::app::{Account, Desk, Overlay, Route};

const BAR: f32 = 48.0;
const EDGE: f32 = 8.0;
const TAB_GAP: f32 = 6.0;
const DRAG_ROOM: f32 = 24.0;

pub fn view(desk: &Desk, cx: &mut Cx<Desk>) -> El {
    desk.look.observe(cx.system_dark());
    cx.zoom(desk.look.scale);
    let t = desk.theme();
    let (width, _) = cx.window_size();
    let width = width / desk.look.scale;
    let root = el().w_full().h_full().fill(t.sidebar).color(t.fg);
    if !desk.is_inside() {
        return root.child(gate(desk, &t));
    }
    let content = match &desk.route {
        Route::Settings(tab) => {
            let lead = if cx.chrome_insets().leading > 0.0 { 40.0 } else { EDGE };
            let top = lead.max(if cx.chrome_insets().trailing > 0.0 { 40.0 } else { EDGE });
            col()
                .w_full()
                .h_full()
                .px(EDGE)
                .pb(EDGE)
                .child(el().w_full().h(top).window_drag())
                .child(panel(&t).fill(t.bg).border(1.0, t.border).grow(1.0).min_h(0.0).w_full().child(settings::page(desk, &t, *tab)))
        }
        route => {
            let (side, taken) =
                if desk.look.sidebar { (sidebar::view(desk, &t, cx), sidebar::WIDTH) } else { (sidebar::rail(desk, &t, cx), sidebar::RAIL) };
            let inner = width - taken - EDGE;
            let page = match route {
                Route::Thread(id) => match desk.open.get(id) {
                    Some(open) => thread::page(desk, &t, open, inner - 2.0),
                    None => thread::unloaded(desk, &t, id),
                },
                _ => start::page(desk, &t, cx, inner - 2.0),
            };
            row().w_full().h_full().child(side).child(
                col()
                    .w(inner)
                    .h_full()
                    .pb(EDGE)
                    .child(tabs(desk, &t, inner, cx.chrome_insets().trailing))
                    .child(panel(&t).w_full().grow(1.0).min_h(0.0).child(page)),
            )
        }
    };
    root.child(content).children(overlay(desk, &t)).children(notice(desk, &t))
}

fn panel(t: &Theme) -> El {
    el().padding(1.0).radius(10.0).clip_rounded(10.0).fill(t.panel).border(1.0, t.sidebar_border)
}

fn tab_width(count: usize, room: f32) -> f32 {
    ((room + TAB_GAP) / count.max(1) as f32 - TAB_GAP).clamp(72.0, 224.0)
}

fn tabs(desk: &Desk, t: &Theme, width: f32, trailing: f32) -> El {
    let current = desk.current_id();
    let count = desk.tabs.len();
    let drafting = matches!(desk.route, Route::New);
    let each = tab_width(count + usize::from(drafting), width - trailing - 32.0 - 2.0 * TAB_GAP - DRAG_ROOM);
    let tab = |id: &String| {
        let on = current == Some(id.as_str());
        let (open, close, middle) = (id.clone(), id.clone(), id.clone());
        row()
            .key(format!("tab-{id}"))
            .hover_group()
            .h(32.0)
            .w(each)
            .pl(11.0)
            .pr(11.0)
            .gap(8.0)
            .center_y()
            .radius(8.0)
            .fill(if on { t.fg(0.1) } else { Color::TRANSPARENT })
            .border(1.0, if on { t.fg(0.06) } else { Color::TRANSPARENT })
            .hover_fill(if on { t.fg(0.1) } else { t.fg(0.05) })
            .role("tab")
            .a11y_selected(on)
            .label(desk.title_of(id))
            .on_press(move |desk: &mut Desk, tx: &mut Tx| desk.open_thread(&open, tx))
            .on_middle_press(move |desk: &mut Desk, tx: &mut Tx| desk.close_tab(&middle, tx))
            .child(icon(&icons::CHAT, 14.0).color(t.fg(0.7)))
            .child(
                el().grow(1.0)
                    .shrink()
                    .clip_fade_x_edges(0.0, 20.0)
                    .child(text(desk.title_of(id)).font(sans(13.0, 400.0)).color(t.fg(if on { 1.0 } else { 0.6 })).nowrap()),
            )
            .children((count > 1 || on).then(|| {
                icon_button(t, &icons::X, 20.0, 12.0, "Close tab", t.muted)
                    .pin(None, Some(6.0), Some(6.0), None)
                    .fill(t.sidebar_accent)
                    .group_opacity(0.0, 1.0)
                    .on_press(move |desk: &mut Desk, tx: &mut Tx| desk.close_tab(&close, tx))
            }))
    };
    row()
        .w_full()
        .h(BAR)
        .pr(trailing)
        .gap(6.0)
        .center_y()
        .window_drag()
        .child(
            row()
                .key("tabs")
                .shrink()
                .min_w(0.0)
                .gap(TAB_GAP)
                .center_y()
                .scroll_x()
                .scroll_edge_fade(16.0)
                .children(desk.tabs.iter().map(tab))
                .children(drafting.then(|| draft(t, each))),
        )
        .child(icon_button(t, &icons::PLUS, 32.0, 16.0, "New thread", t.muted).on_press(Desk::new_thread))
        .child(el().grow(1.0).h_full())
}

fn draft(t: &Theme, width: f32) -> El {
    row()
        .key("tab-new")
        .h(32.0)
        .w(width)
        .px(11.0)
        .gap(8.0)
        .center_y()
        .radius(8.0)
        .fill(t.fg(0.1))
        .border(1.0, t.fg(0.06))
        .role("tab")
        .a11y_selected(true)
        .label("New thread")
        .child(icon(&icons::COMPOSE, 14.0).color(t.fg(0.7)))
        .child(text("New thread").font(sans(13.0, 400.0)).color(t.fg).nowrap())
}

fn overlay(desk: &Desk, t: &Theme) -> Option<El> {
    let open = desk.current();
    Some(match desk.overlay.as_ref()? {
        Overlay::Row { thread, page } => sidebar::row_menu(desk, t, thread, *page),
        Overlay::Projects => start::projects_menu(desk, t),
        Overlay::Places => start::places_menu(desk, t),
        Overlay::Permissions(at) => super::composer::permission_menu(desk, t, *at),
        Overlay::Branches => start::branches_menu(desk, t),
        Overlay::Models(at) => models::picker(desk, t, *at),
        Overlay::Git => git::menu(t, open?),
        Overlay::Header => dialogs::thread_menu(t, open?),
        Overlay::Account => sidebar::account_menu(desk, t),
        Overlay::Scope => changes::scope_menu(t, open?),
        Overlay::Palette => palette::view(desk, t),
        Overlay::AddRepository => start::repository_dialog(desk, t),
        Overlay::Commit { action } => git::commit_dialog(desk, t, *action),
        Overlay::Delete { thread } => dialogs::delete(desk, t, thread),
        Overlay::Rename { thread } => dialogs::rename(desk, t, thread),
        Overlay::Choice(choice) => settings::choice_menu(desk, t, *choice),
        Overlay::Picture(name) => dialogs::picture(desk, name)?,
        Overlay::Disconnect(account) => dialogs::disconnect(t, *account),
        Overlay::RemoveFolder(id) => dialogs::remove_folder(desk, t, id),
        Overlay::Quit => dialogs::quit(t),
    })
}

fn notice(desk: &Desk, t: &Theme) -> Option<El> {
    let notice = desk.notice.as_ref()?;
    let (glyph, ink) = if notice.bad { (&icons::CIRCLE_ALERT, t.danger) } else { (&icons::CIRCLE_CHECK, t.good) };
    Some(
        el().pin(Some(0.0), None, Some(0.0), Some(24.0)).raise().justify_center().child(
            row()
                .max_w(480.0)
                .min_h(36.0)
                .px(14.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .radius(10.0)
                .fill(t.popover)
                .border(1.0, t.fg(0.1))
                .shadow(8.0, 24.0, Color::srgb(0).alpha(0.3))
                .role("status")
                .on_press(|desk: &mut Desk| desk.notice = None)
                .child(icon(glyph, 14.0).color(ink))
                .child(text(&notice.text).font(sans(13.0, 400.0)).color(t.fg).wrap().shrink()),
        ),
    )
}

fn gate(desk: &Desk, t: &Theme) -> El {
    let words = |words: &str| text(words).font(sans(13.0, 400.0)).color(t.muted).wrap();
    let quiet = |label: &str| button(t, Kind::Quiet, label, true);
    let sign_in = || button(t, Kind::Primary, "Sign in", true).on_press(|desk: &mut Desk| desk.sign_in());
    let here = || button(t, Kind::Quiet, "Use it on this computer", true).on_press(Desk::enter_computer);
    let body = match &desk.account {
        Account::SignedOut { .. } if desk.broken.is_some() => {
            col().items_center().gap(16.0).child(words(desk.broken.as_deref().unwrap_or_default())).child(here())
        }
        Account::Restoring | Account::Finishing | Account::In(_) => col().items_center().child(spinner(16.0, t.muted)),
        Account::SignedOut { problem } => col()
            .items_center()
            .gap(16.0)
            .child(words("Sign in with the account you use on the web, or work on this computer without one."))
            .children(problem.as_deref().map(|problem| words(problem).color(t.danger)))
            .child(row().gap(8.0).child(here()).child(sign_in())),
        Account::Opening => col().items_center().gap(16.0).child(words("Opening your browser…")),
        Account::Waiting(_) => col().items_center().gap(16.0).child(words("Finish signing in in your browser. Autopr continues on its own.")).child(
            row()
                .gap(8.0)
                .child(quiet("Cancel").on_press(|desk: &mut Desk| desk.cancel_sign_in()))
                .child(quiet("Open the browser again").on_press(|desk: &mut Desk| desk.sign_in())),
        ),
    };
    col().w_full().h_full().child(el().w_full().h(BAR).window_drag()).child(
        el().w_full().grow(1.0).center().pb(BAR).child(
            col()
                .max_w(360.0)
                .items_center()
                .gap(20.0)
                .child(icon(&logos::AUTOPR_LOGO, 48.0).color(t.fg))
                .child(text("Autopr").font(sans(20.0, 500.0)).color(t.fg))
                .child(body),
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_share_the_room_until_they_are_as_narrow_as_they_get() {
        assert_eq!(tab_width(1, 800.0), 224.0);
        assert_eq!(tab_width(5, 500.0) * 5.0 + 4.0 * TAB_GAP, 500.0);
        assert_eq!(tab_width(20, 500.0), 72.0);
    }
}
