use rune::{Align, Color, El, Icon, LoopSpec, Side, Transition, Tx, col, el, icon, row, text};

use super::icons;
use super::theme::{Theme, mono, sans};
use crate::app::Desk;
use crate::model::models::Provider;
use crate::model::thread::{initials, name_hue};

pub fn icon_button(t: &Theme, glyph: &'static Icon, size: f32, glyph_size: f32, help: &str, ink: Color) -> El {
    el().size(size, size)
        .center()
        .radius(if size > 26.0 { 8.0 } else { 5.0 })
        .hover_fill(t.fg(0.08))
        .press_fill(t.fg(0.12))
        .role("button")
        .label(help)
        .help(help)
        .child(icon(glyph, glyph_size).color(ink))
}

pub fn spinner(size: f32, color: Color) -> El {
    icon(&icons::LOADER, size).color(color).looping(LoopSpec::rotation(1.0))
}

pub fn shimmer(content: El) -> El {
    content.looping(LoopSpec::opacity(1.4, 0.0, 0.45, 1.0))
}

pub fn badge(t: &Theme, name: &str) -> El {
    let hue = name_hue(name);
    let ink = if t.dark { rune::oklch(0.78, 0.1, hue) } else { rune::oklch(0.5, 0.13, hue) };
    row()
        .h(16.0)
        .px(4.0)
        .center()
        .radius(4.0)
        .fill(rune::oklch(0.6, 0.12, hue).alpha(0.14))
        .child(text(initials(name)).font(sans(8.5, 600.0)).color(ink))
}

pub fn provider_logo(provider: Provider, size: f32) -> El {
    icon(
        match provider {
            Provider::Anthropic => &super::logos::ANTHROPIC_LOGO,
            Provider::Openai => &super::logos::OPENAI_LOGO,
        },
        size,
    )
}

pub fn counts(t: &Theme, added: usize, removed: usize, size: f32) -> El {
    let count = |sign: &str, count: usize, color: Color| (count > 0).then(|| text(format!("{sign}{count}")).font(mono(size, 400.0)).color(color));
    row().gap(4.0).center_y().children(count("+", added, t.added)).children(count("−", removed, t.removed))
}

pub fn popover(t: &Theme, width: f32) -> El {
    col()
        .w(width)
        .fill(t.popover)
        .radius(10.0)
        .border(1.0, if t.dark { t.popover } else { t.border })
        .shadow(12.0, 32.0, Color::srgb(0).alpha(if t.dark { 0.45 } else { 0.16 }))
        .transition(Transition::opacity())
}

pub fn hanging(content: El, anchor: &str, side: Side, align: Align) -> El {
    content.anchored_fit(anchor, side, align, 6.0).raise().modal(true, |desk: &mut Desk| desk.close_overlay()).focus_return(anchor)
}

pub struct Item {
    glyph: Option<El>,
    label: String,
    detail: Option<String>,
    trailing: Option<El>,
    danger: bool,
    disabled: bool,
}

impl Item {
    pub fn new(label: impl Into<String>) -> Item {
        Item { glyph: None, label: label.into(), detail: None, trailing: None, danger: false, disabled: false }
    }

    pub fn glyph(mut self, glyph: &'static Icon) -> Item {
        self.glyph = Some(icon(glyph, 14.0));
        self
    }

