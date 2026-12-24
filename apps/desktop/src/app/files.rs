use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::{ClipboardContent, FileDialogOptions, Image, ImageCache, Pixels, Tx};
use serde_json::{Value, json};

use super::{Desk, Overlay, Route};
use crate::model::message::Part;
use crate::model::place::Place;
use crate::net::upload::Source;

const PICTURES: [(&str, &str); 9] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("heic", "image/heic"),
    ("bmp", "image/bmp"),
    ("svg", "image/svg+xml"),
];
const VIDEOS: [(&str, &str); 4] = [("mp4", "video/mp4"), ("mov", "video/quicktime"), ("webm", "video/webm"), ("m4v", "video/x-m4v")];
const FACES: [(&str, &[u8]); 8] = [
    ("aviator", include_bytes!("../../assets/faces/aviator.png")),
    ("builder", include_bytes!("../../assets/faces/builder.png")),
    ("cool", include_bytes!("../../assets/faces/cool.png")),
    ("scholar", include_bytes!("../../assets/faces/scholar.png")),
    ("on-call", include_bytes!("../../assets/faces/on-call.png")),
    ("cozy", include_bytes!("../../assets/faces/cozy.png")),
    ("royal", include_bytes!("../../assets/faces/royal.png")),
    ("explorer", include_bytes!("../../assets/faces/explorer.png")),
];
const MAX_VIDEO_BYTES: usize = 50 * 1024 * 1024;
const THUMBNAIL: f32 = 160.0;

#[derive(Clone, Debug, PartialEq)]
pub enum Upload {
    Sending,
    Ready(Value),
    Failed(String),
}

#[derive(Clone)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub media_type: &'static str,
    pub upload: Upload,
    pub picture: Option<Image>,
    pub source: Source,
    pub place: Place,
}

pub enum Picture {
    Loading,
    Ready(Image),
    Failed,
}

pub fn media_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    PICTURES.iter().chain(&VIDEOS).find(|(known, _)| *known == extension).map(|(_, kind)| *kind)
}

pub fn size_limit(media_type: &str) -> Option<usize> {
    media_type.starts_with("video/").then_some(MAX_VIDEO_BYTES)
}

pub fn too_large(media_type: &str, size: usize) -> Option<&'static str> {
    size_limit(media_type).is_some_and(|limit| size > limit).then_some("Videos can be at most 50 MB.")
}

pub fn file_part(name: &str, media_type: &str, key: &str, url: &str, size: usize) -> Value {
    json!({
        "type": "file",
        "filename": name,
        "mediaType": media_type,
        "url": url,
        "providerMetadata": { "autopr": { "r2Key": key, "size": size } },
    })
}

impl Desk {
    pub(super) fn cache(&self) -> &ImageCache {
        let handle = self.handle.clone();
        self.pictures.get_or_init(|| {
            ImageCache::new(Arc::new(move || {
                if let Some(handle) = &handle {
                    handle.update(|_, _| {});
                }
            }))
        })
    }

    pub fn face(&self, name: &str) -> &Pixels {
        let faces = self.faces.get_or_init(|| FACES.iter().map(|(name, bytes)| (*name, self.cache().load(*bytes))).collect());
        let known = faces.iter().find(|(known, _)| *known == name).or(faces.first());
        known.map(|(_, image)| image.pixels()).expect("the bundled faces are never empty")
    }

    fn files_mut(&mut self) -> Option<&mut Vec<Attachment>> {
        match self.route {
            Route::Thread(_) => self.current_mut().map(|open| &mut open.files),
            Route::New => Some(&mut self.start.files),
            Route::Settings(_) => None,
        }
    }

    fn attachment(&mut self, id: &str) -> Option<&mut Attachment> {
        let threads = self.open.values_mut().flat_map(|open| open.files.iter_mut());
        threads.chain(&mut self.start.files).find(|file| file.id == id)
    }

    pub fn choose_files(&mut self, tx: &mut Tx) {
        let extensions: Vec<&str> = PICTURES.iter().chain(&VIDEOS).map(|(extension, _)| *extension).collect();
        let options = FileDialogOptions::new().filter("Photos and videos", &extensions).confirm_label("Attach");
        tx.open_files(options, |desk: &mut Desk, picked, _| match picked {
            Ok(Some(paths)) => desk.attach_paths(&paths),
            Ok(None) => {}
            Err(_) => desk.say("Could not open the file picker.", true),
        });
    }

    pub fn drop_paths(&mut self, paths: &[PathBuf], tx: &mut Tx) {
        self.dropping = false;
        match paths {
            [folder] if self.route == Route::New && folder.is_dir() => self.add_folder(folder, tx),
            paths => self.attach_paths(paths),
        }
    }

    pub fn attach_paths(&mut self, paths: &[PathBuf]) {
        let mut skipped = 0;
        for path in paths {
            match media_type(path) {
                Some(kind) => {
                    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
                    self.attach(name, kind, Source::Path(path.clone()));
                }
                None => skipped += 1,
            }
        }
        if skipped > 0 {
            self.say("Only photos and videos can be attached.", true);
        }
    }

