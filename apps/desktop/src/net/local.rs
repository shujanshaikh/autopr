use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::time::Instant;

use super::convex::Outcome;

const NAME: &str = if cfg!(windows) { "autopr-local.exe" } else { "autopr-local" };
const STOPPED: &str = "The agent on this computer stopped. Try again.";
const QUICK_FAILURES: u32 = 3;
const HEALTHY_AFTER: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub enum Event {
    Value(Value),
    Failed(String),
    Chunks { chunks: Vec<Value>, ended: bool },
}

struct Subscription {
    request: String,
    is_run: bool,
    events: mpsc::UnboundedSender<Event>,
}

#[derive(Default)]
struct State {
    next: u64,
    calls: HashMap<u64, oneshot::Sender<Outcome>>,
    subscriptions: HashMap<u64, Subscription>,
    kept: BTreeMap<&'static str, Value>,
    pending: Vec<String>,
    out: Option<mpsc::UnboundedSender<String>>,
    problem: Option<String>,
    started: bool,
}

struct Shared {
    program: Result<PathBuf, String>,
    data: PathBuf,
    state: Mutex<State>,
    retry: Notify,
}

#[derive(Clone)]
pub struct Local(Arc<Shared>);

pub struct Following {
    local: Local,
    id: u64,
    events: mpsc::UnboundedReceiver<Event>,
}

impl Following {
    pub async fn next(&mut self) -> Option<Event> {
        self.events.recv().await
    }
}

impl Drop for Following {
    fn drop(&mut self) {
        let mut state = self.local.state();
        if state.subscriptions.remove(&self.id).is_some() {
            state.write(json!({ "stop": self.id }).to_string());
        }
    }
}

impl State {
    fn id(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    fn write(&self, line: String) {
        if let Some(out) = &self.out {
            let _ = out.send(line);
        }
    }

    fn receive(&mut self, mut message: Value) {
        if let Some(id) = message["id"].as_u64() {
            let Some(call) = self.calls.remove(&id) else { return };
            let _ = call.send(match message["error"].as_str() {
                Some(problem) => Err(problem.to_owned()),
                None => Ok(message["ok"].take()),
            });
            return;
        }
        let Some(id) = message["sub"].as_u64() else { return };
        let Some(subscription) = self.subscriptions.get(&id) else { return };
        let event = if let Some(problem) = message["error"].as_str() {
            Event::Failed(problem.to_owned())
        } else if let Value::Array(chunks) = message["chunks"].take() {
            Event::Chunks { chunks, ended: message["ended"] == true }
        } else {
            Event::Value(message["value"].take())
        };
        let _ = subscription.events.send(event);
    }

    fn open(&mut self) -> mpsc::UnboundedReceiver<String> {
        let (out, lines) = mpsc::unbounded_channel();
        for (name, args) in &self.kept {
            let _ = out.send(json!({ "id": 0, "call": name, "args": args }).to_string());
        }
        let mut waiting: Vec<_> = self.subscriptions.iter().collect();
        waiting.sort_unstable_by_key(|(id, _)| **id);
        for (_, subscription) in waiting {
            let _ = out.send(subscription.request.clone());
        }
        for line in self.pending.drain(..) {
            let _ = out.send(line);
        }
        self.out = Some(out);
        self.problem = None;
        lines
    }

    fn close(&mut self) {
        self.out = None;
        for (_, call) in self.calls.drain() {
            let _ = call.send(Err(STOPPED.into()));
        }
        self.subscriptions.retain(|_, subscription| {
            if subscription.is_run {
                let _ = subscription.events.send(Event::Chunks { chunks: Vec::new(), ended: true });
            }
            !subscription.is_run
        });
    }

    fn give_up(&mut self, problem: String) {
        self.pending.clear();
        for (_, call) in self.calls.drain() {
            let _ = call.send(Err(problem.clone()));
        }
        for subscription in self.subscriptions.values() {
            let _ = subscription.events.send(Event::Failed(problem.clone()));
        }
        self.problem = Some(problem);
    }
}

impl Local {
    pub fn new() -> Local {
        Local::at(find_program(), data_dir())
    }