    pub fn leading(mut self, leading: El) -> Item {
        self.glyph = Some(leading);
        self
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Item {
        self.detail = Some(detail.into());
        self
    }

    pub fn trailing(mut self, trailing: El) -> Item {
        self.trailing = Some(trailing);
        self
    }

    pub fn checked(self, t: &Theme, checked: bool) -> Item {
        if checked { self.trailing(icon(&icons::CHECK, 14.0).color(t.fg(0.7))) } else { self }
    }

    pub fn danger(mut self) -> Item {
        self.danger = true;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Item {
        self.disabled = disabled;
        self
    }

    pub fn build(self, t: &Theme, press: impl Fn(&mut Desk, &mut Tx) + 'static) -> El {
        let ink = if self.danger { t.danger } else { t.fg(if self.disabled { 0.35 } else { 0.85 }) };
        let words = col()
            .grow(1.0)
            .shrink()
            .child(text(&self.label).font(sans(13.0, 400.0)).color(ink).truncate())
            .children(self.detail.map(|detail| text(detail).font(sans(11.0, 400.0)).color(t.muted).wrap()));
        let item = row()
            .w_full()
            .min_h(29.0)
            .px(8.0)
            .py(5.0)
            .gap(10.0)
            .center_y()
            .radius(6.0)
            .role("menuitem")
            .label(self.label)
            .children(self.glyph.map(|glyph| glyph.color(if self.danger { t.danger } else { t.fg(0.55) })))
            .child(words)
            .children(self.trailing);
        if self.disabled { item.disabled(true) } else { item.hover_fill(if self.danger { t.danger.alpha(0.12) } else { t.pick }).on_press(press) }
    }
}

pub fn separator(t: &Theme) -> El {
    el().h(1.0).w_full().my(4.0).fill(t.border)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Primary,
    Quiet,
    Danger,
}

pub fn button(t: &Theme, kind: Kind, label: &str, enabled: bool) -> El {
    let (fill, ink, edge) = match kind {
        Kind::Primary => (t.fg, t.bg, Color::TRANSPARENT),
        Kind::Quiet => (Color::TRANSPARENT, t.fg(0.85), t.fg(0.12)),
        Kind::Danger => (t.danger.alpha(0.14), t.danger, t.danger.alpha(0.3)),
    };
    let base = row()
        .h(32.0)
        .px(12.0)
        .gap(6.0)
        .center()
        .radius(8.0)
        .fill(fill)
        .border(1.0, edge)
        .role("button")
        .label(label)
        .child(text(label).font(sans(13.0, 500.0)).color(ink));
    if enabled {
        base.hover_fill(match kind {
            Kind::Primary => t.fg(0.88),
            Kind::Quiet => t.fg(0.05),
            Kind::Danger => t.danger.alpha(0.22),
        })
        .press_scale(0.98)
    } else {
        base.opacity(0.5).disabled(true)
    }
}

pub fn field(t: &Theme, input: El) -> El {
    row()
        .w_full()
        .min_h(34.0)
        .px(10.0)
        .center_y()
        .radius(8.0)
        .fill(t.fg(0.04))
        .border(1.0, t.fg(0.1))
        .child(input.grow(1.0).caret(t.fg, t.primary.alpha(0.35)))
}

pub fn dialog(t: &Theme, width: f32, content: impl IntoIterator<Item = El>) -> El {
    super::start::veil().child(
        popover(t, width).padding(20.0).gap(14.0).max_w_full().role("dialog").modal(true, |desk: &mut Desk| desk.close_overlay()).children(content),
    )
}

pub fn heading(t: &Theme, title: &str, detail: Option<&str>) -> El {
    col()
        .gap(6.0)
        .child(text(title).font(sans(15.0, 600.0)).color(t.fg))
        .children(detail.map(|detail| text(detail).font(sans(13.0, 400.0)).color(t.muted).wrap()))
}

pub fn switch(t: &Theme, on: bool) -> El {
    let knob = el().size(16.0, 16.0).radius(8.0).fill(if on { t.on_primary } else { t.fg(0.7) });
    row()
        .size(36.0, 20.0)
        .center_y()
        .px(2.0)
        .radius(10.0)
        .fill(if on { t.primary } else { t.fg(0.14) })
        .role("switch")
        .a11y_selected(on)
        .child(if on { el().w(16.0) } else { el() })
        .child(knob)
}

pub fn shortcut(keys: &str) -> String {
    if cfg!(target_os = "macos") {
        keys.replace("mod+", "⌘").replace("alt+", "⌥").replace("shift+", "⇧")
    } else {
        keys.replace("mod+", "Ctrl+").replace("alt+", "Alt+").replace("shift+", "Shift+")
    }
}