    pub fn paste(&mut self, content: &ClipboardContent) -> bool {
        let paths: Vec<PathBuf> = content.files().iter().filter(|path| media_type(path).is_some()).cloned().collect();
        if !paths.is_empty() {
            self.attach_paths(&paths);
            return true;
        }
        let Some(image) = content.image().filter(|_| content.text().trim().is_empty()) else { return false };
        self.attach("Pasted image.png".into(), "image/png", Source::Bytes(image.png().to_vec().into()));
        true
    }

    fn attach(&mut self, name: String, media_type: &'static str, source: Source) {
        let id = uuid::Uuid::new_v4().to_string();
        let place = self.current_id().map_or_else(|| self.start_place(), Place::of);
        let file = Attachment { id, name, media_type, upload: Upload::Sending, picture: None, source, place };
        let Some(files) = self.files_mut() else { return };
        files.push(file.clone());
        self.send_file(file);
    }

    pub fn place_files(&mut self) {
        let place = self.start_place();
        let moved: Vec<Attachment> = self
            .start
            .files
            .iter_mut()
            .filter(|file| file.place != place)
            .map(|file| {
                file.place = place;
                file.upload = Upload::Sending;
                file.clone()
            })
            .collect();
        for file in moved {
            self.send_file(file);
        }
    }

    fn send_file(&mut self, file: Attachment) {
        let Attachment { id, name, media_type, source, place, .. } = file;
        let Some(service) = &self.service else { return };
        let read = id.clone();
        service.upload(
            place,
            name,
            media_type,
            source,
            move |desk, bytes, _| {
                let picture = desk.cache().load_scaled(bytes, THUMBNAIL, 2.0);
                if let Some(file) = desk.attachment(&read) {
                    file.picture = Some(picture);
                }
            },
            move |desk, sent, _| {
                let Some(file) = desk.attachment(&id).filter(|file| file.place == place) else { return };
                file.upload = sent.map_or_else(Upload::Failed, Upload::Ready);
            },
        );
    }

    pub fn detach(&mut self, id: &str) {
        if let Some(files) = self.files_mut() {
            files.retain(|file| file.id != id);
        }
    }

    pub fn load_pictures(&mut self, id: &str) {
        let Some(open) = self.open.get(id) else { return };
        let wanted: Vec<(String, String, bool)> = open
            .messages
            .iter()
            .flat_map(|message| message.parts.iter())
            .filter_map(|part| match part {
                Part::File { url, media_type, key, .. } if media_type.starts_with("image/") => {
                    let name = key.clone().unwrap_or_else(|| url.clone());
                    (!self.shown.contains_key(&name)).then(|| (name, url.clone(), key.is_some()))
                }
                _ => None,
            })
            .collect();
        for (name, url, stored) in wanted {
            let Some(service) = &self.service else { return };
            let key = stored.then(|| name.clone());
            self.shown.insert(name.clone(), Picture::Loading);
            service.picture(key, url, move |desk, bytes, _| {
                let picture = match bytes {
                    Some(bytes) => Picture::Ready(desk.cache().load(bytes.as_ref())),
                    None => Picture::Failed,
                };
                desk.shown.insert(name, picture);
                desk.shown_rev += 1;
            });
        }
    }

    pub fn show_picture(&mut self, name: &str) {
        self.show(Overlay::Picture(name.to_owned()));
    }
}

pub fn ready_parts(files: &[Attachment]) -> Vec<Value> {
    files
        .iter()
        .filter_map(|file| match &file.upload {
            Upload::Ready(part) => Some(part.clone()),
            _ => None,
        })
        .collect()
}

pub fn blocked(files: &[Attachment]) -> Option<&'static str> {
    if files.iter().any(|file| file.upload == Upload::Sending) {
        return Some("Your attachment is still uploading.");
    }
    files.iter().any(|file| matches!(file.upload, Upload::Failed(_))).then_some("Remove the attachment that did not upload, then send again.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(upload: Upload) -> Attachment {
        let source = Source::Bytes(bytes::Bytes::new());
        Attachment { id: "f".into(), name: "a.png".into(), media_type: "image/png", upload, picture: None, source, place: Place::Boat }
    }

    #[test]
    fn reads_the_kind_from_the_extension() {
        assert_eq!(media_type(Path::new("/x/Screen Shot.PNG")), Some("image/png"));
        assert_eq!(media_type(Path::new("clip.mov")), Some("video/quicktime"));
        assert_eq!(media_type(Path::new("notes.txt")), None);
        assert_eq!(media_type(Path::new("Makefile")), None);
    }

    #[test]
    fn limits_only_videos() {
        assert!(too_large("video/mp4", MAX_VIDEO_BYTES + 1).is_some());
        assert!(too_large("video/mp4", MAX_VIDEO_BYTES).is_none());
        assert!(too_large("image/png", MAX_VIDEO_BYTES + 1).is_none());
    }

    #[test]
    fn holds_a_message_until_every_file_is_sent() {
        let ready = file(Upload::Ready(file_part("a.png", "image/png", "k", "https://files.test/k", 3)));
        assert!(blocked(&[ready.clone(), file(Upload::Sending)]).is_some());
        assert!(blocked(&[ready.clone(), file(Upload::Failed("no".into()))]).is_some());
        assert!(blocked(std::slice::from_ref(&ready)).is_none());
        assert_eq!(ready_parts(&[ready])[0]["providerMetadata"]["autopr"], json!({ "r2Key": "k", "size": 3 }));
    }
}