    fn at(program: Result<PathBuf, String>, data: PathBuf) -> Local {
        Local(Arc::new(Shared { program, data, state: Mutex::default(), retry: Notify::new() }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn has_threads(&self) -> bool {
        self.0.data.join("projects.json").exists() || self.0.data.join("threads").exists()
    }

    pub fn is_started(&self) -> bool {
        self.state().started
    }

    pub async fn keep_running(self) {
        if std::mem::replace(&mut self.state().started, true) {
            return;
        }
        let mut failures = 0;
        loop {
            let lines = self.state().open();
            let began = Instant::now();
            let problem = self.run(lines).await;
            eprintln!("autopr: the local agent stopped: {problem}");
            self.state().close();
            failures = if began.elapsed() > HEALTHY_AFTER { 1 } else { failures + 1 };
            if failures < QUICK_FAILURES {
                tokio::time::sleep(Duration::from_millis(250) * failures).await;
                continue;
            }
            self.state().give_up(problem);
            self.0.retry.notified().await;
            failures = 0;
        }
    }

    pub fn try_again(&self) {
        self.0.retry.notify_one();
    }

    async fn run(&self, lines: mpsc::UnboundedReceiver<String>) -> String {
        let program = match &self.0.program {
            Ok(program) => program.clone(),
            Err(problem) => return problem.clone(),
        };
        let data = self.0.data.clone();
        let spawned = tokio::task::spawn_blocking(move || spawn(&program, &data)).await;
        let mut child = match spawned {
            Ok(Ok(child)) => child,
            Ok(Err(error)) => return format!("Could not start the agent on this computer: {error}"),
            Err(_) => return STOPPED.into(),
        };
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else { return STOPPED.into() };
        let hello = json!({ "dataDir": self.0.data }).to_string();
        tokio::select! {
            () = write_lines(input, hello, lines) => {}
            () = self.read_lines(output) => {}
        }
        match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
            Ok(Ok(status)) if !status.success() => {
                format!("The agent on this computer stopped with {status}. Details are in {}.", self.0.data.join("agent.log").display())
            }
            Ok(_) => STOPPED.into(),
            Err(_) => {
                let _ = child.kill().await;
                STOPPED.into()
            }
        }
    }

    async fn read_lines(&self, output: ChildStdout) {
        let mut lines = BufReader::with_capacity(64 * 1024, output).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match serde_json::from_str(&line) {
                Ok(message) => self.state().receive(message),
                Err(error) => eprintln!("autopr: the local agent sent something unreadable: {error}"),
            }
        }
    }

    pub async fn request(&self, mut request: Value) -> Outcome {
        let answer = {
            let mut state = self.state();
            if let Some(problem) = &state.problem {
                return Err(problem.clone());
            }
            let id = state.id();
            let (call, answer) = oneshot::channel();
            state.calls.insert(id, call);
            request["id"] = json!(id);
            match &state.out {
                Some(_) => state.write(request.to_string()),
                None => state.pending.push(request.to_string()),
            }
            answer
        };
        answer.await.unwrap_or_else(|_| Err(STOPPED.into()))
    }

    pub async fn call(&self, name: &str, args: Value) -> Outcome {
        self.request(json!({ "call": name, "args": args })).await
    }

    pub fn keep(&self, name: &'static str, args: Value) {
        let mut state = self.state();
        state.write(json!({ "id": 0, "call": name, "args": args }).to_string());
        state.kept.insert(name, args);
    }

    fn subscribe(&self, is_run: bool, request: impl FnOnce(u64) -> Value) -> Following {
        let (events, received) = mpsc::unbounded_channel();
        let mut state = self.state();
        let id = state.id();
        let request = request(id).to_string();
        if let Some(problem) = &state.problem {
            let _ = events.send(Event::Failed(problem.clone()));
        }
        state.write(request.clone());
        state.subscriptions.insert(id, Subscription { request, is_run, events });
        Following { local: self.clone(), id, events: received }
    }

    pub fn follow(&self, name: &str, args: &Value) -> Following {
        self.subscribe(false, |id| json!({ "follow": id, "name": name, "args": args }))
    }

    pub fn follow_run(&self, thread_id: &str, run_id: &str) -> Following {
        self.subscribe(true, |id| json!({ "run": id, "threadId": thread_id, "runId": run_id }))
    }
}

async fn write_lines(mut input: ChildStdin, hello: String, mut lines: mpsc::UnboundedReceiver<String>) {
    let mut line = hello;
    loop {
        line.push('\n');
        if input.write_all(line.as_bytes()).await.is_err() || input.flush().await.is_err() {
            return;
        }
        match lines.recv().await {
            Some(next) => line = next,
            None => return,
        }
    }
}

fn spawn(program: &Path, data: &Path) -> std::io::Result<tokio::process::Child> {
    create_private(data)?;
    let program = runnable(program, data)?;
    let log = std::fs::File::create(data.join("agent.log"))?;
    let mut command = Command::new(program);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    command.spawn()
}

#[cfg(unix)]
fn create_private(folder: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)
}

#[cfg(not(unix))]
fn create_private(folder: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)
}

