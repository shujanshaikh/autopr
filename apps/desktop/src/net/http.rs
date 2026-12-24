use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use reqwest::{Method, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::config::Config;
use super::session::{SessionStore, TokenNeed};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiError {
    pub status: Option<StatusCode>,
    pub message: String,
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl ApiError {
    pub fn offline(_: reqwest::Error) -> ApiError {
        ApiError { status: None, message: "Could not reach Autopr. Check your connection.".into() }
    }

    pub fn unreadable(_: serde_json::Error) -> ApiError {
        ApiError { status: None, message: "Autopr sent a response this version cannot read.".into() }
    }

    pub fn signed_out() -> ApiError {
        ApiError { status: Some(StatusCode::UNAUTHORIZED), message: "Sign in again to continue.".into() }
    }

    pub fn is_retryable(&self) -> bool {
        self.status.is_none_or(|status| {
            status == StatusCode::REQUEST_TIMEOUT
                || status == StatusCode::TOO_EARLY
                || status == StatusCode::TOO_MANY_REQUESTS
                || status.is_server_error()
        })
    }
}

pub fn error_message(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let error = &value["error"];
    [error, &error["message"], &value["message"]].into_iter().find_map(Value::as_str).map(str::to_owned)
}

pub async fn read_error(response: Response) -> ApiError {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let message = error_message(&body).unwrap_or_else(|| format!("Autopr answered with an error ({}).", status.as_u16()));
    ApiError { status: Some(status), message }
}

fn read_json<T: DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    serde_json::from_slice(if body.is_empty() { b"null" } else { body }).map_err(ApiError::unreadable)
}

#[derive(Clone)]
pub struct Api {
    pub config: Config,
    pub client: reqwest::Client,
    session: Arc<SessionStore>,
}

pub fn http_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("autopr-desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

impl Api {
    pub fn new(config: Config, client: reqwest::Client, session: Arc<SessionStore>) -> Api {
        Api { config, client, session }
    }

    async fn attempt(&self, method: Method, path: &str, body: Option<&Value>, token: &str, timeout: Option<Duration>) -> Result<Response, ApiError> {
        let mut request = self.client.request(method, self.config.web(path)).bearer_auth(token).header("accept", "application/json");
        if let Some(body) = body {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        request.send().await.map_err(ApiError::offline)
    }

    pub async fn execute(&self, method: Method, path: &str, body: Option<Value>, timeout: Option<Duration>) -> Result<Response, ApiError> {
        let token = self.session.access_token(TokenNeed::Fresh).await?.ok_or_else(ApiError::signed_out)?;
        let response = self.attempt(method.clone(), path, body.as_ref(), &token, timeout).await?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        match self.session.access_token(TokenNeed::Replacing(&token)).await? {
            Some(renewed) => self.attempt(method, path, body.as_ref(), &renewed, timeout).await,
            None => Err(ApiError::signed_out()),
        }
    }

    pub async fn send(&self, method: Method, path: &str, body: Option<Value>) -> Result<Response, ApiError> {
        let response = self.execute(method, path, body, Some(REQUEST_TIMEOUT)).await?;
        if response.status().is_success() { Ok(response) } else { Err(read_error(response).await) }
    }

    pub async fn json<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<Value>) -> Result<T, ApiError> {
        read_json(&self.send(method, path, body).await?.bytes().await.map_err(ApiError::offline)?)
    }

    pub async fn slow_json<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<Value>) -> Result<T, ApiError> {
        let response = self.execute(method, path, body, Some(Duration::from_secs(300))).await?;
        if !response.status().is_success() {
            return Err(read_error(response).await);
        }
        read_json(&response.bytes().await.map_err(ApiError::offline)?)
    }
}

pub fn segment(value: &str) -> String {
    value.bytes().fold(String::with_capacity(value.len()), |mut out, byte| {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
        out
    })
}

pub fn thread_path(project_id: &str, thread_id: &str, rest: &str) -> String {
    format!("/api/project/{}/thread/{}{rest}", segment(project_id), segment(thread_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_message_in_each_error_shape() {
        assert_eq!(error_message(r#"{"error":"Nope"}"#).as_deref(), Some("Nope"));
        assert_eq!(error_message(r#"{"error":{"code":"X","message":"Busy"}}"#).as_deref(), Some("Busy"));
        assert_eq!(error_message(r#"{"message":"Late"}"#).as_deref(), Some("Late"));
        assert_eq!(error_message("<html>"), None);
    }

    #[test]
    fn an_empty_success_is_not_a_failure() {
        assert_eq!(read_json::<Value>(b""), Ok(Value::Null));
        assert_eq!(read_json::<Value>(b"[1]"), Ok(serde_json::json!([1])));
        assert!(read_json::<Value>(b"<html>").is_err());
    }

    #[test]
    fn escapes_path_segments() {
        assert_eq!(thread_path("a/b", "t 1", "/agent"), "/api/project/a%2Fb/thread/t%201/agent");
    }

    #[test]
    fn retries_only_what_can_recover() {
        let error = |status| ApiError { status, message: String::new() };
        assert!(error(None).is_retryable());
        assert!(error(Some(StatusCode::BAD_GATEWAY)).is_retryable());
        assert!(!error(Some(StatusCode::NOT_FOUND)).is_retryable());
    }
}
