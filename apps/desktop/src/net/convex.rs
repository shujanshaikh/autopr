use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use convex::{AuthTokenFetcher, AuthenticationToken, ConvexClient, FunctionResult, Value as ConvexValue};
use futures_util::StreamExt;
use serde_json::Value;

use super::session::{SessionStore, TokenNeed};

const RECENT_TOKEN: Duration = Duration::from_secs(45);

pub type Outcome = Result<Value, String>;

#[derive(Clone)]
pub struct Sync {
    client: ConvexClient,
    session: Arc<SessionStore>,
}

pub fn arguments(args: Value) -> BTreeMap<String, ConvexValue> {
    match ConvexValue::try_from(args) {
        Ok(ConvexValue::Object(fields)) => fields.into_iter().collect(),
        _ => BTreeMap::new(),
    }
}

fn readable(message: &str) -> String {
    let line = message.lines().find(|line| line.contains("Uncaught ")).or_else(|| message.lines().next()).unwrap_or("");
    let text = line.split_once("Uncaught ").map_or(line, |(_, rest)| rest);
    let text = text.strip_prefix("Error: ").or_else(|| text.strip_prefix("ConvexError: ")).unwrap_or(text).trim();
    if text.is_empty() || text.starts_with('[') { "Something went wrong. Try again.".into() } else { text.to_owned() }
}

fn outcome(result: FunctionResult) -> Outcome {
    match result {
        FunctionResult::Value(value) => Ok(value.into()),
        FunctionResult::ErrorMessage(message) => Err(readable(&message)),
        FunctionResult::ConvexError(error) => {
            let data = Value::from(error.data);
            let message = data.as_str().or_else(|| data["message"].as_str()).map(str::to_owned);
            Err(message.unwrap_or_else(|| readable(&error.message)))
        }
    }
}

fn token_fetcher(session: Arc<SessionStore>) -> AuthTokenFetcher {
    let last = Arc::new(tokio::sync::Mutex::new(None::<(String, Instant)>));
    let started = Arc::new(AtomicBool::new(false));
    Box::new(move |force| {
        let (session, last, started) = (session.clone(), last.clone(), started.clone());
        Box::pin(async move {
            let mut last = last.lock().await;
            let first = !started.swap(true, Ordering::AcqRel);
            let rejected = match last.as_ref() {
                Some((token, at)) if force && !first && at.elapsed() > RECENT_TOKEN => Some(token.clone()),
                _ => None,
            };
            let need = rejected.as_deref().map_or(TokenNeed::Fresh, TokenNeed::Replacing);
            match session.access_token(need).await {
                Ok(Some(token)) => {
                    *last = Some((token.clone(), Instant::now()));
                    Ok(AuthenticationToken::User(token))
                }
                Ok(None) => Ok(AuthenticationToken::None),
                Err(error) => match last.as_ref() {
                    Some((token, _)) => Ok(AuthenticationToken::User(token.clone())),
                    None => Err(std::io::Error::other(error.message).into()),
                },
            }
        })
    })
}

impl Sync {
    pub async fn connect(url: &str, session: Arc<SessionStore>) -> Sync {
        let mut wait = Duration::from_millis(250);
        loop {
            match ConvexClient::new(url).await {
                Ok(client) => {
                    let mut sync = Sync { client, session };
                    sync.authenticate().await;
                    return sync;
                }
                Err(_) => {
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(10));
                }
            }
        }
    }

    pub async fn authenticate(&mut self) {
        self.client.set_auth_callback(Some(token_fetcher(self.session.clone()))).await;
    }

    pub async fn follow(&mut self, function: &str, args: Value, mut each: impl FnMut(Outcome)) {
        let Ok(mut updates) = self.client.subscribe(function, arguments(args)).await else {
            each(Err("Could not follow live updates.".into()));
            return;
        };
        while let Some(result) = updates.next().await {
            each(outcome(result));
        }
    }

    pub async fn mutation(&mut self, function: &str, args: Value) -> Outcome {
        self.client.mutation(function, arguments(args)).await.map_or_else(|_| Err("Could not save that change.".into()), outcome)
    }

    pub async fn query(&mut self, function: &str, args: Value) -> Outcome {
        self.client.query(function, arguments(args)).await.map_or_else(|_| Err("Could not read that.".into()), outcome)
    }

    pub async fn action(&mut self, function: &str, args: Value) -> Outcome {
        self.client.action(function, arguments(args)).await.map_or_else(|_| Err("Could not finish that action.".into()), outcome)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn sends_numbers_as_convex_floats() {
        let args = arguments(json!({ "settledBefore": 3_600_000, "pinned": true }));
        assert_eq!(args["settledBefore"], ConvexValue::Float64(3_600_000.0));
        assert_eq!(args["pinned"], ConvexValue::Boolean(true));
    }

    #[test]
    fn shows_the_reason_without_the_server_trace() {
        assert_eq!(readable("[Request ID: 1] Server Error\nUncaught Error: This thread is busy.\n    at handler"), "This thread is busy.");
        assert_eq!(readable("[Request ID: 1] Server Error"), "Something went wrong. Try again.");
    }
}
