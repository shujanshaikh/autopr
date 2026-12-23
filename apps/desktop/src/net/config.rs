use reqwest::Url;

pub const REDIRECT_URI: &str = "autopr://auth/callback";
pub const URL_SCHEME: &str = "autopr";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Config {
    pub convex_url: String,
    pub web_url: String,
}

fn setting(name: &str, built_in: Option<&str>) -> String {
    std::env::var(name).ok().or_else(|| built_in.map(str::to_owned)).unwrap_or_default().trim().trim_end_matches('/').to_owned()
}

fn is_private_transport(value: &str) -> bool {
    let Ok(url) = Url::parse(value) else { return false };
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    url.scheme() == "https" || (url.scheme() == "http" && local)
}

impl Config {
    pub fn load() -> Result<Config, String> {
        Config::from_values(setting("AUTOPR_CONVEX_URL", option_env!("AUTOPR_CONVEX_URL")), setting("AUTOPR_WEB_URL", option_env!("AUTOPR_WEB_URL")))
    }

    pub fn from_values(convex_url: String, web_url: String) -> Result<Config, String> {
        for (name, value) in [("AUTOPR_CONVEX_URL", &convex_url), ("AUTOPR_WEB_URL", &web_url)] {
            if value.is_empty() {
                return Err(format!("{name} is missing. Set it when you build or start the app."));
            }
            if !is_private_transport(value) {
                return Err(format!("{name} must be an https address."));
            }
        }
        Ok(Config { convex_url, web_url })
    }

    pub fn web(&self, path: &str) -> String {
        format!("{}{path}", self.web_url)
    }

    pub fn browser_flow(&self, path: &str) -> String {
        let mut url = Url::parse(&self.web("/api/auth/sign-in")).expect("the web address was checked when it loaded");
        url.query_pairs_mut().append_pair("returnTo", path);
        url.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_plain_http_outside_this_machine() {
        let load = |web: &str| Config::from_values("https://a.convex.cloud".into(), web.into());
        assert!(load("http://example.com").is_err());
        assert!(load("").is_err());
        assert!(load("http://localhost:3000").is_ok());
        assert!(load("https://example.com").is_ok());
    }

    #[test]
    fn browser_flows_sign_in_first() {
        let config = Config::from_values("https://a.convex.cloud".into(), "https://example.com".into()).unwrap();
        assert_eq!(config.browser_flow("/api/github/authorize"), "https://example.com/api/auth/sign-in?returnTo=%2Fapi%2Fgithub%2Fauthorize");
    }
}
