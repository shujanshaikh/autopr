use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum GitAction {
    Commit,
    Push,
    CreatePr,
    CommitPush,
    PushCreatePr,
    CommitPushCreatePr,
    Pull,
    ViewPr,
}

impl GitAction {
    pub const ALL: [GitAction; 8] = [
        GitAction::Commit,
        GitAction::Push,
        GitAction::CreatePr,
        GitAction::CommitPush,
        GitAction::PushCreatePr,
        GitAction::CommitPushCreatePr,
        GitAction::Pull,
        GitAction::ViewPr,
    ];

    pub fn id(self) -> &'static str {
        match self {
            GitAction::Commit => "commit",
            GitAction::Push => "push",
            GitAction::CreatePr => "create_pr",
            GitAction::CommitPush => "commit_push",
            GitAction::PushCreatePr => "push_create_pr",
            GitAction::CommitPushCreatePr => "commit_push_create_pr",
            GitAction::Pull => "pull",
            GitAction::ViewPr => "view_pr",
        }
    }

    pub fn from_id(id: &str) -> Option<GitAction> {
        GitAction::ALL.into_iter().find(|action| action.id() == id)
    }

    pub fn label(self) -> &'static str {
        match self {
            GitAction::Commit => "Commit",
            GitAction::Push => "Push",
            GitAction::CreatePr => "Create PR",
            GitAction::CommitPush => "Commit & push",
            GitAction::PushCreatePr => "Push & create PR",
            GitAction::CommitPushCreatePr => "Commit, push & create PR",
            GitAction::Pull => "Update branch",
            GitAction::ViewPr => "View PR",
        }
    }

    pub fn busy_label(self) -> &'static str {
        match self {
            GitAction::Commit => "Committing…",
            GitAction::CommitPush | GitAction::Push => "Pushing…",
            GitAction::Pull => "Updating…",
            _ => "Creating PR…",
        }
    }

    pub fn pending_label(self) -> &'static str {
        match self {
            GitAction::Commit => "Committing changes…",
            GitAction::CommitPush => "Committing and pushing changes…",
            GitAction::Push => "Pushing local commits…",
            GitAction::Pull => "Updating branch…",
            GitAction::CreatePr => "Creating the pull request…",
            GitAction::PushCreatePr => "Pushing and creating the pull request…",
            GitAction::CommitPushCreatePr => "Committing, pushing, and creating the pull request…",
            GitAction::ViewPr => "Opening the pull request…",
        }
    }

    pub fn asks_for_message(self) -> bool {
        matches!(self, GitAction::Commit | GitAction::CommitPush)
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChangedFile {
    pub path: String,
    pub additions: Option<f64>,
    pub deletions: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PullRequest {
    pub number: f64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub draft: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct RemoteError {
    pub message: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GitStatus {
    pub kind: String,
    pub is_repo: bool,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub base_branch: String,
    pub has_working_tree_changes: bool,
    pub changed_files: Vec<ChangedFile>,
    pub changed_files_truncated: bool,
    pub has_remote: bool,
    pub has_upstream: bool,
    pub remote_status: String,
    pub remote_error: Option<RemoteError>,
    pub ahead_count: Option<f64>,
    pub behind_count: Option<f64>,
    pub ahead_of_base_count: Option<f64>,
    pub diverged: Option<bool>,
    pub local_head_sha: Option<String>,
    pub remote_head_sha: Option<String>,
    pub pull_request: Option<PullRequest>,
    pub checked_at: f64,
}

impl GitStatus {
    pub fn describe(&self) -> String {
        let label = match self.kind.as_str() {
            "not_repository" => "Not a Git repository",
            "synchronized" => "Clean and synchronized",
            "uncommitted" => "Uncommitted changes",
            "ahead" => "Ahead of upstream",
            "behind" => "Behind upstream",
            "diverged" => "Diverged from upstream",
            "detached" => "Detached HEAD",
            "no_upstream" => "No upstream",
            "no_remote" => "No remote",
            _ => "Remote unavailable",
        };
        let count = |count: Option<f64>, words: &str| count.filter(|count| *count > 0.0).map(|count| format!("{count} {words}"));
        let error = self.remote_error.as_ref().map(|error| error.message.clone()).filter(|message| !message.is_empty());
        let pieces = [Some(label.to_owned()), count(self.ahead_count, "ahead"), count(self.behind_count, "behind"), error];
        pieces.into_iter().flatten().collect::<Vec<_>>().join(" · ")
    }

    pub fn line_counts(&self) -> Option<(usize, usize)> {
        if !self.has_working_tree_changes || self.changed_files_truncated {
            return None;
        }
        self.changed_files.iter().try_fold((0, 0), |(added, removed), file| {
            (file.additions.is_some() || file.deletions.is_some())
                .then(|| (added + file.additions.unwrap_or(0.0) as usize, removed + file.deletions.unwrap_or(0.0) as usize))
        })
    }
}

pub type Blocked = Option<String>;

#[derive(Clone, Debug, PartialEq)]
pub struct Resolution {
    pub primary: Option<GitAction>,
    pub primary_label: String,
    pub primary_reason: Option<String>,
    blocked: Vec<(GitAction, Blocked)>,
}

impl Resolution {
    pub fn reason(&self, action: GitAction) -> Option<&str> {
        self.blocked.iter().find(|(known, _)| *known == action).and_then(|(_, reason)| reason.as_deref())
    }
}

pub fn unavailable(label: &str, reason: &str) -> Resolution {
    Resolution {
        primary: None,
        primary_label: label.into(),
        primary_reason: Some(reason.into()),
        blocked: GitAction::ALL.iter().map(|action| (*action, Some(reason.to_owned()))).collect(),
    }
}

fn first_reason(checks: &[(bool, &str)]) -> Blocked {
    checks.iter().find(|(blocks, _)| *blocks).map(|(_, reason)| (*reason).to_owned())
}

pub fn resolve(status: Option<&GitStatus>) -> Resolution {
    let Some(status) = status else { return unavailable("Checking Git…", "Git status is still loading.") };
    if !status.is_repo {
        return unavailable("Git unavailable", "This workspace is not a Git repository.");
    }
    let pull_request = status.pull_request.as_ref().filter(|pull_request| !pull_request.url.is_empty());
    let has_pr = pull_request.is_some();
    let ahead = status.ahead_count.unwrap_or(0.0);
    let behind = status.behind_count.unwrap_or(0.0) > 0.0;
    let ahead_of_base = status.ahead_of_base_count.unwrap_or(0.0);
    let dirty = status.has_working_tree_changes;
    let local_commits = ahead > 0.0 || (!status.has_upstream && ahead_of_base > 0.0);
    let view_blocked = (!has_pr).then(|| "No pull request exists for this branch yet.".to_owned());

    let all_but_view = |label: &str, reason: &str| {
        let mut resolution = unavailable(label, reason);
        for (action, blocked) in &mut resolution.blocked {
            if *action == GitAction::ViewPr {
                blocked.clone_from(&view_blocked);
            }
        }
        resolution
    };
    if status.detached_head || status.current_branch.as_deref().unwrap_or("").is_empty() {
        return all_but_view("Branch required", "A named branch is required before Git changes can be committed, pushed, or opened as a PR.");
    }
    if status.diverged == Some(true) || (ahead > 0.0 && behind) {
        return all_but_view("Resolve divergence", "The local and remote branches have diverged. Merge or rebase them manually before continuing.");
    }

    let exists = match pull_request {
        Some(pull_request) if pull_request.number > 0.0 => {
            format!("Pull request #{} already exists for this branch.", pull_request.number)
        }
        _ => "Pull request already exists for this branch.".into(),
    };
    let no_remote = !status.has_remote || status.remote_status == "unavailable";
    let remote_reason = if !status.has_remote {
        "No Git remote is configured for this branch."
    } else {
        status
            .remote_error
            .as_ref()
            .map(|error| error.message.as_str())
            .filter(|text| !text.is_empty())
            .unwrap_or("The Git remote is currently unavailable.")
    };
    let nothing_to_commit = "There are no working-tree changes to commit.";
    let nothing_to_push = "There are no local commits to push.";
    let pushed = status.remote_head_sha.is_some() && status.remote_head_sha == status.local_head_sha;
    let on_base = status.current_branch.as_deref() == Some(status.base_branch.as_str());
    let on_base_reason = format!("This thread works directly on {0}, so there is no other branch to open a pull request into.", status.base_branch);
    let same_as_base = format!("This branch does not differ from {}.", status.base_branch);

    let blocked_for = |action: GitAction| -> Blocked {
        match action {
            GitAction::ViewPr => view_blocked.clone(),
            GitAction::Commit => first_reason(&[(!dirty, nothing_to_commit), (behind, "Update the branch before creating another local commit.")]),
            GitAction::CommitPush => {
                first_reason(&[(!dirty, nothing_to_commit), (behind, "Update the branch before committing and pushing."), (no_remote, remote_reason)])
            }
            GitAction::CommitPushCreatePr => first_reason(&[
                (on_base, &on_base_reason),
                (has_pr, &exists),
                (!dirty, nothing_to_commit),
                (behind, "Update the branch before committing, pushing, and creating a pull request."),
                (no_remote, remote_reason),
            ]),
            GitAction::Push => first_reason(&[
                (!local_commits, nothing_to_push),
                (behind, "Update the branch before pushing local commits."),
                (no_remote, remote_reason),
            ]),
            GitAction::PushCreatePr => first_reason(&[
                (on_base, &on_base_reason),
                (has_pr, &exists),
                (!local_commits, nothing_to_push),
                (behind, "Update the branch before pushing and creating a pull request."),
                (no_remote, remote_reason),
            ]),
            GitAction::Pull => first_reason(&[
                (dirty, "Commit or stash the working-tree changes before updating the branch."),
                (!behind, "The branch is not behind its upstream."),
                (!status.has_upstream, "This branch has no upstream branch to update from."),
                (no_remote, remote_reason),
            ]),
            GitAction::CreatePr => first_reason(&[
                (on_base, &on_base_reason),
                (has_pr, &exists),
                (dirty, "Commit and push the working-tree changes before creating a pull request."),
                (local_commits || !pushed, "Push the current commit before creating a pull request."),
                (ahead_of_base <= 0.0, &same_as_base),
                (behind, "Update the branch before creating a pull request."),
                (no_remote, remote_reason),
            ]),
        }
    };
    let blocked: Vec<_> = GitAction::ALL.into_iter().map(|action| (action, blocked_for(action))).collect();
    let no_new_pr = has_pr || on_base;
    let primary = if behind {
        Some(GitAction::Pull)
    } else if dirty {
        Some(if no_new_pr { GitAction::CommitPush } else { GitAction::CommitPushCreatePr })
    } else if local_commits {
        Some(if no_new_pr { GitAction::Push } else { GitAction::PushCreatePr })
    } else if has_pr {
        Some(GitAction::ViewPr)
    } else if ahead_of_base > 0.0 && !on_base {
        Some(GitAction::CreatePr)
    } else {
        None
    };
    let primary_reason = match primary {
        Some(primary) => blocked.iter().find(|(action, _)| *action == primary).and_then(|(_, reason)| reason.clone()),
        None => Some(format!("This branch is synchronized and does not differ from {}.", status.base_branch)),
    };
    Resolution { primary, primary_label: primary.map_or("No Git changes", GitAction::label).into(), primary_reason, blocked }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Ship,
    Quiet,
    Idle,
}

#[derive(Clone, Debug, PartialEq)]
pub struct NextStep {
    pub label: String,
    pub detail: Option<String>,
    pub tone: Tone,
}

fn plural(count: f64, noun: &str, suffix: &str) -> String {
    format!("{count}{suffix} {noun}{}", if count == 1.0 { "" } else { "s" })
}

pub fn next_step(resolution: &Resolution, status: Option<&GitStatus>) -> NextStep {
    let files = status.map(|status| plural(status.changed_files.len() as f64, "file", if status.changed_files_truncated { "+" } else { "" }));
    let upstream = status.is_some_and(|status| status.has_upstream);
    let unpushed = status.and_then(|status| if status.has_upstream { status.ahead_count } else { status.ahead_of_base_count });
    let commits = unpushed.filter(|count| *count > 0.0).map(|count| plural(count, "commit", ""));
    let has_pr = status.is_some_and(|status| status.pull_request.is_some());
    let ship = |label: &str, detail: Option<String>| NextStep { label: label.into(), detail, tone: Tone::Ship };
    match resolution.primary {
        Some(GitAction::CommitPushCreatePr) => ship("Create PR", files),
        Some(GitAction::CommitPush) => ship(if has_pr { "Push to PR" } else { "Commit & push" }, files),
        Some(GitAction::Commit) => ship("Commit", files),
        Some(GitAction::PushCreatePr) => ship("Create PR", commits),
        Some(GitAction::Push) => ship(if has_pr { "Push to PR" } else { "Push" }, commits.filter(|_| upstream)),
        Some(GitAction::CreatePr) => ship("Create PR", None),
        Some(GitAction::Pull) => ship("Update branch", Some(format!("{} behind", status.and_then(|status| status.behind_count).unwrap_or(0.0)))),
        Some(GitAction::ViewPr) => NextStep {
            label: status
                .and_then(|status| status.pull_request.as_ref())
                .map_or_else(|| "View PR".into(), |pull_request| format!("PR #{}", pull_request.number)),
            detail: None,
            tone: Tone::Quiet,
        },
        None => NextStep { label: resolution.primary_label.clone(), detail: None, tone: Tone::Idle },
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Failure {
    pub message: String,
    pub retryable: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Operation {
    pub operation_id: String,
    pub requested_action: String,
    pub status: String,
    pub current_phase: Option<String>,
    pub commit_message: Option<String>,
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub pull_request_number: Option<f64>,
    pub pull_request_url: Option<String>,
    pub failure: Option<Failure>,
}

impl Operation {
    pub fn running(&self) -> bool {
        self.status == "running"
    }

    pub fn failed(&self) -> bool {
        self.status == "failed"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clean() -> GitStatus {
        GitStatus {
            is_repo: true,
            current_branch: Some("autopr/fix".into()),
            base_branch: "main".into(),
            has_remote: true,
            has_upstream: true,
            remote_status: "available".into(),
            ahead_count: Some(0.0),
            behind_count: Some(0.0),
            ahead_of_base_count: Some(0.0),
            local_head_sha: Some("a".into()),
            remote_head_sha: Some("a".into()),
            ..GitStatus::default()
        }
    }

    fn with_pr(status: GitStatus) -> GitStatus {
        let pull_request = PullRequest { number: 7.0, url: "https://github.com/a/b/pull/7".into(), state: "open".into(), ..PullRequest::default() };
        GitStatus { pull_request: Some(pull_request), ..status }
    }

    fn primary(status: &GitStatus) -> Option<GitAction> {
        resolve(Some(status)).primary
    }

    #[test]
    fn picks_the_next_step() {
        let dirty = GitStatus { has_working_tree_changes: true, ..clean() };
        assert_eq!(primary(&clean()), None);
        assert_eq!(primary(&dirty), Some(GitAction::CommitPushCreatePr));
        assert_eq!(primary(&with_pr(dirty.clone())), Some(GitAction::CommitPush));
        assert_eq!(primary(&GitStatus { current_branch: Some("main".into()), ..dirty }), Some(GitAction::CommitPush));
        assert_eq!(primary(&GitStatus { ahead_count: Some(2.0), ..clean() }), Some(GitAction::PushCreatePr));
        assert_eq!(primary(&GitStatus { behind_count: Some(1.0), ..clean() }), Some(GitAction::Pull));
        assert_eq!(primary(&GitStatus { ahead_of_base_count: Some(1.0), ..clean() }), Some(GitAction::CreatePr));
        assert_eq!(primary(&with_pr(clean())), Some(GitAction::ViewPr));
    }

    #[test]
    fn a_diverged_branch_only_offers_its_pull_request() {
        let resolution = resolve(Some(&with_pr(GitStatus { diverged: Some(true), ..clean() })));
        assert_eq!(resolution.primary, None);
        assert!(resolution.reason(GitAction::ViewPr).is_none());
        assert!(resolution.reason(GitAction::Push).is_some());
    }

    #[test]
    fn a_missing_remote_blocks_pushing_but_not_committing() {
        let resolution = resolve(Some(&GitStatus { has_working_tree_changes: true, has_remote: false, ..clean() }));
        assert!(resolution.reason(GitAction::Commit).is_none());
        assert_eq!(resolution.reason(GitAction::CommitPush), Some("No Git remote is configured for this branch."));
    }

    #[test]
    fn labels_the_button_like_the_web() {
        let status = GitStatus { has_working_tree_changes: true, changed_files: vec![ChangedFile::default()], ..clean() };
        let step = next_step(&resolve(Some(&status)), Some(&status));
        assert_eq!((step.label.as_str(), step.detail.as_deref(), step.tone), ("Create PR", Some("1 file"), Tone::Ship));
        let status = with_pr(clean());
        assert_eq!(next_step(&resolve(Some(&status)), Some(&status)).label, "PR #7");
        let label = |status: GitStatus| next_step(&resolve(Some(&status)), Some(&status)).label;
        let dirty = GitStatus { has_working_tree_changes: true, ..clean() };
        assert_eq!(label(with_pr(dirty.clone())), "Push to PR");
        assert_eq!(label(GitStatus { current_branch: Some("main".into()), ..dirty }), "Commit & push");
    }
}
