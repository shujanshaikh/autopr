use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use reqwest::Method;
use rune::credentials::Credentials;
use rune::{AppHandle, Tx};
use serde_json::{Value, json};
use tokio::runtime::Runtime;
use tokio::sync::OnceCell;
use tokio::task::AbortHandle;

use super::config::Config;
use super::convex::{Outcome, Sync};
use super::http::{Api, ApiError, http_client};
use super::local::{Event, Local};
use super::session::{SERVICE, SessionStore, SignInStart, TokenNeed, User, callback_code};
use super::stream::RunStream;
use super::upload::{Source, attach, download, open_file, upload};
use crate::app::files::size_limit;
use crate::model::models::Provider;
use crate::model::place::Place;

pub struct Task(AbortHandle);

impl Task {
    pub fn detach(self) {
        std::mem::forget(self);
    }
}

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Link {
    api: Api,
    session: Arc<SessionStore>,
    sync: OnceCell<Sync>,
}

impl Link {
    async fn sync(&self) -> Sync {
        self.sync.get_or_init(|| Sync::connect(&self.api.config.convex_url, self.session.clone())).await.clone()
    }

    async fn authenticate(&self) {
        if self.sync.initialized() {
            self.sync().await.authenticate().await;
        }
    }
}

struct KeyRing {
    vault: Credentials,
    held: Mutex<BTreeMap<&'static str, String>>,
}

impl KeyRing {
    fn account(provider: Provider) -> &'static str {
        match provider {
            Provider::Anthropic => "anthropic-key",
            Provider::Openai => "openai-key",
        }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, BTreeMap<&'static str, String>> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn load(&self) {
        for provider in Provider::ALL {
            let stored = self.vault.read_account(SERVICE, KeyRing::account(provider)).ok().flatten();
            if let Some(key) = stored.and_then(|stored| String::from_utf8(stored.secret().to_vec()).ok()) {
                self.held().insert(provider.id(), key);
            }
        }
    }

    fn save(&self, provider: Provider, key: Option<String>) -> Result<(), String> {
        let account = KeyRing::account(provider);
        let saved = match &key {
            Some(key) => self.vault.write_account(SERVICE, account, key.as_bytes()),
            None => self.vault.delete_account(SERVICE, account).map(|_| ()),
        };
        match key {
            Some(key) => self.held().insert(provider.id(), key),
            None => self.held().remove(provider.id()),
        };
        saved.map_err(|error| format!("Your system's keychain did not answer, so this only lasts until you quit Autopr. {error}"))
    }

    fn send(&self, local: &Local) {
        local.keep("keys:set", json!(*self.held()));
    }
}

pub struct Service<S: 'static> {
    runtime: Runtime,
    link: Arc<Link>,
    local: Local,
    keys: Arc<KeyRing>,
    replies: Replies<S>,
}

struct Replies<S: 'static> {
    handle: AppHandle<S>,
    account: Arc<AtomicU64>,
}

struct Reply<S: 'static> {
    handle: AppHandle<S>,
    account: Arc<AtomicU64>,
    asked_for: u64,
}

impl<S: 'static> Replies<S> {
    fn open(&self) -> Reply<S> {
        Reply { handle: self.handle.clone(), account: self.account.clone(), asked_for: self.account.load(Ordering::Acquire) }
    }
}

