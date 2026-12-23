use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Anthropic,
    Openai,
}

impl Provider {
    pub const ALL: [Provider; 2] = [Provider::Anthropic, Provider::Openai];

    pub fn id(self) -> &'static str {
        match self {
            Provider::Anthropic => "anthropic",
            Provider::Openai => "openai",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Provider::Anthropic => "Anthropic",
            Provider::Openai => "OpenAI",
        }
    }

    pub fn read(value: &str) -> Option<Provider> {
        Provider::ALL.into_iter().find(|provider| provider.id() == value)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ModelOption {
    pub provider: Provider,
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub is_default: bool,
}

impl ModelOption {
    pub fn key(&self) -> String {
        format!("{}:{}", self.provider.id(), self.id)
    }

    pub fn effort(&self, requested: Option<&str>) -> Option<String> {
        requested.filter(|effort| self.efforts.iter().any(|known| known == effort)).map(str::to_owned).or_else(|| self.default_effort.clone())
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Harness {
    pub options: Vec<ModelOption>,
    pub key_hints: Vec<(Provider, String)>,
    pub chatgpt: bool,
}

impl Harness {
    pub fn read(value: &Value) -> Harness {
        let key_hints: Vec<_> = Provider::ALL
            .into_iter()
            .filter_map(|provider| Some((provider, value["keys"][provider.id()].as_object()?.get("hint")?.as_str()?.to_owned())))
            .collect();
        let chatgpt = value["chatgpt"] == "connected";
        let mut options = Vec::new();
        for provider in Provider::ALL {
            let connected = key_hints.iter().any(|(known, _)| *known == provider) || (provider == Provider::Openai && chatgpt);
            if !connected {
                continue;
            }
            let entry = &value["catalog"][provider.id()];
            let default = entry["defaultModel"].as_str();
            for model in entry["models"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                let Some(id) = model["id"].as_str() else { continue };
                let efforts = model["reasoningEfforts"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                options.push(ModelOption {
                    provider,
                    id: id.into(),
                    label: model["label"].as_str().unwrap_or(id).into(),
                    efforts: efforts.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                    default_effort: model["defaultReasoningEffort"].as_str().map(str::to_owned),
                    is_default: default == Some(id),
                });
            }
        }
        Harness { options, key_hints, chatgpt }
    }

    pub fn is_connected(&self) -> bool {
        !self.key_hints.is_empty() || self.chatgpt
    }

    pub fn select(&self, provider: Option<Provider>, model: Option<&str>) -> Option<&ModelOption> {
        let preferred = |provider: Option<Provider>| {
            let mut candidates = self.options.iter().filter(|option| provider.is_none_or(|provider| option.provider == provider));
            let first = candidates.next()?;
            if first.is_default { Some(first) } else { Some(candidates.find(|option| option.is_default).unwrap_or(first)) }
        };
        self.options
            .iter()
            .find(|option| Some(option.provider) == provider && Some(option.id.as_str()) == model)
            .or_else(|| provider.and_then(|provider| preferred(Some(provider))))
            .or_else(|| preferred(None))
    }
}

pub fn effort_label(effort: &str) -> String {
    if effort == "xhigh" {
        return "Extra high".into();
    }
    let mut chars = effort.chars();
    chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn harness(keys: Value) -> Harness {
        let model = |id: &str| json!({ "id": id, "label": id, "reasoningEfforts": ["low", "high"], "defaultReasoningEffort": "low" });
        Harness::read(&json!({
            "keys": keys,
            "catalog": {
                "anthropic": { "defaultModel": "b", "models": [model("a"), model("b")] },
                "openai": { "models": [model("c")] }
            }
        }))
    }

    #[test]
    fn offers_only_connected_providers() {
        let one = harness(json!({ "openai": { "hint": "sk-1" } }));
        assert_eq!(one.options.iter().map(|option| option.id.as_str()).collect::<Vec<_>>(), ["c"]);
        assert!(!harness(json!({})).is_connected());
    }

    #[test]
    fn falls_back_to_the_provider_default_then_any_default() {
        let both = harness(json!({ "openai": { "hint": "1" }, "anthropic": { "hint": "2" } }));
        let pick = |provider, model| both.select(provider, model).map(|option| option.id.clone());
        assert_eq!(pick(Some(Provider::Anthropic), Some("a")).as_deref(), Some("a"));
        assert_eq!(pick(Some(Provider::Anthropic), Some("gone")).as_deref(), Some("b"));
        assert_eq!(pick(Some(Provider::Openai), None).as_deref(), Some("c"));
        assert_eq!(pick(None, None).as_deref(), Some("b"));
    }

    #[test]
    fn keeps_a_supported_effort_only() {
        let both = harness(json!({ "anthropic": { "hint": "2" } }));
        assert_eq!(both.options[0].effort(Some("high")).as_deref(), Some("high"));
        assert_eq!(both.options[0].effort(Some("max")).as_deref(), Some("low"));
        assert_eq!(effort_label("xhigh"), "Extra high");
    }
}
