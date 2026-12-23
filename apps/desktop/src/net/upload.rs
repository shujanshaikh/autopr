use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use bytes::Bytes;
use reqwest::{Client, Url};
use serde_json::{Value, json};

use super::convex::Sync;
use crate::app::files::{file_part, too_large};

#[derive(Clone)]
pub enum Source {
    Path(PathBuf),
    Bytes(Bytes),
}

impl Source {
    pub async fn read(self, limit: Option<usize>) -> Result<Bytes, String> {
        match self {
            Source::Bytes(bytes) => Ok(bytes),
            Source::Path(path) => tokio::task::spawn_blocking(move || read_up_to(&path, limit))
                .await
                .ok()
                .and_then(Result::ok)
                .map(Bytes::from)
                .ok_or_else(|| "Could not read that file.".to_owned()),
        }
    }
}

fn read_up_to(path: &Path, limit: Option<usize>) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?.take(limit.map_or(u64::MAX, |limit| limit as u64 + 1)).read_to_end(&mut bytes)?;
    Ok(bytes)
}

const UPLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(2 * 60);
const FAILED: &str = "Could not upload that file.";

pub async fn upload(client: &Client, mut sync: Sync, name: &str, media_type: &str, bytes: Bytes) -> Result<Value, String> {
    if let Some(problem) = too_large(media_type, bytes.len()) {
        return Err(problem.into());
    }
    let size = bytes.len();
    let target = sync.mutation("imageUploads:generateUploadUrl", json!({})).await?;
    let (Some(url), Some(key)) = (target["url"].as_str(), target["key"].as_str()) else { return Err(FAILED.into()) };
    let sent = client.put(url).timeout(UPLOAD_TIMEOUT).header("content-type", media_type).body(bytes).send().await.map_err(|_| FAILED.to_owned())?;
    if !sent.status().is_success() {
        return Err(FAILED.into());
    }
    sync.mutation("imageUploads:syncMetadata", json!({ "key": key })).await?;
    let url = sync.query("imageUploads:getUrl", json!({ "key": key })).await?;
    Ok(file_part(name, media_type, key, url.as_str().unwrap_or_default(), size))
}

pub async fn download(client: &Client, sync: Sync, key: Option<String>, url: String) -> Option<Bytes> {
    let url = match key {
        Some(key) => {
            let mut sync = sync;
            sync.query("imageUploads:getUrl", json!({ "key": key })).await.ok().and_then(|url| url.as_str().map(str::to_owned)).unwrap_or(url)
        }
        None => url,
    };
    let response = client.get(url).timeout(DOWNLOAD_TIMEOUT).send().await.ok()?.error_for_status().ok()?;
    response.bytes().await.ok()
}

pub async fn attach(source: &Source, name: &str, media_type: &str, bytes: &Bytes) -> Result<Value, String> {
    if let Some(problem) = too_large(media_type, bytes.len()) {
        return Err(problem.into());
    }
    let path = match source {
        Source::Path(path) => path.clone(),
        Source::Bytes(bytes) => {
            let path = std::env::temp_dir().join(format!("autopr-{}.png", uuid::Uuid::new_v4()));
            tokio::fs::write(&path, bytes).await.map_err(|_| "Could not keep that image.".to_owned())?;
            path
        }
    };
    let url = Url::from_file_path(&path).map_err(|()| "Could not read that file.".to_owned())?;
    Ok(json!({ "type": "file", "filename": name, "mediaType": media_type, "url": url.as_str() }))
}

pub async fn open_file(url: &str) -> Option<Bytes> {
    let path = Url::parse(url).ok()?.to_file_path().ok()?;
    tokio::fs::read(path).await.ok().map(Bytes::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_reading_just_past_the_limit() {
        let path = std::env::temp_dir().join(format!("autopr-{}.bin", uuid::Uuid::new_v4()));
        std::fs::write(&path, [7; 100]).unwrap();
        assert_eq!(read_up_to(&path, Some(10)).unwrap().len(), 11);
        assert_eq!(read_up_to(&path, None).unwrap().len(), 100);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn attaches_a_file_where_it_is_and_keeps_a_pasted_one() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let here = std::env::temp_dir().join("autopr a#1.png");
            let bytes = Bytes::from_static(b"png");
            let part = attach(&Source::Path(here), "a.png", "image/png", &bytes).await.unwrap();
            assert!(part["url"].as_str().unwrap().ends_with("autopr%20a%231.png"));
            let pasted = attach(&Source::Bytes(bytes.clone()), "Pasted image.png", "image/png", &bytes).await.unwrap();
            let url = pasted["url"].as_str().unwrap();
            assert_eq!(open_file(url).await, Some(bytes));
            std::fs::remove_file(Url::parse(url).unwrap().to_file_path().unwrap()).unwrap();
        });
    }
}
