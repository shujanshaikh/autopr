#![allow(dead_code)]

use rune::Icon;

pub static ALERT_TRIANGLE: Icon = Icon {
    name: "AlertTriangle",
    view: 16.0,
    body: r#"<path d="M6.7 3.1a1.5 1.5 0 0 1 2.6 0l4.5 7.9a1.5 1.5 0 0 1-1.3 2.25h-9A1.5 1.5 0 0 1 2.2 11zM8 6.25V8.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M7.2 10.75a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static ARCHIVE: Icon = Icon {
    name: "Archive",
    view: 16.0,
    body: r#"<path d="M3.25 2.75h9.5a1.25 1.25 0 0 1 1.25 1.25v.75a1.25 1.25 0 0 1 -1.25 1.25h-9.5a1.25 1.25 0 0 1 -1.25 -1.25v-.75a1.25 1.25 0 0 1 1.25 -1.25zM3 6v4.75a2.5 2.5 0 0 0 2.5 2.5h5a2.5 2.5 0 0 0 2.5-2.5V6M6.5 8.75h3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARCHIVE_RESTORE: Icon = Icon {
    name: "ArchiveRestore",
    view: 16.0,
    body: r#"<path d="M3.25 2.75h9.5a1.25 1.25 0 0 1 1.25 1.25v.75a1.25 1.25 0 0 1 -1.25 1.25h-9.5a1.25 1.25 0 0 1 -1.25 -1.25v-.75a1.25 1.25 0 0 1 1.25 -1.25zM3 6v4.75a2.5 2.5 0 0 0 2.5 2.5h5a2.5 2.5 0 0 0 2.5-2.5V6M8 11V8M6.4 9.35 8 7.75l1.6 1.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARROW_DOWN: Icon = Icon {
    name: "ArrowDown",
    view: 16.0,
    body: r#"<path d="M8 3v10M3.75 8.75 8 13l4.25-4.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARROW_LEFT: Icon = Icon {
    name: "ArrowLeft",
    view: 16.0,
    body: r#"<path d="M13 8H3M7.25 3.75 3 8l4.25 4.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARROW_RIGHT_LEFT: Icon = Icon {
    name: "ArrowRightLeft",
    view: 16.0,
    body: r#"<path d="M2.75 5.25h10.5M10.75 2.75l2.5 2.5-2.5 2.5M13.25 10.75H2.75M5.25 8.25l-2.5 2.5 2.5 2.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARROW_UP: Icon = Icon {
    name: "ArrowUp",
    view: 16.0,
    body: r#"<path d="M8 13V3M3.75 7.25 8 3l4.25 4.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ARROW_UP_RIGHT: Icon = Icon {
    name: "ArrowUpRight",
    view: 16.0,
    body: r#"<path d="M4.5 11.5l7-7M5.75 4.5h5.75v5.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static BAN: Icon = Icon {
    name: "Ban",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM3.93 3.93l8.14 8.14" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static BOOK: Icon = Icon {
    name: "Book",
    view: 16.0,
    body: r#"<path d="M12.5 10.75H5a1.5 1.5 0 0 0 0 3h7.5V2.25H5.5a2 2 0 0 0-2 2v8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static BOT: Icon = Icon {
    name: "Bot",
    view: 16.0,
    body: r#"<path d="M5.5 5h5a2.75 2.75 0 0 1 2.75 2.75v2.75a2.75 2.75 0 0 1 -2.75 2.75h-5a2.75 2.75 0 0 1 -2.75 -2.75v-2.75a2.75 2.75 0 0 1 2.75 -2.75zM8 5V2.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M5.15 9.1a.85 .85 0 1 0 1.7 0a.85 .85 0 1 0 -1.7 0zM9.15 9.1a.85 .85 0 1 0 1.7 0a.85 .85 0 1 0 -1.7 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static CHAIN: Icon = Icon {
    name: "Chain",
    view: 16.0,
    body: r#"<path d="M6.5 4.5h-1a3.5 3.5 0 0 0 0 7h1M9.5 4.5h1a3.5 3.5 0 0 1 0 7h-1M5.75 8h4.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHAT: Icon = Icon {
    name: "Chat",
    view: 16.0,
    body: r#"<path d="M5 2.75h6a2.75 2.75 0 0 1 2.75 2.75v3.75A2.75 2.75 0 0 1 11 12H7.75l-2.5 1.9a.5.5 0 0 1-.8-.4v-1.55a2.75 2.75 0 0 1-2.2-2.7V5.5A2.75 2.75 0 0 1 5 2.75z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHECK: Icon = Icon {
    name: "Check",
    view: 16.0,
    body: r#"<path d="M3.25 8.5 6.5 11.75l6.25-7.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHECK_CHECK: Icon = Icon {
    name: "CheckCheck",
    view: 16.0,
    body: r#"<path d="M1.5 8.5l3 3 5.75-6.75M8 11.25l.25.25 5.75-6.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHEVRON_DOWN: Icon = Icon {
    name: "ChevronDown",
    view: 16.0,
    body: r#"<path d="M4.5 6.25 8 9.75l3.5-3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHEVRON_RIGHT: Icon = Icon {
    name: "ChevronRight",
    view: 16.0,
    body: r#"<path d="M6.25 4.5 9.75 8l-3.5 3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHEVRON_UP: Icon = Icon {
    name: "ChevronUp",
    view: 16.0,
    body: r#"<path d="M4.5 9.75 8 6.25l3.5 3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHEVRONS_DOWN_UP: Icon = Icon {
    name: "ChevronsDownUp",
    view: 16.0,
    body: r#"<path d="M5 3l3 3 3-3M5 13l3-3 3 3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CHEVRONS_UP_DOWN: Icon = Icon {
    name: "ChevronsUpDown",
    view: 16.0,
    body: r#"<path d="M5 6l3-3 3 3M5 10l3 3 3-3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CIRCLE: Icon = Icon {
    name: "Circle",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CIRCLE_ALERT: Icon = Icon {
    name: "CircleAlert",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM8 5.25V8.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M7.2 10.75a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static CIRCLE_CHECK: Icon = Icon {
    name: "CircleCheck",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM5.5 8.25 7.25 10l3.25-3.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CIRCLE_DASHED: Icon = Icon {
    name: "CircleDashed",
    view: 16.0,
    body: r#"<path d="M6.88 2.36A5.75 5.75 0 0 1 9.12 2.36M11.19 3.22A5.75 5.75 0 0 1 12.78 4.81M13.64 6.88A5.75 5.75 0 0 1 13.64 9.12M12.78 11.19A5.75 5.75 0 0 1 11.19 12.78M9.12 13.64A5.75 5.75 0 0 1 6.88 13.64M4.81 12.78A5.75 5.75 0 0 1 3.22 11.19M2.36 9.12A5.75 5.75 0 0 1 2.36 6.88M3.22 4.81A5.75 5.75 0 0 1 4.81 3.22" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CIRCLE_HELP: Icon = Icon {
    name: "CircleHelp",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM6.4 6.3a1.65 1.65 0 1 1 2.5 1.45c-.55.32-.9.6-.9 1.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M7.2 11a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static CIRCLE_X: Icon = Icon {
    name: "CircleX",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM6.1 6.1l3.8 3.8M9.9 6.1 6.1 9.9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CLOCK: Icon = Icon {
    name: "Clock",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM8 4.75V8l2 1.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CODE: Icon = Icon {
    name: "Code",
    view: 16.0,
    body: r#"<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static COLUMNS: Icon = Icon {
    name: "Columns",
    view: 16.0,
    body: r#"<path d="M5.5 2.5h5a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3h-5a3 3 0 0 1 -3 -3v-5a3 3 0 0 1 3 -3zM8 2.5v11" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static COMPOSE: Icon = Icon {
    name: "Compose",
    view: 16.0,
    body: r#"<path d="M7.25 3h-2A2.75 2.75 0 0 0 2.5 5.75v5a2.75 2.75 0 0 0 2.75 2.75h5A2.75 2.75 0 0 0 13 10.75v-2M12 2.6a1.2 1.2 0 0 1 1.7 1.7l-3.4 3.4c-.3.3-.6.45-1 .5L8 8.3l.1-1.3c.05-.4.2-.7.5-1z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CONTRAST: Icon = Icon {
    name: "Contrast",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static COPY: Icon = Icon {
    name: "Copy",
    view: 16.0,
    body: r#"<path d="M7.75 5.5h3.5a2.25 2.25 0 0 1 2.25 2.25v3.5a2.25 2.25 0 0 1 -2.25 2.25h-3.5a2.25 2.25 0 0 1 -2.25 -2.25v-3.5a2.25 2.25 0 0 1 2.25 -2.25zM10.45 3.65a2.25 2.25 0 0 0-1.95-1.15H4.75A2.25 2.25 0 0 0 2.5 4.75V8.5c0 .85.46 1.57 1.15 1.95" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static CORNER_DOWN_RIGHT: Icon = Icon {
    name: "CornerDownRight",
    view: 16.0,
    body: r#"<path d="M3.5 3v3.5A2.5 2.5 0 0 0 6 9h6.5M9.75 6.25 12.5 9l-2.75 2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static DIFF: Icon = Icon {
    name: "Diff",
    view: 16.0,
    body: r#"<path d="M5.5 2.5h5a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3h-5a3 3 0 0 1 -3 -3v-5a3 3 0 0 1 3 -3zM8 4.75v3.5M6.25 6.5h3.5M6.25 10.5h3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static DOWNLOAD: Icon = Icon {
    name: "Download",
    view: 16.0,
    body: r#"<path d="M8 2.5v7.25M5 6.75l3 3 3-3M2.75 10.5v.25a2.5 2.5 0 0 0 2.5 2.5h5.5a2.5 2.5 0 0 0 2.5-2.5v-.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static DRIVE: Icon = Icon {
    name: "Drive",
    view: 16.0,
    body: r#"<path d="M2.25 9.25a2 2 0 0 1 2-2h7.5a2 2 0 0 1 2 2V11a2 2 0 0 1-2 2h-7.5a2 2 0 0 1-2-2zM2.5 8.3 4 4.5A2.25 2.25 0 0 1 6.1 3h3.8A2.25 2.25 0 0 1 12 4.5l1.5 3.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M10.15 10.1a.85 .85 0 1 0 1.7 0a.85 .85 0 1 0 -1.7 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static EXTERNAL_LINK: Icon = Icon {
    name: "ExternalLink",
    view: 16.0,
    body: r#"<path d="M7 3H5.25A2.75 2.75 0 0 0 2.5 5.75v5a2.75 2.75 0 0 0 2.75 2.75h5A2.75 2.75 0 0 0 13 10.75V9M9.75 2.5h3.75v3.75M13.5 2.5 8 8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static EYE: Icon = Icon {
    name: "Eye",
    view: 16.0,
    body: r#"<path d="M1.9 8.6a1.2 1.2 0 0 1 0-1.2C3.1 5.2 5.3 3.5 8 3.5s4.9 1.7 6.1 3.9a1.2 1.2 0 0 1 0 1.2c-1.2 2.2-3.4 3.9-6.1 3.9S3.1 10.8 1.9 8.6zM6.1 8a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static EYE_OFF: Icon = Icon {
    name: "EyeOff",
    view: 16.0,
    body: r#"<path d="M2 6.25c1.3 2.1 3.5 3.4 6 3.4s4.7-1.3 6-3.4M8 9.65v2.6M4.5 8.8l-1.25 2.1M11.5 8.8l1.25 2.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static FILE: Icon = Icon {
    name: "File",
    view: 16.0,
    body: r#"<path d="M9 2.25H6a2.5 2.5 0 0 0-2.5 2.5v6.5a2.5 2.5 0 0 0 2.5 2.5h4a2.5 2.5 0 0 0 2.5-2.5v-5.5zv2a1.5 1.5 0 0 0 1.5 1.5h2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static FILE_TEXT: Icon = Icon {
    name: "FileText",
    view: 16.0,
    body: r#"<path d="M9 2.25H6a2.5 2.5 0 0 0-2.5 2.5v6.5a2.5 2.5 0 0 0 2.5 2.5h4a2.5 2.5 0 0 0 2.5-2.5v-5.5zv2a1.5 1.5 0 0 0 1.5 1.5h2M6 8.5h4M6 11h2.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static FILES: Icon = Icon {
    name: "Files",
    view: 16.0,
    body: r#"<path d="M10.6 2.25H8a2 2 0 0 0-2 2V9a2 2 0 0 0 2 2h3.5a2 2 0 0 0 2-2V5.15zv1.4a1.5 1.5 0 0 0 1.5 1.5h1.4M3 5.5v5.75a2.5 2.5 0 0 0 2.5 2.5h4.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static FOLDER: Icon = Icon {
    name: "Folder",
    view: 16.0,
    body: r#"<path d="M2.25 5A2.25 2.25 0 0 1 4.5 2.75h1.6c.5 0 1 .2 1.35.55l.9.9c.2.2.45.3.7.3h2.45a2.25 2.25 0 0 1 2.25 2.25V11a2.25 2.25 0 0 1-2.25 2.25h-7A2.25 2.25 0 0 1 2.25 11z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_BRANCH: Icon = Icon {
    name: "GitBranch",
    view: 16.0,
    body: r#"<path d="M4 2.75v7.5M12 5.75A6.25 6.25 0 0 1 5.75 12M2.25 12a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM10.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_BRANCH_PLUS: Icon = Icon {
    name: "GitBranchPlus",
    view: 16.0,
    body: r#"<path d="M4 2.75v7.5A6.25 6.25 0 0 1 10.25 4M12 9.75v4M10 11.75h4M2.25 12a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM10.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_COMMIT: Icon = Icon {
    name: "GitCommit",
    view: 16.0,
    body: r#"<path d="M5.5 8a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0zM1.75 8H5.5M10.5 8h3.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_FORK: Icon = Icon {
    name: "GitFork",
    view: 16.0,
    body: r#"<path d="M2.5 3.75a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0zM10.5 3.75a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0zM6.5 12.25a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0zM4 5.25V6a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-.75M8 8v2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_MERGE: Icon = Icon {
    name: "GitMerge",
    view: 16.0,
    body: r#"<path d="M2.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4 5.75v7.5M10.25 10.25a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4 5.75c0 2.75 2.25 4.5 6.25 4.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_PULL_REQUEST: Icon = Icon {
    name: "GitPullRequest",
    view: 16.0,
    body: r#"<path d="M2.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4 5.75v7.5M10.25 12a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM12 10.25V6.5A2.5 2.5 0 0 0 9.5 4H7.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_PULL_REQUEST_CLOSED: Icon = Icon {
    name: "GitPullRequestClosed",
    view: 16.0,
    body: r#"<path d="M2.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4 5.75v7.5M10.25 12a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM12 10.25V7.75M10.5 2.5l3 3M13.5 2.5l-3 3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GIT_PULL_REQUEST_DRAFT: Icon = Icon {
    name: "GitPullRequestDraft",
    view: 16.0,
    body: r#"<path d="M2.25 4a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4 5.75v7.5M10.25 12a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M11.2 7.5a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0zM11.2 4a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static GIT_HUB: Icon = Icon {
    name: "GitHub",
    view: 16.0,
    body: r#"<path d="M6.25 13.75v-2.1c0-.7.2-1.15.6-1.55C4.9 9.9 3.5 8.95 3.5 6.6c0-.8.25-1.5.75-2.05-.2-.65-.15-1.3.1-1.95.75 0 1.4.35 2 .8a6.6 6.6 0 0 1 3.3 0c.6-.45 1.25-.8 2-.8.25.65.3 1.3.1 1.95.5.55.75 1.25.75 2.05 0 2.35-1.4 3.3-3.35 3.5.4.4.6.85.6 1.55v2.1M6.25 12.25c-1.9.5-2.4-.9-3.75-1.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static GLOBE: Icon = Icon {
    name: "Globe",
    view: 16.0,
    body: r#"<path d="M2.25 8a5.75 5.75 0 1 0 11.5 0a5.75 5.75 0 1 0 -11.5 0zM2.25 8h11.5M8 2.25c1.6 1.55 2.4 3.5 2.4 5.75S9.6 12.2 8 13.75M8 2.25C6.4 3.8 5.6 5.75 5.6 8s.8 4.2 2.4 5.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static HISTORY: Icon = Icon {
    name: "History",
    view: 16.0,
    body: r#"<path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.1L2.5 5.5V2.75M2.5 5.5h2.75M8 5.25V8l1.9 1.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static KEY: Icon = Icon {
    name: "Key",
    view: 16.0,
    body: r#"<path d="M7.3 5.6a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0 -6.2 0zM8.2 7.8l-5.45 5.45M4.9 11.1l1.75 1.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static LIGHTBULB: Icon = Icon {
    name: "Lightbulb",
    view: 16.0,
    body: r#"<path d="M6 11.25V11c0-.85-.5-1.5-1.1-2.1a4.25 4.25 0 1 1 6.2 0C10.5 9.5 10 10.15 10 11v.25zM6.75 13.75h2.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static LIST: Icon = Icon {
    name: "List",
    view: 16.0,
    body: r#"<path d="M6.25 4h7.25M6.25 8h7.25M6.25 12h7.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M2.3 4a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0zM2.3 8a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0zM2.3 12a.8 .8 0 1 0 1.6 0a.8 .8 0 1 0 -1.6 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static LIST_END: Icon = Icon {
    name: "ListEnd",
    view: 16.0,
    body: r#"<path d="M3 3.75h10M3 7.5h5.5M13 7v2a2.5 2.5 0 0 1-2.5 2.5H6.5M8.75 9.25 6.5 11.5l2.25 2.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static LOADER: Icon = Icon {
    name: "Loader",
    view: 16.0,
    body: r#"<path d="M13.75 8A5.75 5.75 0 1 1 8 2.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static LOCK: Icon = Icon {
    name: "Lock",
    view: 16.0,
    body: r#"<path d="M5.25 7h5.5a2.25 2.25 0 0 1 2.25 2.25v2a2.25 2.25 0 0 1 -2.25 2.25h-5.5a2.25 2.25 0 0 1 -2.25 -2.25v-2a2.25 2.25 0 0 1 2.25 -2.25zM5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static LOG_OUT: Icon = Icon {
    name: "LogOut",
    view: 16.0,
    body: r#"<path d="M6.5 2.75H5a2.5 2.5 0 0 0-2.5 2.5v5.5a2.5 2.5 0 0 0 2.5 2.5h1.5M10.5 5l3 3-3 3M13.5 8h-7" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MAIL: Icon = Icon {
    name: "Mail",
    view: 16.0,
    body: r#"<path d="M4.5 3.25h7a2.5 2.5 0 0 1 2.5 2.5v4.5a2.5 2.5 0 0 1 -2.5 2.5h-7a2.5 2.5 0 0 1 -2.5 -2.5v-4.5a2.5 2.5 0 0 1 2.5 -2.5zM2.6 5.4l4.1 3a2.2 2.2 0 0 0 2.6 0l4.1-3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MAXIMIZE: Icon = Icon {
    name: "Maximize",
    view: 16.0,
    body: r#"<path d="M9.5 2.75h3.75V6.5M13.25 2.75 9.5 6.5M6.5 13.25H2.75V9.5M2.75 13.25 6.5 9.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MINIMIZE: Icon = Icon {
    name: "Minimize",
    view: 16.0,
    body: r#"<path d="M9.75 2.5v3.75h3.75M9.75 6.25l3.5-3.5M6.25 13.5V9.75H2.5M6.25 9.75l-3.5 3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MINUS: Icon = Icon {
    name: "Minus",
    view: 16.0,
    body: r#"<path d="M3 8h10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MONITOR: Icon = Icon {
    name: "Monitor",
    view: 16.0,
    body: r#"<path d="M4.25 2.75h7.5a2.25 2.25 0 0 1 2.25 2.25v3.75a2.25 2.25 0 0 1 -2.25 2.25h-7.5a2.25 2.25 0 0 1 -2.25 -2.25v-3.75a2.25 2.25 0 0 1 2.25 -2.25zM8 11v2.5M5.5 13.5h5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MOON: Icon = Icon {
    name: "Moon",
    view: 16.0,
    body: r#"<path d="M13.5 9.2A5.75 5.75 0 1 1 6.8 2.5a5 5 0 0 0 6.7 6.7z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static MORE_HORIZONTAL: Icon = Icon {
    name: "MoreHorizontal",
    view: 16.0,
    body: r#"<path d="M2.5 8a1 1 0 1 0 2 0a1 1 0 1 0 -2 0zM7 8a1 1 0 1 0 2 0a1 1 0 1 0 -2 0zM11.5 8a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static NETWORK: Icon = Icon {
    name: "Network",
    view: 16.0,
    body: r#"<path d="M7.25 2.25h1.5a1.25 1.25 0 0 1 1.25 1.25v1a1.25 1.25 0 0 1 -1.25 1.25h-1.5a1.25 1.25 0 0 1 -1.25 -1.25v-1a1.25 1.25 0 0 1 1.25 -1.25zM3.25 10.25h1.5a1.25 1.25 0 0 1 1.25 1.25v1a1.25 1.25 0 0 1 -1.25 1.25h-1.5a1.25 1.25 0 0 1 -1.25 -1.25v-1a1.25 1.25 0 0 1 1.25 -1.25zM11.25 10.25h1.5a1.25 1.25 0 0 1 1.25 1.25v1a1.25 1.25 0 0 1 -1.25 1.25h-1.5a1.25 1.25 0 0 1 -1.25 -1.25v-1a1.25 1.25 0 0 1 1.25 -1.25zM8 5.75V8M4 10.25V9.5A1.5 1.5 0 0 1 5.5 8h5A1.5 1.5 0 0 1 12 9.5v.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static PANEL_LEFT: Icon = Icon {
    name: "PanelLeft",
    view: 16.0,
    body: r#"<path d="M4.75 2.5h6.5a3.25 3.25 0 0 1 3.25 3.25v4.5a3.25 3.25 0 0 1 -3.25 3.25h-6.5a3.25 3.25 0 0 1 -3.25 -3.25v-4.5a3.25 3.25 0 0 1 3.25 -3.25zM6.5 3.75h4.75a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2H6.5a.5.5 0 0 1-.5-.5v-7.5a.5.5 0 0 1 .5-.5z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static PANEL_RIGHT: Icon = Icon {
    name: "PanelRight",
    view: 16.0,
    body: r#"<path d="M4.75 2.5h6.5a3.25 3.25 0 0 1 3.25 3.25v4.5a3.25 3.25 0 0 1 -3.25 3.25h-6.5a3.25 3.25 0 0 1 -3.25 -3.25v-4.5a3.25 3.25 0 0 1 3.25 -3.25zM9.5 3.75H4.75a2 2 0 0 0-2 2v4.5a2 2 0 0 0 2 2H9.5a.5.5 0 0 0 .5-.5v-7.5a.5.5 0 0 0-.5-.5z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static PENCIL: Icon = Icon {
    name: "Pencil",
    view: 16.0,
    body: r#"<path d="M10.75 2.9a1.66 1.66 0 0 1 2.35 2.35l-7.2 7.2c-.25.25-.55.42-.9.5l-2.3.35.35-2.3c.08-.35.25-.65.5-.9z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static PICTURE: Icon = Icon {
    name: "Picture",
    view: 16.0,
    body: r#"<path d="M5 2.75h6a2.75 2.75 0 0 1 2.75 2.75v5a2.75 2.75 0 0 1 -2.75 2.75h-6a2.75 2.75 0 0 1 -2.75 -2.75v-5a2.75 2.75 0 0 1 2.75 -2.75zM3.9 12.75l4.9-4.9a1.5 1.5 0 0 1 2.1 0l2.85 2.85" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M4.75 6.1a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static PICTURE_PLUS: Icon = Icon {
    name: "PicturePlus",
    view: 16.0,
    body: r#"<path d="M8.25 2.75H5A2.75 2.75 0 0 0 2.25 5.5v5A2.75 2.75 0 0 0 5 13.25h6a2.75 2.75 0 0 0 2.75-2.75V8M3.9 12.75l4.4-4.4a1.5 1.5 0 0 1 2.1 0l3.2 3.2M12 1.75v4M10 3.75h4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M4.6 6.1a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static PIN: Icon = Icon {
    name: "Pin",
    view: 16.0,
    body: r#"<path d="M6 2.5h4M6.5 2.5v3.9L4.4 8.5a.9.9 0 0 0-.25.62V10h7.7v-.88a.9.9 0 0 0-.25-.62L9.5 6.4V2.5M8 10v3.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static PIN_OFF: Icon = Icon {
    name: "PinOff",
    view: 16.0,
    body: r#"<path d="M6 2.5h4M9.5 2.5v3.9l2.1 2.1c.16.16.25.39.25.62M6.5 6.4 4.4 8.5a.9.9 0 0 0-.25.62V10H10M8 10v3.75M2.75 2.75l10.5 10.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static PLANE: Icon = Icon {
    name: "Plane",
    view: 16.0,
    body: r#"<path d="M12.6 2.5 2.95 5.7a.75.75 0 0 0-.06 1.4l3.9 1.72c.17.07.3.2.38.38l1.73 3.9a.75.75 0 0 0 1.4-.05l3.2-9.6a.75.75 0 0 0-.9-.95zM6.95 9.05 9.5 6.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static PLAY: Icon = Icon {
    name: "Play",
    view: 16.0,
    body: r#"<path d="M5 4.1v7.8c0 .75.8 1.2 1.45.8l6.2-3.9a.95.95 0 0 0 0-1.6l-6.2-3.9C5.8 2.9 5 3.35 5 4.1z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static PLUS: Icon = Icon {
    name: "Plus",
    view: 16.0,
    body: r#"<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static QUOTE: Icon = Icon {
    name: "Quote",
    view: 16.0,
    body: r#"<path d="M6.25 4C4.25 4.4 3 5.8 3 8v1.75A1.75 1.75 0 1 0 4.75 8H3M13 4c-2 .4-3.25 1.8-3.25 4v1.75A1.75 1.75 0 1 0 11.5 8H9.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static REFRESH: Icon = Icon {
    name: "Refresh",
    view: 16.0,
    body: r#"<path d="M2.6 7.25A5.45 5.45 0 0 1 12.2 4.5l1.3 1.25V3M13.5 5.75h-2.75M13.4 8.75a5.45 5.45 0 0 1-9.6 2.75l-1.3-1.25V13M2.5 10.25h2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ROTATE_LEFT: Icon = Icon {
    name: "RotateLeft",
    view: 16.0,
    body: r#"<path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.1L2.5 5.5V2.75M2.5 5.5h2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ROTATE_RIGHT: Icon = Icon {
    name: "RotateRight",
    view: 16.0,
    body: r#"<path d="M13.5 8a5.5 5.5 0 1 1-1.8-4.1l1.8 1.6V2.75M13.5 5.5h-2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static ROWS: Icon = Icon {
    name: "Rows",
    view: 16.0,
    body: r#"<path d="M5.5 2.5h5a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3h-5a3 3 0 0 1 -3 -3v-5a3 3 0 0 1 3 -3zM2.5 8h11" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SAILBOAT: Icon = Icon {
    name: "Sailboat",
    view: 16.0,
    body: r#"<path d="M7.25 2.25v7.5H2.9zM9.5 4.75v5h3.6zM2.25 12h11.5l-.7.9a1.6 1.6 0 0 1-1.3.6h-7.5a1.6 1.6 0 0 1-1.3-.6z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SEARCH: Icon = Icon {
    name: "Search",
    view: 16.0,
    body: r#"<path d="M2.5 7a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0 -9 0zM10.2 10.2l3.3 3.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SETTINGS: Icon = Icon {
    name: "Settings",
    view: 16.0,
    body: r#"<path d="M8 2C9.5 2 9.47 3.65 10.25 4.1C11.03 4.55 12.45 3.7 13.2 5C13.95 6.3 12.5 7.1 12.5 8C12.5 8.9 13.95 9.7 13.2 11C12.45 12.3 11.03 11.45 10.25 11.9C9.47 12.35 9.5 14 8 14C6.5 14 6.53 12.35 5.75 11.9C4.97 11.45 3.55 12.3 2.8 11C2.05 9.7 3.5 8.9 3.5 8C3.5 7.1 2.05 6.3 2.8 5C3.55 3.7 4.97 4.55 5.75 4.1C6.53 3.65 6.5 2 8 2zM6.15 8a1.85 1.85 0 1 0 3.7 0a1.85 1.85 0 1 0 -3.7 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SLIDERS: Icon = Icon {
    name: "Sliders",
    view: 16.0,
    body: r#"<path d="M2.5 5h5.25M11.25 5h2.25M2.5 11h2.25M8.25 11h5.25M7.75 5a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0zM4.75 11a1.75 1.75 0 1 0 3.5 0a1.75 1.75 0 1 0 -3.5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SPARKLE: Icon = Icon {
    name: "Sparkle",
    view: 16.0,
    body: r#"<path d="M8 2.25c.45 3.5 2.25 5.3 5.75 5.75C10.25 8.45 8.45 10.25 8 13.75 7.55 10.25 5.75 8.45 2.25 8 5.75 7.55 7.55 5.75 8 2.25z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static SPLIT: Icon = Icon {
    name: "Split",
    view: 16.0,
    body: r#"<path d="M2.75 5.75v-3h3M10.25 2.75h3v3M2.75 2.75 7.1 7.1c.58.58.9 1.35.9 2.15v4.25M13.25 2.75 9.75 6.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static STAR: Icon = Icon {
    name: "Star",
    view: 16.0,
    body: r#"<path d="M7.65 3.09Q8 2.35 8.35 3.09L9.53 5.62Q9.73 6.06 10.22 6.12L12.99 6.46Q13.8 6.56 13.2 7.12L11.17 9.03Q10.81 9.36 10.9 9.84L11.43 12.58Q11.59 13.39 10.87 12.99L8.43 11.64Q8 11.4 7.57 11.64L5.13 12.99Q4.41 13.39 4.57 12.58L5.1 9.84Q5.19 9.36 4.83 9.03L2.8 7.12Q2.2 6.56 3.01 6.46L5.78 6.12Q6.27 6.06 6.47 5.62z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static STOP: Icon = Icon {
    name: "Stop",
    view: 16.0,
    body: r#"<path d="M6 4h4a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-4a2 2 0 0 1 -2 -2v-4a2 2 0 0 1 2 -2z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static SUN: Icon = Icon {
    name: "Sun",
    view: 16.0,
    body: r#"<path d="M5.25 8a2.75 2.75 0 1 0 5.5 0a2.75 2.75 0 1 0 -5.5 0zM8 1.75v1M8 13.25v1M1.75 8h1M13.25 8h1M3.6 3.6l.7.7M11.7 11.7l.7.7M3.6 12.4l.7-.7M11.7 4.3l.7-.7" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static TAG: Icon = Icon {
    name: "Tag",
    view: 16.0,
    body: r#"<path d="M2.75 4.5A1.75 1.75 0 0 1 4.5 2.75h3.2c.5 0 .96.2 1.3.53l4.2 4.2a1.8 1.8 0 0 1 0 2.55l-3.2 3.2a1.8 1.8 0 0 1-2.55 0l-4.2-4.2a1.8 1.8 0 0 1-.5-1.33z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M4.9 5.75a.85 .85 0 1 0 1.7 0a.85 .85 0 1 0 -1.7 0z" fill="currentColor" fill-rule="evenodd"/>"#,
};
pub static TERMINAL: Icon = Icon {
    name: "Terminal",
    view: 16.0,
    body: r#"<path d="M3 4.25 6.75 8 3 11.75M8.5 12h4.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static TEXT_SEARCH: Icon = Icon {
    name: "TextSearch",
    view: 16.0,
    body: r#"<path d="M2.75 4h10.5M2.75 8H6M2.75 12H6M12.1 11.6l1.65 1.65M7.85 9.85a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static TEXT_WRAP: Icon = Icon {
    name: "TextWrap",
    view: 16.0,
    body: r#"<path d="M2.75 3.5h10.5M2.75 7.5H11A2.25 2.25 0 0 1 11 12H8M9.75 10.25 8 12l1.75 1.75M2.75 12H5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static TRASH: Icon = Icon {
    name: "Trash",
    view: 16.0,
    body: r#"<path d="M2.75 4.25h10.5M6 4.25V3.5a1.25 1.25 0 0 1 1.25-1.25h1.5A1.25 1.25 0 0 1 10 3.5v.75M4 4.25l.5 7.2a2.25 2.25 0 0 0 2.25 2.1h2.5a2.25 2.25 0 0 0 2.25-2.1l.5-7.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static UNDO: Icon = Icon {
    name: "Undo",
    view: 16.0,
    body: r#"<path d="M5.75 3l-3 3 3 3M2.75 6H9.5a3.5 3.5 0 0 1 0 7h-3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static UPLOAD: Icon = Icon {
    name: "Upload",
    view: 16.0,
    body: r#"<path d="M8 9.75V2.5M5 5.5l3-3 3 3M2.75 10.5v.25a2.5 2.5 0 0 0 2.5 2.5h5.5a2.5 2.5 0 0 0 2.5-2.5v-.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static USERS: Icon = Icon {
    name: "Users",
    view: 16.0,
    body: r#"<path d="M3.75 5.5a2.25 2.25 0 1 0 4.5 0a2.25 2.25 0 1 0 -4.5 0zM2 13c.2-2.2 1.8-3.75 4-3.75S9.8 10.8 10 13M10.4 3.4a2.2 2.2 0 0 1 0 4.2M12 9.6c1.15.6 1.85 1.8 2 3.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static WRENCH: Icon = Icon {
    name: "Wrench",
    view: 16.0,
    body: r#"<path d="M13.2 4.9a3.6 3.6 0 0 1-4.9 4.6l-3.1 3.1a1.3 1.3 0 0 1-1.8-1.8l3.1-3.1a3.6 3.6 0 0 1 4.6-4.9l-2 2 .25 1.85 1.85.25z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
pub static X: Icon = Icon {
    name: "X",
    view: 16.0,
    body: r#"<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
