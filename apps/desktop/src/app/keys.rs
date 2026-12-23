use rune::{Key, KeyEvent, Tx};

use super::{COMPOSER, Desk, Overlay, PickerAt, Route, Tab};
use crate::native;
use crate::ui::palette;

impl Desk {
    pub fn on_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        if event.key == Key::Command('q') && !cfg!(target_os = "macos") {
            native::quit(self, tx);
            return true;
        }
        if !self.is_inside() {
            return false;
        }
        let mods = event.mods;
        match &event.key {
            Key::Command('k') if !mods.alt => self.toggle_palette(tx),
            Key::Command('o') if mods.shift => self.new_thread(tx),
            Key::Command('o') => self.choose_folder(tx),
            Key::Command('n') => self.new_thread(tx),
            Key::Command(',') => self.show_settings(Tab::General),
            Key::Command('b') if !mods.alt => self.toggle_sidebar(tx),
            Key::Command('j') => self.toggle_panel(),
            Key::Command('w') if self.current_id().is_some() => {
                if let Some(id) = self.current_id().map(str::to_owned) {
                    self.close_tab(&id, tx);
                }
            }
            Key::Command('.') if self.overlay.is_none() => self.stop(),
            Key::Command('/') if self.overlay.is_none() => {
                let at = if self.current_id().is_some() { PickerAt::Thread } else { PickerAt::Start };
                self.show_models(at);
            }
            Key::Command(digit @ '1'..='9') => {
                let order = self.visible_order();
                let Some(id) = order.get(*digit as usize - '1' as usize) else { return false };
                self.open_thread(id, tx);
            }
            Key::Up if mods.cmd && mods.alt => self.step_thread(-1, tx),
            Key::Down if mods.cmd && mods.alt => self.step_thread(1, tx),
            Key::Escape if self.overlay.is_some() => {
                self.close_overlay();
                if !matches!(self.route, Route::Settings(_)) {
                    tx.focus_when_shown(COMPOSER, false);
                }
            }
            Key::Escape if matches!(self.route, Route::Settings(_)) => self.close_settings(tx),
            _ => return false,
        }
        true
    }

    pub fn toggle_palette(&mut self, tx: &mut Tx) {
        if matches!(self.overlay, Some(Overlay::Palette)) {
            self.close_overlay();
        } else {
            self.show(Overlay::Palette);
            tx.focus_when_shown(palette::SEARCH, false);
        }
    }

    pub fn toggle_sidebar(&mut self, tx: &mut Tx) {
        self.change_look(|look| look.sidebar = !look.sidebar, tx);
    }
}