impl<S: 'static> Reply<S> {
    fn update(&self, then: impl FnOnce(&mut S, &mut Tx) + Send + 'static) {
        let (account, asked_for) = (self.account.clone(), self.asked_for);
        self.handle.update(move |state, tx| {
            if account.load(Ordering::Acquire) == asked_for {
                then(state, tx);
            }
        });
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Patience {
    Normal,
    Slow,
}

async fn ask(local: &Local, method: Method, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
    let answer = local.request(json!({ "http": method.as_str(), "path": path, "body": body })).await;
    answer.map_err(|message| ApiError { status: None, message })
}

#[expect(deprecated, reason = "ring is the only provider that builds without a C toolchain on every desktop")]
fn install_tls() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

impl<S: 'static> Service<S> {
    pub fn new(config: Config, handle: AppHandle<S>, vault: Credentials) -> Result<Service<S>, String> {
        install_tls();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("autopr-net")
            .enable_all()
            .build()
            .map_err(|error| format!("Could not start networking: {error}"))?;
        let client = http_client().map_err(|error| format!("Could not start networking: {error}"))?;
        let session = Arc::new(SessionStore::new(config.clone(), client.clone(), vault.clone()));
        let api = Api::new(config, client, session.clone());
        let keys = Arc::new(KeyRing { vault, held: Mutex::default() });
        Ok(Service {
            runtime,
            link: Arc::new(Link { api, session, sync: OnceCell::new() }),
            local: Local::new(),
            keys,
            replies: Replies { handle, account: Arc::default() },
        })
    }

    pub fn drop_replies(&self) {
        self.replies.account.fetch_add(1, Ordering::AcqRel);
    }

    pub fn start_local(&self) {
        if self.local.is_started() {
            return;
        }
        let (local, keys) = (self.local.clone(), self.keys.clone());
        self.runtime.spawn(self.local.clone().keep_running());
        self.runtime.spawn_blocking(move || {
            keys.load();
            keys.send(&local);
        });
    }

    pub fn has_local_threads(&self) -> bool {
        self.local.has_threads()
    }

    pub fn retry_local(&self) {
        self.local.try_again();
    }

    pub fn keep_local(&self, name: &'static str, args: Value) {
        self.local.keep(name, args);
    }

    pub fn save_local_key(&self, provider: Provider, key: Option<String>, then: impl FnOnce(&mut S, Result<(), String>, &mut Tx) + Send + 'static) {
        let (local, keys) = (self.local.clone(), self.keys.clone());
        let work = async move {
            let done = tokio::task::spawn_blocking(move || {
                let saved = keys.save(provider, key);
                keys.send(&local);
                saved
            });
            done.await.unwrap_or_else(|_| Err("Could not save that key.".into()))
        };
        self.run(work, then);
    }

    pub fn call_local(&self, name: &'static str, args: Value, then: impl FnOnce(&mut S, Outcome, &mut Tx) + Send + 'static) {
        let local = self.local.clone();
        self.run(async move { local.call(name, args).await }, then);
    }

    pub fn config(&self) -> &Config {
        &self.link.api.config
    }

    fn run<T: Send + 'static>(
        &self,
        work: impl Future<Output = T> + Send + 'static,
        then: impl FnOnce(&mut S, T, &mut Tx) + Send + 'static,
    ) -> AbortHandle {
        let handle = self.replies.open();
        let task = self.runtime.spawn(async move {
            let value = work.await;
            handle.update(move |state, tx| then(state, value, tx));
        });
        task.abort_handle()
    }

    pub fn after(&self, delay: Duration, then: impl FnOnce(&mut S, &mut Tx) + Send + 'static) -> Task {
        Task(self.run(async move { tokio::time::sleep(delay).await }, move |state, (), tx| then(state, tx)))
    }

    pub fn follow<T: Send + 'static>(
        &self,
        function: &'static str,
        args: Value,
        read: impl Fn(Outcome) -> T + Send + 'static,
        apply: impl Fn(&mut S, T, &mut Tx) + Send + std::marker::Sync + 'static,
    ) -> Task {
        self.follow_in(Place::of_args(&args), function, args, read, apply)
    }

    pub fn follow_in<T: Send + 'static>(
        &self,
        place: Place,
        function: &'static str,
        args: Value,
        read: impl Fn(Outcome) -> T + Send + 'static,
        apply: impl Fn(&mut S, T, &mut Tx) + Send + std::marker::Sync + 'static,
    ) -> Task {
        let (link, local, handle, apply) = (self.link.clone(), self.local.clone(), self.replies.open(), Arc::new(apply));
        let each = move |outcome| {
            let (value, apply) = (read(outcome), apply.clone());
            handle.update(move |state, tx| apply(state, value, tx));
        };
        let task = self.runtime.spawn(async move {
            if place == Place::Boat {
                link.sync().await.follow(function, args, each).await;
                return;
            }
            let mut following = local.follow(function, &args);
            while let Some(event) = following.next().await {
                match event {
                    Event::Value(value) => each(Ok(value)),
                    Event::Failed(problem) => each(Err(problem)),
                    Event::Chunks { .. } => {}
                }
            }
        });
        Task(task.abort_handle())
    }

    pub fn mutate(&self, function: &'static str, args: Value, then: impl FnOnce(&mut S, Outcome, &mut Tx) + Send + 'static) {
        if Place::of_args(&args) == Place::Computer {
            return self.call_local(function, args, then);
        }
        let link = self.link.clone();
        self.run(async move { link.sync().await.mutation(function, args).await }, then);
    }

    pub fn act<T: Send + 'static>(
        &self,
        function: &'static str,
        args: Value,
        read: impl FnOnce(Outcome) -> T + Send + 'static,
        then: impl FnOnce(&mut S, T, &mut Tx) + Send + 'static,
    ) {
        let link = self.link.clone();
        self.run(async move { read(link.sync().await.action(function, args).await) }, then);
    }

    pub fn request(
        &self,
        patience: Patience,
        method: Method,
        path: String,
        body: Option<Value>,
        then: impl FnOnce(&mut S, Result<Value, ApiError>, &mut Tx) + Send + 'static,
    ) {
        let (link, local) = (self.link.clone(), self.local.clone());
        let work = async move {
            if Place::of_path(&path) == Place::Computer {
                return ask(&local, method, &path, body).await;
            }
            match patience {
                Patience::Normal => link.api.json(method, &path, body).await,
                Patience::Slow => link.api.slow_json(method, &path, body).await,
            }
        };
        self.run(work, then);
    }

    pub fn fetch<T: Send + 'static>(
        &self,
        path: String,
        read: impl FnOnce(Result<Value, ApiError>) -> T + Send + 'static,
        then: impl FnOnce(&mut S, T, &mut Tx) + Send + 'static,
    ) {
        let (link, local) = (self.link.clone(), self.local.clone());
        let work = async move {
            if Place::of_path(&path) == Place::Computer {
                return read(ask(&local, Method::GET, &path, None).await);
            }
            read(link.api.slow_json(Method::GET, &path, None).await)
        };
        self.run(work, then);
    }

    pub fn upload(
        &self,
        place: Place,
        name: String,
        media_type: &'static str,
        source: Source,
        opened: impl FnOnce(&mut S, Arc<[u8]>, &mut Tx) + Send + 'static,
        then: impl FnOnce(&mut S, Outcome, &mut Tx) + Send + 'static,
    ) {
        let (link, handle) = (self.link.clone(), self.replies.open());
        let work = async move {
            let bytes = source.clone().read(size_limit(media_type)).await?;
            if media_type.starts_with("image/") {
                let copy: Arc<[u8]> = bytes.as_ref().into();
                handle.update(move |state, tx| opened(state, copy, tx));
            }
            if place == Place::Computer {
                return attach(&source, &name, media_type, &bytes).await;
            }
            upload(&link.api.client, link.sync().await, &name, media_type, bytes).await
        };
        self.run(work, then);
    }

    pub fn picture(&self, key: Option<String>, url: String, then: impl FnOnce(&mut S, Option<Bytes>, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        let work = async move {
            if url.starts_with("file:") {
                return open_file(&url).await;
            }
            download(&link.api.client, link.sync().await, key, url).await
        };
        self.run(work, then);
    }

    pub fn read_run(
        &self,
        project_id: String,
        thread_id: String,
        run_id: String,
        each: impl Fn(&mut S, Vec<Value>, &mut Tx) + Send + std::marker::Sync + 'static,
    ) -> Task {
        let (link, local, handle, each) = (self.link.clone(), self.local.clone(), self.replies.open(), Arc::new(each));
        let task = self.runtime.spawn(async move {
            let deliver = |chunks: Vec<Value>| {
                let each = each.clone();
                handle.update(move |state, tx| each(state, chunks, tx));
            };
            if Place::of(&thread_id) == Place::Computer {
                let mut following = local.follow_run(&thread_id, &run_id);
                while let Some(Event::Chunks { chunks, ended }) = following.next().await {
                    if !chunks.is_empty() {
                        deliver(chunks);
                    }
                    if ended {
                        return;
                    }
                }
                return;
            }
            let stream = RunStream { api: &link.api, project_id: &project_id, thread_id: &thread_id, run_id: &run_id };
            if let Err(error) = stream.read(deliver).await {
                eprintln!("autopr: live reply stopped: {error}");
            }
        });
        Task(task.abort_handle())
    }

    pub fn restore(&self, then: impl FnOnce(&mut S, Result<Option<User>, String>, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        self.run(async move { link.session.restore().await }, then);
    }

    pub fn start_sign_in(&self, then: impl FnOnce(&mut S, Result<SignInStart, ApiError>, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        self.run(async move { link.session.start_sign_in().await }, then);
    }

    pub fn finish_sign_in(&self, url: String, start: SignInStart, then: impl FnOnce(&mut S, Result<User, String>, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        let work = async move {
            let code = callback_code(&url, &start.state)?;
            let user = link.session.finish_sign_in(&code, &start.code_verifier).await.map_err(|error| error.message)?;
            link.authenticate().await;
            Ok(user)
        };
        self.run(work, then);
    }

    pub fn keep_session(&self, lost: impl Fn(&mut S, &mut Tx) + Send + std::marker::Sync + 'static) -> Task {
        let (link, handle, lost) = (self.link.clone(), self.replies.open(), Arc::new(lost));
        let task = self.runtime.spawn(async move {
            loop {
                match link.session.access_token(TokenNeed::Fresh).await {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        handle.update(move |state, tx| lost(state, tx));
                        return;
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        continue;
                    }
                }
                let wait = link.session.refresh_in().await.unwrap_or_default();
                tokio::time::sleep(wait.max(Duration::from_secs(1))).await;
                link.authenticate().await;
            }
        });
        Task(task.abort_handle())
    }

    pub fn sign_out(&self, then: impl FnOnce(&mut S, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        let work = async move {
            link.session.sign_out().await;
            link.authenticate().await;
        };
        self.run(work, move |state, (), tx| then(state, tx));
    }
}
