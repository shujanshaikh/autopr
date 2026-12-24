use std::cell::{Cell, RefCell};
use std::rc::Rc;

use rune::ColorScheme;
use rune::prefs::Prefs;

use crate::ui::theme::{DiffColors, Theme};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    System,
    Light,
    Dark,
}

impl Mode {
    pub const ALL: [Mode; 3] = [Mode::System, Mode::Light, Mode::Dark];

    pub fn id(self) -> &'static str {
        match self {
            Mode::System => "system",
            Mode::Light => "light",
            Mode::Dark => "dark",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Mode::System => "System",
            Mode::Light => "Light",
            Mode::Dark => "Dark",
        }
    }

    pub fn scheme(self) -> ColorScheme {
        match self {
            Mode::System => ColorScheme::System,
            Mode::Light => ColorScheme::Light,
            Mode::Dark => ColorScheme::Dark,
        }
    }
}

pub const TEXT_SIZES: [(&str, f32); 4] = [("Small", 0.9), ("Default", 1.0), ("Large", 1.1), ("Larger", 1.25)];

pub struct Look {
    pub palette: String,
    pub mode: Mode,
    pub diff: DiffColors,
    pub scale: f32,
    pub sidebar: bool,
    pub split: bool,
    pub notify: bool,
    pub tray: bool,
    theme: RefCell<Option<Rc<Theme>>>,
    dark: Cell<bool>,
}

impl Look {
    pub fn load(prefs: &Prefs) -> Look {
        let text = |key: &str| prefs.get::<String>(key);
        let flag = |key: &str, default: bool| prefs.get::<bool>(key).unwrap_or(default);
        let mode = text("mode").and_then(|id| Mode::ALL.into_iter().find(|mode| mode.id() == id)).unwrap_or_default();
        let scale = prefs.get::<f64>("text-scale").map_or(1.0, |scale| scale as f32).clamp(0.75, 1.5);
        Look {
            palette: text("palette").unwrap_or_else(|| "autopr".into()),
            mode,
            diff: if flag("blue-orange-diffs", false) { DiffColors::BlueOrange } else { DiffColors::GreenRed },
            scale,
            sidebar: flag("sidebar", true),
            split: flag("split-diffs", false),
            notify: flag("notify", true),
            tray: flag("tray", true),
            theme: RefCell::new(None),
            dark: Cell::new(true),
        }
    }

    pub fn save(&self, prefs: &mut Prefs) {
        let flags = [
            ("blue-orange-diffs", self.diff == DiffColors::BlueOrange),
            ("sidebar", self.sidebar),
            ("split-diffs", self.split),
            ("notify", self.notify),
            ("tray", self.tray),
        ];
        let mut saved = [prefs.set("palette", self.palette.as_str()), prefs.set("mode", self.mode.id())].into_iter().all(|set| set.is_ok());
        saved &= prefs.set("text-scale", &f64::from(self.scale)).is_ok();
        for (key, value) in flags {
            saved &= prefs.set(key, &value).is_ok();
        }
        if !saved {
            eprintln!("autopr: could not save the app settings");
        }
        self.theme.replace(None);
    }

    pub fn observe(&self, system_dark: bool) {
        let dark = match self.mode {
            Mode::System => system_dark,
            Mode::Light => false,
            Mode::Dark => true,
        };
        if self.dark.replace(dark) != dark {
            self.theme.replace(None);
        }
    }

    pub fn theme(&self) -> Rc<Theme> {
        self.theme.borrow_mut().get_or_insert_with(|| Rc::new(Theme::new(&self.palette, self.dark.get(), self.diff))).clone()
    }
}
