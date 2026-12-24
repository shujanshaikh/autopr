use serde_json::Value;

const LOCAL_ID: &str = "local_";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Place {
    #[default]
    Boat,
    Computer,
}

impl Place {
    pub const ALL: [Place; 2] = [Place::Boat, Place::Computer];

    pub fn of(id: &str) -> Place {
        if id.starts_with(LOCAL_ID) { Place::Computer } else { Place::Boat }
    }

    pub fn of_args(args: &Value) -> Place {
        let named = ["threadId", "projectId"].into_iter().find_map(|key| args[key].as_str());
        named.map_or(Place::Boat, Place::of)
    }

    pub fn of_path(path: &str) -> Place {
        path.split_once("/thread/").map_or(Place::Boat, |(_, thread)| Place::of(thread))
    }

    pub fn id(self) -> &'static str {
        match self {
            Place::Boat => "boat",
            Place::Computer => "computer",
        }
    }

    pub fn read(value: &str) -> Option<Place> {
        Place::ALL.into_iter().find(|place| place.id() == value)
    }

    pub fn label(self) -> &'static str {
        match self {
            Place::Boat => "Boat",
            Place::Computer => "This computer",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Permission {
    #[default]
    Ask,
    Edits,
    Full,
}

impl Permission {
    pub const ALL: [Permission; 3] = [Permission::Ask, Permission::Edits, Permission::Full];

    pub fn id(self) -> &'static str {
        match self {
            Permission::Ask => "ask",
            Permission::Edits => "edits",
            Permission::Full => "full",
        }
    }

    pub fn read(value: &str) -> Option<Permission> {
        Permission::ALL.into_iter().find(|mode| mode.id() == value)
    }

    pub fn label(self) -> &'static str {
        match self {
            Permission::Ask => "Ask first",
            Permission::Edits => "Allow edits",
            Permission::Full => "Full access",
        }
    }

    pub fn detail(self) -> &'static str {
        match self {
            Permission::Ask => "Asks before it changes a file or runs a command",
            Permission::Edits => "Edits files in the folder, asks before it runs commands",
            Permission::Full => "Never asks. It can do anything you can do on this computer",
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn finds_where_a_request_belongs() {
        assert_eq!(Place::of_args(&json!({ "threadId": "local_1", "pinned": true })), Place::Computer);
        assert_eq!(Place::of_args(&json!({ "projectId": "local_1" })), Place::Computer);
        assert_eq!(Place::of_args(&json!({ "threadId": "k57local_" })), Place::Boat);
        assert_eq!(Place::of_args(&json!({})), Place::Boat);
        assert_eq!(Place::of_path("/api/project/local_p/thread/local_t/agent"), Place::Computer);
        assert_eq!(Place::of_path("/api/project/p/thread/t?gitStatus=1"), Place::Boat);
        assert_eq!(Place::of_path("/api/harness/status"), Place::Boat);
    }
}
