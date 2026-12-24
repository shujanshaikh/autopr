use rune::{Color, Family, TextStyle, oklch};
use rune_kit::syntax::{Highlighter, Syntax, SyntaxTheme};
use rune_kit::{Kit, MarkdownStyle, PaletteSeed};

use super::palettes::PALETTES;

#[derive(Clone, Copy, Debug)]
pub enum Ink {
    Oklch(f32, f32, f32),
    Hex(u32),
}

impl Ink {
    pub fn color(self) -> Color {
        match self {
            Ink::Oklch(l, c, h) => oklch(l, c, h),
            Ink::Hex(rgb) => Color::srgb(rgb),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PaletteInks {
    pub bg: Ink,
    pub panel: Ink,
    pub sidebar: Ink,
    pub fg: Ink,
    pub muted: Ink,
    pub border: Ink,
    pub primary: Ink,
    pub on_primary: Ink,
}

#[derive(Debug)]
pub struct PaletteSource {
    pub id: &'static str,
    pub label: &'static str,
    pub light: PaletteInks,
    pub dark: PaletteInks,
}

pub fn palette(id: &str) -> &'static PaletteSource {
    PALETTES.iter().find(|palette| palette.id == id).unwrap_or(&PALETTES[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileTint {
    Amber,
    Blue,
    Cyan,
    Gray,
    Green,
    Orange,
    Purple,
    Red,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DiffColors {
    #[default]
    GreenRed,
    BlueOrange,
}

#[derive(Clone)]
pub struct Theme {
    pub dark: bool,
    pub bg: Color,
    pub panel: Color,
    pub sidebar: Color,
    pub sidebar_accent: Color,
    pub sidebar_border: Color,
    pub fg: Color,
    pub muted: Color,
    pub soft: Color,
    pub accent: Color,
    pub border: Color,
    pub popover: Color,
    pub pick: Color,
    pub primary: Color,
    pub on_primary: Color,
    pub primary_text: Color,
    pub danger: Color,
    pub good: Color,
    pub warn: Color,
    pub added: Color,
    pub removed: Color,
    pub kit: Kit,
    pub markdown: MarkdownStyle,
    pub syntax: SyntaxTheme,
    pub diff_syntax: SyntaxTheme,
    pub key: u64,
}

const TRACKING: f32 = -0.16;

pub fn sans(size: f32, weight: f32) -> TextStyle {
    TextStyle { tracking: TRACKING, line_height: (size * 1.5).round(), ..TextStyle::new(size, weight) }
}

pub fn title(size: f32) -> TextStyle {
    TextStyle { tracking: -0.8, ..sans(size, 500.0) }
}

pub fn mono(size: f32, weight: f32) -> TextStyle {
    TextStyle { family: Family::Mono, ..sans(size, weight) }
}

fn to_oklab(c: Color) -> [f32; 3] {
    let l = (0.412_221_46 * c.r + 0.536_332_55 * c.g + 0.051_445_995 * c.b).cbrt();
    let m = (0.211_903_5 * c.r + 0.680_699_5 * c.g + 0.107_396_96 * c.b).cbrt();
    let s = (0.088_302_46 * c.r + 0.281_718_85 * c.g + 0.629_978_7 * c.b).cbrt();
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

pub fn css_mix(base: Color, over: Color, amount: f32) -> Color {
    let (from, to) = (to_oklab(base), to_oklab(over));
    let [l, a, b] = [0, 1, 2].map(|i| from[i] + (to[i] - from[i]) * amount);
    oklch(l, a.hypot(b), b.atan2(a).to_degrees())
}

const SYNTAX: [(Syntax, u32, u32); 9] = [
    (Syntax::Comment, 0x6a737d, 0x6a737d),
    (Syntax::Keyword, 0xd73a49, 0xf97583),
    (Syntax::Operator, 0xd73a49, 0xf97583),
    (Syntax::String, 0x032f62, 0x9ecbff),
    (Syntax::Number, 0x005cc5, 0x79b8ff),
    (Syntax::Property, 0x005cc5, 0x79b8ff),
    (Syntax::Function, 0x6f42c1, 0xb392f0),
    (Syntax::Type, 0x6f42c1, 0xb392f0),
    (Syntax::Punctuation, 0x24292e, 0xe1e4e8),
];

const DIFF_SYNTAX: [(Syntax, u32, u32); 9] = [
    (Syntax::Comment, 0x84848a, 0x84848a),
    (Syntax::Keyword, 0xfc2b73, 0xff678d),
    (Syntax::Operator, 0x08c0ef, 0x08c0ef),
    (Syntax::String, 0x199f43, 0x5ecc71),
    (Syntax::Number, 0x1ca1c7, 0x68cdf2),
    (Syntax::Property, 0xd47628, 0xffa359),
    (Syntax::Function, 0x7b43f8, 0x9d6afb),
    (Syntax::Type, 0xc635e4, 0xd568ea),
    (Syntax::Punctuation, 0x79797f, 0x79797f),
];

impl Theme {
    pub fn new(id: &str, dark: bool, diff: DiffColors) -> Theme {
        let source = palette(id);
        let inks = if dark { source.dark } else { source.light };
        let own = source.id == "autopr";
        let [bg, panel, sidebar, fg, muted, border, primary, on_primary] =
            [inks.bg, inks.panel, inks.sidebar, inks.fg, inks.muted, inks.border, inks.primary, inks.on_primary].map(Ink::color);
        let white = Color::srgb(0xffffff);
        let black = Color::srgb(0x000000);
        let (soft, accent, sidebar_accent, sidebar_border, popover) = match (own, dark) {
            (true, true) => (Color::srgb(0x1a1a1b), Color::srgb(0x222223), Color::srgb(0x1a1a1b), Color::srgb(0x1a1a1b), oklch(0.2645, 0.0, 0.0)),
            (true, false) => (oklch(0.9551, 0.0, 0.0), oklch(0.9491, 0.0, 0.0), oklch(0.928, 0.0, 0.0), oklch(0.902, 0.0, 0.0), white),
            (false, _) => (
                css_mix(panel, fg, 0.06),
                css_mix(panel, fg, 0.09),
                css_mix(sidebar, fg, 0.08),
                border,
                if dark { css_mix(panel, fg, 0.07) } else { css_mix(panel, white, 0.5) },
            ),
        };
        let primary_text = match (own, dark) {
            (true, true) => oklch(0.70, 0.13, 268.0),
            (true, false) => oklch(0.48, 0.19, 268.0),
            (false, true) => css_mix(primary, white, 0.25),
            (false, false) => css_mix(primary, black, 0.30),
        };
        let danger = oklch(0.6533, 0.2343, 32.6348);
        let success = if dark { oklch(0.72, 0.14, 155.0) } else { oklch(0.52, 0.14, 155.0) };
        let (added, removed) = match (diff, dark) {
            (DiffColors::GreenRed, _) => (success, danger),
            (DiffColors::BlueOrange, true) => (oklch(0.70, 0.14, 250.0), oklch(0.74, 0.15, 58.0)),
            (DiffColors::BlueOrange, false) => (oklch(0.50, 0.16, 252.0), oklch(0.58, 0.16, 50.0)),
        };
        let mut kit = Kit::from_palette(PaletteSeed { bg: panel, fg, accent: primary });
        kit.c.surface_raised = soft;
        kit.c.surface_float = popover;
        kit.c.border_base = border;
        kit.c.text_muted = muted;
        kit.c.text_faint = muted.alpha(0.6);
        let markdown = markdown(&kit, dark, fg, muted, border, soft, primary_text, (added, removed));
        let colored = |inks: &[(Syntax, u32, u32)]| {
            inks.iter()
                .fold(SyntaxTheme::from_kit(&kit), |theme, (kind, light, night)| theme.with(*kind, Color::srgb(if dark { *night } else { *light })))
        };
        let (syntax, diff_syntax) = (colored(&SYNTAX), colored(&DIFF_SYNTAX));
        let index = PALETTES.iter().position(|known| known.id == source.id).unwrap_or(0) as u64;
        Theme {
            dark,
            bg,
            panel,
            sidebar,
            sidebar_accent,
            sidebar_border,
            fg,
            muted,
            soft,
            accent,
            border,
            popover,
            pick: match (own, dark) {
                (true, true) => Color::srgb(0x1b1b1b),
                _ => accent,
            },
            primary,
            on_primary,
            primary_text,
            danger,
            good: if dark { oklch(0.765, 0.177, 163.223) } else { oklch(0.596, 0.145, 163.225) },
            warn: if dark { oklch(0.828, 0.189, 84.429) } else { oklch(0.666, 0.179, 58.318) },
            added,
            removed,
            kit,
            markdown,
            syntax,
            diff_syntax,
            key: index << 2 | u64::from(dark) << 1 | u64::from(diff == DiffColors::BlueOrange),
        }
    }

    pub fn fg(&self, alpha: f32) -> Color {
        self.fg.alpha(alpha)
    }

    pub fn syntax_spans(&self, language: &str, code: &str) -> Vec<rune::Span> {
        self.syntax.spans(&Highlighter::builtin().highlight(Some(language), code), 0)
    }

    pub fn file_tint(&self, tint: FileTint) -> Color {
        let hue = match tint {
            FileTint::Gray => return oklch(if self.dark { 0.7 } else { 0.52 }, 0.0, 0.0),
            FileTint::Amber => (0.1, 0.085, 80.0),
            FileTint::Blue => (0.11, 0.085, 250.0),
            FileTint::Cyan => (0.09, 0.075, 210.0),
            FileTint::Green => (0.1, 0.085, 155.0),
            FileTint::Orange => (0.11, 0.085, 50.0),
            FileTint::Purple => (0.11, 0.085, 300.0),
            FileTint::Red => (0.12, 0.085, 20.0),
        };
        if self.dark { oklch(0.76, hue.1, hue.2) } else { oklch(0.56, hue.0, hue.2) }
    }
}

#[allow(clippy::too_many_arguments)]
fn markdown(kit: &Kit, dark: bool, fg: Color, muted: Color, border: Color, soft: Color, link: Color, diff: (Color, Color)) -> MarkdownStyle {
    let body = TextStyle { line_height: 23.8, ..sans(14.0, 400.0) };
    let heading = |size: f32| TextStyle { line_height: (size * 1.4).round(), ..sans(size, 600.0) };
    let mut style = MarkdownStyle::from_kit(kit)
        .body_font(body)
        .text(fg.alpha(0.85))
        .muted(muted)
        .link(link)
        .link_underline(link.alpha(0.4))
        .inline_code_bg(fg.alpha(0.09))
        .inline_code_font(0.86, 500.0)
        .code_block(soft.mix(kit.c.bg_base, 0.5), border.alpha(0.5))
        .code_block_padding(14.0, 14.0)
        .code_block_radius(6.0)
        .code_block_font(TextStyle { line_height: 20.15, ..mono(13.0, 400.0) })
        .heading_color(fg)
        .strong_weight(600.0)
        .list(24.0, 8.0)
        .quote(border, 2.0, 14.0, muted)
        .paragraph_margin(0.0, 22.0)
        .list_margin(0.0, 10.0)
        .code_margin(0.0, 22.0)
        .table_margin(0.0, 22.0)
        .table_rules(border)
        .table_header_fill(Color::TRANSPARENT)
        .table_header_text(fg)
        .rule(border)
        .diff(diff.0.alpha(0.12), diff.1.alpha(0.12))
        .selection(link.alpha(0.3));
    for (level, size) in [(1, 30.0), (2, 24.0), (3, 20.0), (4, 18.0), (5, 16.0), (6, 14.0)] {
        style = style.heading_font(level, heading(size)).heading_margin(level, 32.0, 22.0);
    }
    for (kind, light, night) in SYNTAX {
        style = style.syntax(kind, Color::srgb(if dark { night } else { light }));
    }
    style
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_palette_builds_a_readable_theme() {
        for source in PALETTES {
            for dark in [false, true] {
                let theme = Theme::new(source.id, dark, DiffColors::GreenRed);
                assert!(contrast(theme.fg, theme.panel) >= 4.5, "{} dark={dark}", source.id);
            }
        }
        assert_eq!(palette("missing").id, "autopr");
    }

    fn contrast(a: Color, b: Color) -> f32 {
        let light = |c: Color| 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b + 0.05;
        let (a, b) = (light(a), light(b));
        a.max(b) / a.min(b)
    }
}