#[cfg(unix)]
fn runnable(program: &Path, data: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let bundled = std::fs::metadata(program)?;
    if bundled.permissions().mode() & 0o111 != 0 {
        return Ok(program.to_owned());
    }
    let folder = data.join("bin");
    let copy = folder.join(format!("{NAME}-{:x}-{:x}", bundled.mtime(), bundled.len()));
    if std::fs::metadata(&copy).is_ok_and(|known| known.len() == bundled.len()) {
        return Ok(copy);
    }
    let _ = std::fs::remove_dir_all(&folder);
    create_private(&folder)?;
    let partial = folder.join("partial");
    std::fs::copy(program, &partial)?;
    std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o700))?;
    std::fs::rename(&partial, &copy)?;
    Ok(copy)
}

#[cfg(not(unix))]
fn runnable(program: &Path, _: &Path) -> std::io::Result<PathBuf> {
    Ok(program.to_owned())
}

fn find_program() -> Result<PathBuf, String> {
    if let Some(program) = std::env::var_os("AUTOPR_LOCAL_AGENT").filter(|path| !path.is_empty()) {
        return Ok(program.into());
    }
    let app = std::env::current_exe().and_then(|exe| exe.canonicalize()).unwrap_or_default();
    let known = beside(&app).into_iter().find(|path| path.is_file());
    known.ok_or_else(|| "This build of Autopr does not include the agent for this computer.".into())
}

fn beside(app: &Path) -> Vec<PathBuf> {
    let Some(folder) = app.parent() else { return Vec::new() };
    let mut places = vec![folder.join("agent").join(NAME)];
    if let Some(parent) = folder.parent() {
        places.push(parent.join("Resources").join("agent").join(NAME));
        places.push(parent.join("share").join("autopr-desktop").join("agent").join(NAME));
        if parent.file_name().is_some_and(|name| name == "target")
            && let Some(apps) = parent.parent().and_then(Path::parent)
        {
            places.push(apps.join("local").join("dist").join("app").join(NAME));
        }
    }
    places
}

