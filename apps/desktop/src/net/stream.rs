use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Method;
use serde_json::Value;

use super::http::{Api, ApiError, read_error, segment, thread_path};

#[derive(Default)]
pub struct EventReader {
    buffer: Vec<u8>,
    data: String,
}

impl EventReader {
    pub fn push(&mut self, bytes: &[u8], mut each: impl FnMut(Value)) {
        self.buffer.extend_from_slice(bytes);
        let mut start = 0;
        while let Some(end) = self.buffer[start..].iter().position(|byte| *byte == b'\n').map(|at| start + at) {
            let line = String::from_utf8_lossy(&self.buffer[start..end]);
            let line = line.strip_suffix('\r').unwrap_or(&line);
            if line.is_empty() {
                if !self.data.is_empty() {
                    if let Ok(value) = serde_json::from_str(&self.data) {
                        each(value);
                    }
                    self.data.clear();
                }
            } else if let Some(data) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(data.strip_prefix(' ').unwrap_or(data));
            }
            start = end + 1;
        }
        self.buffer.drain(..start);
    }
}

pub struct RunStream<'a> {
    pub api: &'a Api,
    pub project_id: &'a str,
    pub thread_id: &'a str,
    pub run_id: &'a str,
}

impl RunStream<'_> {
    pub async fn read(&self, mut each: impl FnMut(Vec<Value>)) -> Result<(), ApiError> {
        let mut received = 0usize;
        let mut wait = Duration::from_millis(250);
        loop {
            match self.read_from(received, &mut each).await {
                Ok(read) if read.finished => return Ok(()),
                Ok(read) => {
                    if read.chunks > 0 {
                        wait = Duration::from_millis(250);
                    }
                    received += read.chunks;
                }
                Err((chunks, error)) => {
                    received += chunks;
                    if !error.is_retryable() {
                        return Err(error);
                    }
                }
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(2));
        }
    }

    async fn read_from(&self, start: usize, each: &mut impl FnMut(Vec<Value>)) -> Result<Read, (usize, ApiError)> {
        let path = thread_path(self.project_id, self.thread_id, &format!("/agent/{}/stream?startIndex={start}", segment(self.run_id)));
        let response = self.api.execute(Method::GET, &path, None, None).await.map_err(|error| (0, error))?;
        if !response.status().is_success() {
            return Err((0, read_error(response).await));
        }
        let mut body = response.bytes_stream();
        let mut events = EventReader::default();
        let mut read = Read::default();
        while let Some(bytes) = body.next().await {
            let bytes = bytes.map_err(|error| (read.chunks, ApiError::offline(error)))?;
            let mut batch = Vec::new();
            events.push(&bytes, |chunk| batch.push(chunk));
            read.chunks += batch.len();
            read.finished |= batch.iter().any(|chunk| chunk["type"] == "finish");
            if !batch.is_empty() {
                each(batch);
            }
            if read.finished {
                break;
            }
        }
        Ok(read)
    }
}

#[derive(Default)]
struct Read {
    chunks: usize,
    finished: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(pieces: &[&[u8]]) -> Vec<Value> {
        let mut reader = EventReader::default();
        let mut out = Vec::new();
        for piece in pieces {
            reader.push(piece, |value| out.push(value));
        }
        out
    }

    #[test]
    fn joins_events_split_across_reads() {
        let whole = "data: {\"type\":\"text-delta\",\"delta\":\"héllo\"}\n\ndata: [DONE]\n\n".as_bytes();
        for cut in 0..whole.len() {
            let events = read(&[&whole[..cut], &whole[cut..]]);
            assert_eq!(events.len(), 1, "split at {cut}");
            assert_eq!(events[0]["delta"], "héllo");
        }
    }

    #[test]
    fn accepts_windows_line_endings_and_comments() {
        assert_eq!(read(&[b": ping\r\n\r\ndata: {\"type\":\"finish\"}\r\n\r\n"]).len(), 1);
    }
}
