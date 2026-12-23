use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use reqwest::Method;
use rune::credentials::Credentials;
use rune::{AppHandle, Tx};
use serde_json::Value;
use tokio::runtime::Runtime;
use tokio::sync::OnceCell;
use tokio::task::AbortHandle;

use super::config::Config;
use super::convex::{Outcome, Sync};
use super::http::{Api, ApiError, http_client};
use super::session::{SessionStore, SignInStart, TokenNeed, User, callback_code};
use super::stream::RunStream;
use super::upload::{Source, download, upload};

pub struct Task(AbortHandle);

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

pub struct Service<S: 'static> {
    runtime: Runtime,
    link: Arc<Link>,
    handle: AppHandle<S>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Patience {
    Normal,
    Slow,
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
        let session = Arc::new(SessionStore::new(config.clone(), client.clone(), vault));
        let api = Api::new(config, client, session.clone());
        Ok(Service { runtime, link: Arc::new(Link { api, session, sync: OnceCell::new() }), handle })
    }

    pub fn config(&self) -> &Config {
        &self.link.api.config
    }

    fn run<T: Send + 'static>(
        &self,
        work: impl Future<Output = T> + Send + 'static,
        then: impl FnOnce(&mut S, T, &mut Tx) + Send + 'static,
    ) -> AbortHandle {
        let handle = self.handle.clone();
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
        let (link, handle, apply) = (self.link.clone(), self.handle.clone(), Arc::new(apply));
        let task = self.runtime.spawn(async move {
            let mut sync = link.sync().await;
            let each = move |outcome| {
                let (value, apply) = (read(outcome), apply.clone());
                handle.update(move |state, tx| apply(state, value, tx));
            };
            sync.follow(function, args, each).await;
        });
        Task(task.abort_handle())
    }

    pub fn mutate(&self, function: &'static str, args: Value, then: impl FnOnce(&mut S, Outcome, &mut Tx) + Send + 'static) {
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
        let link = self.link.clone();
        let work = async move {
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
        let link = self.link.clone();
        self.run(async move { read(link.api.slow_json(Method::GET, &path, None).await) }, then);
    }

    pub fn upload(
        &self,
        name: String,
        media_type: &'static str,
        source: Source,
        opened: impl FnOnce(&mut S, Arc<[u8]>, &mut Tx) + Send + 'static,
        then: impl FnOnce(&mut S, Outcome, &mut Tx) + Send + 'static,
    ) {
        let (link, handle) = (self.link.clone(), self.handle.clone());
        let work = async move {
            let bytes = source.read().await?;
            if media_type.starts_with("image/") {
                let copy: Arc<[u8]> = bytes.as_ref().into();
                handle.update(move |state, tx| opened(state, copy, tx));
            }
            upload(&link.api.client, link.sync().await, &name, media_type, bytes).await
        };
        self.run(work, then);
    }

    pub fn picture(&self, key: Option<String>, url: String, then: impl FnOnce(&mut S, Option<Bytes>, &mut Tx) + Send + 'static) {
        let link = self.link.clone();
        self.run(async move { download(&link.api.client, link.sync().await, key, url).await }, then);
    }

    pub fn read_run(
        &self,
        project_id: String,
        thread_id: String,
        run_id: String,
        each: impl Fn(&mut S, Vec<Value>, &mut Tx) + Send + std::marker::Sync + 'static,
    ) -> Task {
        let (link, handle, each) = (self.link.clone(), self.handle.clone(), Arc::new(each));
        let task = self.runtime.spawn(async move {
            let stream = RunStream { api: &link.api, project_id: &project_id, thread_id: &thread_id, run_id: &run_id };
            let deliver = |chunks: Vec<Value>| {
                let each = each.clone();
                handle.update(move |state, tx| each(state, chunks, tx));
            };
            if let Err(error) = stream.read(deliver).await {
                eprintln!("autopr: live reply stopped: {error}");
            }
        });
        Task(task.abort_handle())
    }

    pub fn restore(&self, then: impl FnOnce(&mut S, Option<User>, &mut Tx) + Send + 'static) {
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
        let (link, handle, lost) = (self.link.clone(), self.handle.clone(), Arc::new(lost));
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
