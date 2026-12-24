use rune::{Align, El, ScrollSpec, Side, col, el, icon, row, text};

use super::icons;
use super::parts::{hanging, popover, provider_logo};
use super::start::search_box;
use super::theme::{Theme, sans};
use crate::app::{Desk, PickerAt, Tab};
use crate::model::models::{ModelOption, Provider, effort_label};

fn heading(t: &Theme, leading: El, label: &str) -> El {
    row().w_full().h(28.0).px(8.0).gap(6.0).center_y().child(leading.color(t.muted)).child(text(label).font(sans(12.0, 500.0)).color(t.muted))
}

fn option(desk: &Desk, t: &Theme, at: PickerAt, model: &ModelOption, scope: &str) -> El {
    let current = desk.model_at(at).is_some_and(|known| known.key() == model.key());
    let (provider, id) = (model.provider, model.id.clone());
    row()
        .key(format!("{scope}-{}", model.key()))
        .w_full()
        .h(32.0)
        .px(8.0)
        .gap(10.0)
        .center_y()
        .radius(6.0)
        .fill(if current { t.pick } else { rune::Color::TRANSPARENT })
        .hover_fill(t.pick)
        .role("option")
        .a11y_selected(current)
        .label(model.label.as_str())
        .on_press(move |desk: &mut Desk| desk.pick_model(at, provider, &id))
        .child(provider_logo(model.provider, 16.0).color(t.fg))
        .child(text(&model.label).font(sans(13.0, 400.0)).color(t.fg).truncate().grow(1.0).shrink())
        .children(current.then(|| icon(&icons::CHECK, 14.0).color(t.fg(0.8))))
}

pub fn picker(desk: &Desk, t: &Theme, at: PickerAt) -> El {
    let search = desk.search.text.trim().to_lowercase();
    let options = desk.harness_for(desk.place_at(at)).map(|harness| harness.options.as_slice()).unwrap_or(&[]);
    let shown: Vec<&ModelOption> =
        options.iter().filter(|model| model.label.to_lowercase().contains(&search) || model.id.contains(&search)).collect();
    let mut rows = Vec::new();
    let favorites: Vec<_> = shown.iter().filter(|model| desk.favorites.contains(&model.key())).collect();
    if !favorites.is_empty() {
        rows.push(heading(t, icon(&icons::STAR, 12.0), "Favorites"));
        rows.extend(favorites.iter().map(|model| option(desk, t, at, model, "favorite")));
    }
    for provider in Provider::ALL {
        let mut models = shown.iter().filter(|model| model.provider == provider).peekable();
        if models.peek().is_some() {
            rows.push(heading(t, provider_logo(provider, 12.0), provider.label()));
            rows.extend(models.map(|model| option(desk, t, at, model, "all")));
        }
    }
    if rows.is_empty() {
        let words = if options.is_empty() { "Add a model key in Settings to choose a model." } else { "No matching models" };
        rows.push(el().padding(16.0).child(text(words).font(sans(13.0, 400.0)).color(t.muted).wrap()).on_press(move |desk: &mut Desk| {
            if desk.harness_for(desk.place_at(at)).is_none_or(|harness| harness.options.is_empty()) {
                desk.show_settings(Tab::Models);
            }
        }));
    }
    let list = popover(t, 320.0)
        .max_h(352.0)
        .child(search_box(desk, t, "models-search", "Search models"))
        .child(col().w_full().padding(4.0).max_h(314.0).scroll(ScrollSpec { stick_bottom: false }).children(rows));
    let card = desk.model_at(at).map(|model| details(desk, t, at, model));
    let both = row().gap(8.0).items_end().key("models").child(list).children(card);
    hanging(both, "model", Side::Top, Align::Start)
}

fn details(desk: &Desk, t: &Theme, at: PickerAt, model: &ModelOption) -> El {
    let effort = desk.effort_at(at);
    let key = model.key();
    let favorite = desk.favorites.contains(&key);
    let fact = |label: &str, value: String| {
        row()
            .w_full()
            .gap(12.0)
            .child(text(label).font(sans(13.0, 400.0)).color(t.muted).grow(1.0))
            .child(text(value).font(sans(13.0, 400.0)).color(t.fg).truncate().shrink())
    };
    let slider = (!model.efforts.is_empty()).then(|| {
        let at_index = effort.as_ref().and_then(|effort| model.efforts.iter().position(|known| known == effort));
        let filled = at_index.map_or(0, |index| index + 1);
        let total = model.efforts.len();
        let track = 288.0 - 28.0 - 2.0;
        let stops = model.efforts.iter().enumerate().map(|(index, known)| {
            let pick = known.clone();
            let tick = (index + 1 < total && index + 1 != filled).then(|| el().size(1.0, 10.0).fill(t.muted.alpha(0.35)));
            row()
                .grow(1.0)
                .h_full()
                .center_y()
                .justify_end()
                .role("radio")
                .label(effort_label(known))
                .help(effort_label(known))
                .a11y_selected(at_index == Some(index))
                .on_press(move |desk: &mut Desk| desk.pick_effort(at, &pick))
                .children(tick)
        });
        let fill = el()
            .absolute(0.0, 0.0)
            .h(32.0)
            .w(track * filled as f32 / total as f32)
            .radius(8.0)
            .fill(t.primary.alpha(0.55))
            .child(el().pin(None, Some(4.0), Some(4.0), Some(4.0)).w(10.0).radius(5.0).fill(rune::Color::srgb(0xffffff)));
        col()
            .w_full()
            .px(14.0)
            .py(12.0)
            .gap(8.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], t.popover)
            .child(
                row()
                    .w_full()
                    .child(text("Reasoning").font(sans(13.0, 400.0)).color(t.muted).grow(1.0))
                    .child(text(effort.as_deref().map_or_else(|| "Default".into(), effort_label)).font(sans(13.0, 400.0)).color(t.fg)),
            )
            .child(row().w_full().h(32.0).radius(8.0).fill(t.fg(0.05)).children((filled > 0).then_some(fill)).children(stops))
    });
    popover(t, 288.0)
        .child(
            col()
                .w_full()
                .px(14.0)
                .py(12.0)
                .gap(8.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(provider_logo(model.provider, 16.0).color(t.fg))
                        .child(text(&model.label).font(sans(14.0, 500.0)).color(t.fg).truncate()),
                )
                .child(fact("Model", model.id.clone())),
        )
        .children(slider)
        .child(
            el().w_full().padding(6.0).border_sides([1.0, 0.0, 0.0, 0.0], t.popover).child(
                row()
                    .w_full()
                    .h(36.0)
                    .gap(8.0)
                    .center()
                    .radius(8.0)
                    .fill(t.pick.alpha(0.6))
                    .hover_fill(t.pick)
                    .role("button")
                    .on_press(move |desk: &mut Desk| desk.toggle_favorite(&key))
                    .child(icon(if favorite { &icons::STAR } else { &icons::PLUS }, 14.0).color(t.fg))
                    .child(text(if favorite { "Remove from favorites" } else { "Add to favorites" }).font(sans(13.0, 400.0)).color(t.fg)),
            ),
        )
}
