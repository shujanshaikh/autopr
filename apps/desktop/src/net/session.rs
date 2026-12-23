use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use rune::credentials::Credentials;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::config::{Config, REDIRECT_URI};
use super::http::{ApiError, read_error};

pub const SERVICE: &str = "dev.autopr.desktop";
const ACCOUNT: &str = "session";
const REFRESH_AHEAD: u64 = 90;
const USUAL_LIFETIME: u64 = 300;
const SHORTEST_USE: u64 = 5;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub email: String,
    #[serde(default)]
    pub first_name: Option<String>,
    #[serde(default)]
    pub last_name: Option<String>,
    #[serde(default)]
    pub profile_picture_url: Option<String>,
}

impl User {
    pub fn name(&self) -> String {
        let name = [self.first_name.as_deref(), self.last_name.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(" ");
        if name.trim().is_empty() { self.email.clone() } else { name }
    }

    pub fn initial(&self) -> String {
        self.name().chars().next().map(|c| c.to_uppercase().collect()).unwrap_or_default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    access_token: String,
    refresh_token: String,
    user: User,
}

#[derive(Deserialize, Serialize)]
struct StoredSession {
    refresh_token: String,
    user: User,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInStart {
    pub url: String,
    pub state: String,
    pub code_verifier: String,
}

struct Live {
    access_token: String,
    refresh_token: String,
    refresh_at: u64,
    user: User,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenNeed<'a> {
    Fresh,
    Replacing(&'a str),
}

pub struct SessionStore {
    config: Config,
    client: reqwest::Client,
    vault: Credentials,
    live: Mutex<Option<Live>>,
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::with_capacity(input.len() * 3 / 4);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in input.trim_end_matches('=').bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(bytes)
}

fn token_lifetime(token: &str) -> Option<u64> {
    let payload = serde_json::from_slice::<Value>(&decode_base64url(token.split('.').nth(1)?)?).ok()?;
    let seconds = |name: &str| payload.get(name)?.as_f64();
    Some((seconds("exp")? - seconds("iat")?).max(0.0) as u64)
}

fn usable_for(lifetime: u64) -> u64 {
    (lifetime - REFRESH_AHEAD.min(lifetime / 2)).max(SHORTEST_USE)
}

pub fn is_for_attempt(url: &str, state: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(url) else { return false };
    url.query_pairs().find(|(name, _)| name == "state").is_none_or(|(_, found)| found == state)
}

pub fn callback_code(url: &str, expected_state: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "The sign-in link was not valid.".to_owned())?;
    let redirect = reqwest::Url::parse(REDIRECT_URI).expect("the redirect address is a constant");
    if (parsed.scheme(), parsed.host_str(), parsed.path()) != (redirect.scheme(), redirect.host_str(), redirect.path()) {
        return Err("The sign-in link was not valid.".into());
    }
    let value = |name: &str| parsed.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    if value("state").as_deref() != Some(expected_state) {
        return Err("The sign-in link does not match this request. Try again.".into());
    }
    if let Some(error) = value("error") {
        return Err(value("error_description").unwrap_or(error));
    }
    value("code").filter(|code| !code.is_empty()).ok_or_else(|| "Sign-in did not finish. Try again.".into())
}

impl SessionStore {
    pub fn new(config: Config, client: reqwest::Client, vault: Credentials) -> SessionStore {
        SessionStore { config, client, vault, live: Mutex::new(None) }
    }

    async fn call(&self, body: Value) -> Result<reqwest::Response, ApiError> {
        let response = self
            .client
            .post(self.config.web("/api/mobile/auth"))
            .timeout(Duration::from_secs(20))
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(ApiError::offline)?;
        if response.status().is_success() { Ok(response) } else { Err(read_error(response).await) }
    }

    async fn session_from(&self, body: Value) -> Result<Live, ApiError> {
        let bytes = self.call(body).await?.bytes().await.map_err(ApiError::offline)?;
        let session: SessionResponse = serde_json::from_slice(&bytes).map_err(ApiError::unreadable)?;
        Ok(Live {
            refresh_at: unix_now() + usable_for(token_lifetime(&session.access_token).unwrap_or(USUAL_LIFETIME)),
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            user: session.user,
        })
    }

    fn remember(&self, live: &Live) {
        let stored = StoredSession { refresh_token: live.refresh_token.clone(), user: live.user.clone() };
        if let Ok(secret) = serde_json::to_vec(&stored)
            && let Err(error) = self.vault.write_account(SERVICE, ACCOUNT, &secret)
        {
            eprintln!("autopr: this session will not outlive the app: {error}");
        }
    }

    fn forget(&self) {
        let _ = self.vault.delete_account(SERVICE, ACCOUNT);
    }

    pub async fn restore(&self) -> Result<Option<User>, String> {
        let secret = self.vault.read_account(SERVICE, ACCOUNT);
        let secret =
            secret.map_err(|error| format!("Your system's keychain did not answer. Unlock it and start Autopr again, or sign in. {error}"))?;
        let Some(stored) = secret.and_then(|secret| serde_json::from_slice::<StoredSession>(secret.secret()).ok()) else { return Ok(None) };
        let user = stored.user.clone();
        *self.live.lock().await = Some(Live { access_token: String::new(), refresh_token: stored.refresh_token, refresh_at: 0, user: stored.user });
        Ok(Some(user))
    }

    pub async fn start_sign_in(&self) -> Result<SignInStart, ApiError> {
        let body = json!({ "action": "start", "redirectUri": REDIRECT_URI, "screenHint": "sign-in", "provider": "authkit" });
        let bytes = self.call(body).await?.bytes().await.map_err(ApiError::offline)?;
        serde_json::from_slice(&bytes).map_err(ApiError::unreadable)
    }

    pub async fn finish_sign_in(&self, code: &str, code_verifier: &str) -> Result<User, ApiError> {
        let live = self.session_from(json!({ "action": "exchange", "code": code, "codeVerifier": code_verifier })).await?;
        self.remember(&live);
        let user = live.user.clone();
        *self.live.lock().await = Some(live);
        Ok(user)
    }

    pub async fn access_token(&self, need: TokenNeed<'_>) -> Result<Option<String>, ApiError> {
        let mut slot = self.live.lock().await;
        let Some(live) = slot.as_ref() else { return Ok(None) };
        let replace = match need {
            TokenNeed::Fresh => false,
            TokenNeed::Replacing(rejected) => live.access_token == rejected,
        };
        if !replace && unix_now() < live.refresh_at {
            return Ok(Some(live.access_token.clone()));
        }
        let request = json!({ "action": "refresh", "refreshToken": live.refresh_token });
        match self.session_from(request).await {
            Ok(renewed) => {
                self.remember(&renewed);
                let token = renewed.access_token.clone();
                *slot = Some(renewed);
                Ok(Some(token))
            }
            Err(error) if matches!(error.status, Some(StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)) => {
                *slot = None;
                self.forget();
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub async fn refresh_in(&self) -> Option<Duration> {
        let slot = self.live.lock().await;
        let live = slot.as_ref()?;
        Some(Duration::from_secs(live.refresh_at.saturating_sub(unix_now())))
    }

    pub async fn sign_out(&self) {
        let ended = self.live.lock().await.take();
        self.forget();
        if let Some(live) = ended.filter(|live| !live.access_token.is_empty()) {
            let _ = self
                .client
                .post(self.config.web("/api/mobile/auth"))
                .timeout(Duration::from_secs(5))
                .header("content-type", "application/json")
                .bearer_auth(live.access_token)
                .body(json!({ "action": "logout" }).to_string())
                .send()
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_how_long_a_token_lasts() {
        assert_eq!(token_lifetime("e30.eyJpYXQiOjE3MDAwMDAwMDAsImV4cCI6MTcwMDAwMDMwMH0.sig"), Some(300));
        assert_eq!(token_lifetime("e30.eyJleHAiOjE3MDAwMDAzMDB9.sig"), None);
        assert_eq!(token_lifetime("not-a-token"), None);
    }

    #[test]
    fn refreshes_ahead_of_the_expiry_without_doing_so_all_the_time() {
        assert_eq!(usable_for(300), 210);
        assert_eq!(usable_for(40), 20);
        assert_eq!(usable_for(0), 5);
    }

    #[test]
    fn tells_an_older_attempt_from_this_one() {
        assert!(is_for_attempt("autopr://auth/callback?code=abc&state=s1", "s1"));
        assert!(is_for_attempt("autopr://auth/callback?error=denied", "s1"));
        assert!(!is_for_attempt("autopr://auth/callback?code=abc&state=older", "s1"));
    }

    #[test]
    fn accepts_only_the_callback_it_asked_for() {
        assert_eq!(callback_code("autopr://auth/callback?code=abc&state=s1", "s1"), Ok("abc".into()));
        assert!(callback_code("autopr://auth/callback?code=abc&state=other", "s1").is_err());
        assert!(callback_code("autopr://thread/callback?code=abc&state=s1", "s1").is_err());
        assert!(callback_code("autopr://auth/callback?state=s1", "s1").is_err());
        assert_eq!(callback_code("autopr://auth/callback?error=denied&error_description=No+thanks&state=s1", "s1"), Err("No thanks".into()));
    }
}
