use super::file_icons::{BY_EXTENSION, BY_NAME, FileKind};
use super::theme::Theme;
use crate::model::tools::file_name;
use rune::{El, icon};

fn find(table: &[(&str, FileKind)], key: &str) -> Option<FileKind> {
    table.binary_search_by(|(known, _)| (*known).cmp(key)).ok().map(|index| table[index].1)
}

pub fn file_kind(path: &str) -> FileKind {
    let name = file_name(path).to_lowercase();
    if let Some(kind) = find(BY_NAME, &name) {
        return kind;
    }
    name.match_indices('.').find_map(|(at, _)| find(BY_EXTENSION, &name[at + 1..])).unwrap_or(FileKind::File)
}

pub fn file_icon(t: &Theme, path: &str, size: f32) -> El {
    let kind = file_kind(path);
    icon(kind.icon(), size).color(t.file_tint(kind.tint()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_longest_known_ending() {
        assert_eq!(file_kind("apps/api/upload.ts"), FileKind::Typescript);
        assert_eq!(file_kind("apps/api/upload.test.ts"), FileKind::Test);
        assert_eq!(file_kind("README"), file_kind("readme"));
        assert_eq!(file_kind("a.unknown"), FileKind::File);
    }

    #[test]
    fn keeps_its_tables_sorted() {
        assert!(BY_NAME.is_sorted_by_key(|(name, _)| *name));
        assert!(BY_EXTENSION.is_sorted_by_key(|(name, _)| *name));
    }
}
