use std::path::PathBuf;

use bytes::Bytes;
use reqwest::Client;
use serde_json::{Value, json};

use super::convex::Sync;
use crate::app::files::{file_part, too_large};

pub enum Source {
    Path(PathBuf),
    Bytes(Vec<u8>),
}

impl Source {
    pub async fn read(self) -> Result<Bytes, String> {
        match self {
            Source::Bytes(bytes) => Ok(bytes.into()),
            Source::Path(path) => tokio::task::spawn_blocking(move || std::fs::read(path))
                .await
                .ok()
                .and_then(Result::ok)
                .map(Bytes::from)
                .ok_or_else(|| "Could not read that file.".to_owned()),
        }
    }
}

const FAILED: &str = "Could not upload that file.";

pub async fn upload(client: &Client, mut sync: Sync, name: &str, media_type: &str, bytes: Bytes) -> Result<Value, String> {
    if let Some(problem) = too_large(media_type, bytes.len()) {
        return Err(problem.into());
    }
    let size = bytes.len();
    let target = sync.mutation("imageUploads:generateUploadUrl", json!({})).await?;
    let (Some(url), Some(key)) = (target["url"].as_str(), target["key"].as_str()) else { return Err(FAILED.into()) };
    let sent = client.put(url).header("content-type", media_type).body(bytes).send().await.map_err(|_| FAILED.to_owned())?;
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
    let response = client.get(url).send().await.ok()?.error_for_status().ok()?;
    response.bytes().await.ok()
}