fn data_dir() -> PathBuf {
    let folder = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|path| path.is_absolute());
    let home = std::env::home_dir().unwrap_or_default();
    let base = if cfg!(target_os = "macos") {
        home.join("Library").join("Application Support")
    } else if cfg!(windows) {
        folder("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"))
    } else {
        folder("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local").join("share"))
    };
    base.join("dev.autopr.desktop").join("local")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_beside_the_app_and_in_the_checkout_only_from_target() {
        let places = beside(Path::new("/w/apps/desktop/target/release/autopr"));
        assert!(places.contains(&PathBuf::from("/w/apps/local/dist/app").join(NAME)));
        let places = beside(Path::new("/usr/bin/autopr"));
        assert_eq!(places.last(), Some(&PathBuf::from("/usr/share/autopr-desktop/agent").join(NAME)));
        assert!(places.iter().all(|path| path.starts_with("/usr")));
    }

    #[test]
    fn answers_calls_and_follows_by_id() {
        let mut state = State::default();
        let (call, mut answer) = oneshot::channel();
        state.calls.insert(3, call);
        let (events, mut received) = mpsc::unbounded_channel();
        state.subscriptions.insert(4, Subscription { request: "follow".into(), is_run: false, events });
        state.receive(json!({ "id": 3, "error": "No" }));
        state.receive(json!({ "id": 9, "ok": 1 }));
        state.receive(json!({ "sub": 4, "value": [1] }));
        state.receive(json!({ "sub": 4, "chunks": [{ "type": "finish" }], "ended": true }));
        assert_eq!(answer.try_recv(), Ok(Err("No".into())));
        assert!(matches!(received.try_recv(), Ok(Event::Value(value)) if value == json!([1])));
        assert!(matches!(received.try_recv(), Ok(Event::Chunks { chunks, ended: true }) if chunks.len() == 1));
    }

    #[test]
    fn a_restart_replays_what_was_kept_and_followed() {
        let mut state = State::default();
        let mut follow = |id, is_run| {
            let (events, received) = mpsc::unbounded_channel();
            state.subscriptions.insert(id, Subscription { request: format!("request {id}"), is_run, events });
            received
        };
        let _followed = follow(7, false);
        let mut run = follow(8, true);
        state.kept.insert("keys:set", json!({ "openai": "k" }));
        let (call, mut answer) = oneshot::channel();
        state.calls.insert(1, call);
        state.close();
        assert_eq!(answer.try_recv(), Ok(Err(STOPPED.into())));
        assert!(matches!(run.try_recv(), Ok(Event::Chunks { ended: true, .. })));
        state.pending.push("asked while it was down".into());
        let mut lines = state.open();
        assert!(lines.try_recv().unwrap().contains("keys:set"));
        assert_eq!(lines.try_recv().as_deref(), Ok("request 7"));
        assert_eq!(lines.try_recv().as_deref(), Ok("asked while it was down"));
        assert!(lines.try_recv().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn restarts_the_agent_and_says_why_it_cannot_run() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("autopr-agent-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let program = folder.join("agent");
        let script = "#!/bin/sh\nread hello\necho '{\"ready\":true}'\nwhile read line; do id=${line#*\\\"id\\\":}; id=${id%%[,\\}]*}; echo \"{\\\"id\\\":$id,\\\"ok\\\":$$}\"; case $line in *die*) exit 3;; esac; done\n";
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o644)).unwrap();
        let local = Local::at(Ok(program.clone()), folder.join("data"));
        let missing = Local::at(Err("Not included.".into()), folder.join("data"));
        tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap().block_on(async {
            let ask = async |local: &Local, name: &str| loop {
                match local.call(name, json!({})).await {
                    Err(problem) if problem == STOPPED => tokio::time::sleep(Duration::from_millis(20)).await,
                    answer => return answer,
                }
            };
            tokio::spawn(local.clone().keep_running());
            let first = ask(&local, "a").await.unwrap();
            assert_eq!(ask(&local, "b").await, Ok(first.clone()));
            let _ = ask(&local, "die").await;
            assert_ne!(ask(&local, "c").await.unwrap(), first);
            tokio::spawn(missing.clone().keep_running());
            assert_eq!(ask(&missing, "a").await, Err("Not included.".into()));
        });
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
