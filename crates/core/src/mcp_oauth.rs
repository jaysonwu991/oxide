//! OAuth 2.0 (authorization code + PKCE) support for remote MCP servers.
//!
//! Remote MCP servers can require the client to obtain a bearer token before
//! calling `tools/*`. This module discovers the authorization
//! server, runs the browser-based authorization-code flow with PKCE, stores the
//! resulting token under the Oxide config dir, and refreshes it as needed.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use crate::ecosystem::McpOAuth;

const AUTHORIZE_TIMEOUT: Duration = Duration::from_secs(300);
const REFRESH_MARGIN: u64 = 60;

/// A persisted OAuth token plus the endpoints needed to refresh it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoredAuth {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_type: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub refresh_at: Option<u64>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub token_endpoint: Option<String>,
    #[serde(default)]
    pub resource_url: Option<String>,
}

#[derive(Debug, Clone)]
struct Metadata {
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    resource_scopes_supported: Vec<String>,
    offline_access_supported: bool,
}

/// Shared OAuth state for one remote server. Cheap to clone via `Arc`.
pub struct OAuthState {
    name: String,
    config: McpOAuth,
    resource_url: String,
    client: reqwest::Client,
    auth: Mutex<Option<StoredAuth>>,
    refresh_lock: Mutex<()>,
    token_file: Option<PathBuf>,
    metadata: Mutex<Option<Metadata>>,
    resource_metadata_url: Mutex<Option<String>>,
    challenge_scopes: Mutex<Vec<String>>,
}

impl OAuthState {
    pub fn new(name: &str, config: &McpOAuth, resource_url: &str) -> Self {
        let client = crate::network::client_builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| crate::network::client());
        let token_file = token_path(name, resource_url);
        Self {
            name: name.to_string(),
            config: config.clone(),
            resource_url: resource_url.to_string(),
            client,
            auth: Mutex::new(
                token_file
                    .as_deref()
                    .and_then(load_stored)
                    .filter(|auth| auth.resource_url.as_deref() == Some(resource_url)),
            ),
            refresh_lock: Mutex::new(()),
            token_file,
            metadata: Mutex::new(None),
            resource_metadata_url: Mutex::new(None),
            challenge_scopes: Mutex::new(Vec::new()),
        }
    }

    /// Records OAuth discovery hints from a 401 `WWW-Authenticate` challenge.
    pub async fn note_unauthorized(&self, headers: &reqwest::header::HeaderMap) {
        if let Some(auth) = self.auth.lock().await.as_mut() {
            auth.expires_at = Some(0);
        }
        let challenges = headers
            .get_all(reqwest::header::WWW_AUTHENTICATE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect::<Vec<_>>()
            .join(",");
        if let Some(url) = challenge_parameter(&challenges, "resource_metadata") {
            *self.resource_metadata_url.lock().await = Some(url);
            *self.metadata.lock().await = None;
        }
        if let Some(scope) = challenge_parameter(&challenges, "scope") {
            *self.challenge_scopes.lock().await =
                scope.split_whitespace().map(str::to_string).collect();
        }
    }

    /// Runs the interactive browser flow unless a usable token is already at
    /// hand, and is therefore only for a caller the user is waiting on — the
    /// `oxide mcp auth <name>` command. An agent run never calls this: it would
    /// open a browser and block a tool call on the loopback callback for up to
    /// `AUTHORIZE_TIMEOUT` while a front-end owns the screen. A run asks
    /// [`Self::access_token_if_available`] instead, which refreshes silently and
    /// otherwise reports that authorization is needed.
    pub async fn ensure_authorized(&self) -> Result<()> {
        let _guard = self.refresh_lock.lock().await;
        let _file = self.lock_tokens().await?;
        self.reload_for_refresh().await;
        if self.valid_token().await.is_some() || self.refresh_locked().await? {
            return Ok(());
        }
        let auth = self.authorize().await?;
        self.store(auth).await;
        Ok(())
    }

    /// Returns a stored token when available without starting an interactive flow.
    pub async fn access_token_if_available(&self) -> Option<String> {
        if let Some(token) = self.valid_token().await {
            return Some(token);
        }
        if self.auth.lock().await.is_none() {
            self.reload_for_refresh().await;
            if self.auth.lock().await.is_none() {
                return None;
            }
        }
        let _guard = self.refresh_lock.lock().await;
        let result = async {
            let _file = self.lock_tokens().await?;
            self.reload_for_refresh().await;
            if self.valid_token().await.is_none() {
                self.refresh_locked().await?;
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = result {
            crate::notice::warn(format!(
                "[mcp] OAuth refresh for `{}` failed: {error:#}",
                self.name
            ));
        }
        // A refresh failure need not interrupt work while the access token is
        // still valid. Tokens shorter than the refresh margin are usable too.
        self.auth
            .lock()
            .await
            .as_ref()
            .filter(|auth| auth.expires_at.is_none_or(|expiry| now() < expiry))
            .map(|auth| auth.access_token.clone())
    }

    async fn lock_tokens(&self) -> Result<std::fs::File> {
        let path = self
            .token_file
            .as_ref()
            .context("no OAuth config directory available")?;
        let parent = path.parent().context("no OAuth token directory")?;
        std::fs::create_dir_all(parent).context("creating OAuth token directory")?;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(path.with_extension("lock"))
            .context("opening OAuth token lock")?;
        // Poll a nonblocking OS lock so another process's browser login or
        // refresh cannot block a Tokio worker. Dropping the file unlocks it.
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                match file.try_lock() {
                    Ok(()) => return Ok(file),
                    Err(std::fs::TryLockError::WouldBlock) => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
                }
            }
        })
        .await
        .context("timed out waiting for another OAuth operation")?
    }

    /// Picks up an out-of-process login without reopening the browser or retrying the server.
    pub async fn reload_authorization(&self) -> bool {
        self.accept_authorization(self.token_file.as_deref().and_then(load_stored))
            .await
    }

    async fn reload_for_refresh(&self) {
        let Some(auth) = self
            .token_file
            .as_deref()
            .and_then(load_stored)
            .filter(|auth| auth.resource_url.as_deref() == Some(self.resource_url.as_str()))
        else {
            return;
        };
        let mut current = self.auth.lock().await;
        // Even an expired access token may carry a refresh token rotated by a
        // different process. Do not restore the same token rejected by a 401.
        if current.as_ref().is_none_or(|old| {
            old.access_token != auth.access_token || old.refresh_token != auth.refresh_token
        }) {
            *current = Some(auth);
        }
    }

    async fn accept_authorization(&self, auth: Option<StoredAuth>) -> bool {
        let Some(auth) = auth
            .filter(|auth| auth.resource_url.as_deref() == Some(self.resource_url.as_str()))
            .filter(|auth| !is_expired(auth))
        else {
            return false;
        };
        let mut current = self.auth.lock().await;
        if current.as_ref().is_some_and(|old| {
            old.access_token == auth.access_token && old.refresh_token == auth.refresh_token
        }) {
            return false;
        }
        *current = Some(auth);
        true
    }

    async fn valid_token(&self) -> Option<String> {
        let guard = self.auth.lock().await;
        guard
            .as_ref()
            .filter(|auth| !is_expired(auth))
            .map(|auth| auth.access_token.clone())
    }

    async fn store(&self, mut auth: StoredAuth) {
        auth.resource_url = Some(self.resource_url.clone());
        if let Err(err) = self
            .token_file
            .as_deref()
            .context("no config directory available")
            .and_then(|path| write_private(path, &serde_json::to_string_pretty(&auth)?))
        {
            crate::notice::warn(format!(
                "[mcp] failed to store OAuth token for `{}`: {err:#}",
                self.name
            ));
        }
        *self.auth.lock().await = Some(auth);
    }

    /// Drops the stored credentials after the provider permanently rejects
    /// them, so later status checks report `Needs Auth` instead of retrying a
    /// refresh token that can never work again.
    async fn clear(&self) {
        if let Some(path) = &self.token_file {
            let _ = std::fs::remove_file(path);
        }
        *self.auth.lock().await = None;
    }

    async fn refresh_locked(&self) -> Result<bool> {
        let (refresh_token, stored_client, stored_endpoint) = {
            let guard = self.auth.lock().await;
            match guard.as_ref() {
                Some(auth) => (
                    auth.refresh_token.clone(),
                    auth.client_id.clone(),
                    auth.token_endpoint.clone(),
                ),
                None => return Ok(false),
            }
        };
        let Some(refresh_token) = refresh_token else {
            return Ok(false);
        };
        let client_id = stored_client.or_else(|| self.config.client_id.clone());
        let Some(client_id) = client_id else {
            bail!("stored refresh token has no client ID");
        };
        let token_endpoint = match stored_endpoint {
            Some(endpoint) => endpoint,
            None => self.metadata().await?.token_endpoint,
        };

        let mut form = vec![
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", refresh_token.clone()),
            ("client_id", client_id.clone()),
            ("resource", self.resource_url.clone()),
        ];
        if let Some(secret) = &self.config.client_secret {
            form.push(("client_secret", secret.clone()));
        }
        let response = self
            .client
            .post(&token_endpoint)
            .form(&form)
            .send()
            .await
            .map_err(|error| error.without_url())
            .context("contacting OAuth token endpoint")?;
        let status = response.status();
        let value = response.json::<Value>().await.unwrap_or(Value::Null);
        let mut auth = match parse_token(&value, status) {
            Ok(auth) => auth,
            Err(error) => {
                if status.is_client_error() && refresh_token_rejected(&value) {
                    self.clear().await;
                    crate::notice::warn(format!(
                        "[mcp] OAuth credentials for `{}` were rejected; run `oxide mcp auth {}`",
                        self.name, self.name
                    ));
                    return Ok(false);
                }
                return Err(error);
            }
        };
        if auth.refresh_token.is_none() {
            auth.refresh_token = Some(refresh_token);
        }
        auth.client_id = Some(client_id);
        auth.token_endpoint = Some(token_endpoint);
        self.store(auth).await;
        Ok(true)
    }

    async fn authorize(&self) -> Result<StoredAuth> {
        let metadata = self.metadata().await?;
        let port = self.config.callback_port.unwrap_or(0);
        let listener = TcpListener::bind(("127.0.0.1", port))
            .await
            .with_context(|| format!("binding OAuth callback port {port}"))?;
        let bound_port = listener.local_addr()?.port();
        let redirect_uri = match &self.config.redirect_uri {
            Some(uri) => uri.clone(),
            None => format!("http://localhost:{bound_port}/callback"),
        };

        let client_id = match self.config.client_id.clone() {
            Some(client_id) => client_id,
            None => self.register_client(&metadata, &redirect_uri).await?,
        };

        let scopes = authorization_scopes(
            &self.config.scopes,
            &self.challenge_scopes.lock().await,
            &metadata,
        );
        let scope_param = self
            .config
            .scope_param
            .clone()
            .unwrap_or_else(|| "scope".to_string());

        let verifier = pkce_verifier();
        let challenge = pkce_challenge(&verifier);
        let state = base64url(&random_bytes(16));
        let url = authorize_url(AuthorizationRequest {
            endpoint: &metadata.authorization_endpoint,
            client_id: &client_id,
            redirect_uri: &redirect_uri,
            scopes: &scopes,
            scope_param: &scope_param,
            challenge: &challenge,
            state: &state,
            resource: &self.resource_url,
        })?;

        crate::notice::info(format!(
            "[mcp] authorizing `{}` — opening browser; if it does not open, visit:\n{url}",
            self.name
        ));
        open_browser_notice(&url);
        let code = wait_for_code(listener, &state, &self.name).await?;

        let mut form = vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code),
            ("redirect_uri", redirect_uri.clone()),
            ("client_id", client_id.clone()),
            ("code_verifier", verifier),
            ("resource", self.resource_url.clone()),
        ];
        if let Some(secret) = &self.config.client_secret {
            form.push(("client_secret", secret.clone()));
        }
        let response = self
            .client
            .post(&metadata.token_endpoint)
            .form(&form)
            .send()
            .await
            .context("exchanging OAuth code for a token")?;
        let status = response.status();
        let value = response.json::<Value>().await.unwrap_or(Value::Null);
        let mut auth = parse_token(&value, status)?;
        auth.client_id = Some(client_id);
        auth.token_endpoint = Some(metadata.token_endpoint.clone());
        Ok(auth)
    }

    async fn register_client(&self, metadata: &Metadata, redirect_uri: &str) -> Result<String> {
        let Some(endpoint) = &metadata.registration_endpoint else {
            bail!(
                "`{}` has no clientId configured and the server does not support dynamic client registration",
                self.name
            );
        };
        let payload = json!({
            "client_name": "Oxide",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "application_type": "native",
        });
        let response = self
            .client
            .post(endpoint)
            .json(&payload)
            .send()
            .await
            .context("registering OAuth client")?;
        let status = response.status();
        let value = response.json::<Value>().await.unwrap_or(Value::Null);
        if !status.is_success() {
            bail!("dynamic client registration failed ({status}): {value}");
        }
        value
            .get("client_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .context("registration response missing client_id")
    }

    async fn metadata(&self) -> Result<Metadata> {
        if let Some(metadata) = self.metadata.lock().await.clone() {
            return Ok(metadata);
        }
        let resource_metadata_url = self.resource_metadata_url.lock().await.clone();
        let metadata = discover(
            &self.client,
            &self.resource_url,
            resource_metadata_url.as_deref(),
        )
        .await?;
        *self.metadata.lock().await = Some(metadata.clone());
        Ok(metadata)
    }
}

fn authorization_scopes(
    config: &[String],
    challenge: &[String],
    metadata: &Metadata,
) -> Vec<String> {
    let mut scopes = if !config.is_empty() {
        config.to_vec()
    } else if !challenge.is_empty() {
        challenge.to_vec()
    } else {
        metadata.resource_scopes_supported.clone()
    };
    if metadata.offline_access_supported && !scopes.iter().any(|scope| scope == "offline_access") {
        scopes.push("offline_access".to_string());
    }
    scopes
}

/// Whether a token-endpoint error payload means the stored refresh token can
/// never be used again (for example `invalid_grant` or `access_denied`).
fn refresh_token_rejected(value: &Value) -> bool {
    matches!(
        value.get("error").and_then(Value::as_str),
        Some("invalid_grant" | "invalid_token" | "expired_token" | "access_denied")
    )
}

fn is_expired(auth: &StoredAuth) -> bool {
    match auth.expires_at {
        Some(expires_at) => {
            now()
                >= auth
                    .refresh_at
                    .unwrap_or_else(|| expires_at.saturating_sub(REFRESH_MARGIN))
                    .min(expires_at)
        }
        None => false,
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn challenge_parameter(challenge: &str, name: &str) -> Option<String> {
    let lower = challenge.to_ascii_lowercase();
    let needle = format!("{}=", name.to_ascii_lowercase());
    for (index, _) in lower.match_indices(&needle) {
        if index > 0 {
            let previous = lower[..index].chars().next_back()?;
            if previous != ',' && !previous.is_ascii_whitespace() {
                continue;
            }
        }
        let rest = challenge[index + needle.len()..].trim_start();
        if let Some(quoted) = rest.strip_prefix('"') {
            let end = quoted.find('"')?;
            return Some(quoted[..end].to_string());
        }
        let end = rest
            .find(|character: char| character == ',' || character.is_ascii_whitespace())
            .unwrap_or(rest.len());
        if end > 0 {
            return Some(rest[..end].to_string());
        }
    }
    None
}

struct AuthorizationRequest<'a> {
    endpoint: &'a str,
    client_id: &'a str,
    redirect_uri: &'a str,
    scopes: &'a [String],
    scope_param: &'a str,
    challenge: &'a str,
    state: &'a str,
    resource: &'a str,
}

fn authorize_url(request: AuthorizationRequest<'_>) -> Result<String> {
    let mut url = reqwest::Url::parse(request.endpoint)
        .with_context(|| format!("invalid authorization endpoint `{}`", request.endpoint))?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("response_type", "code");
        query.append_pair("client_id", request.client_id);
        query.append_pair("redirect_uri", request.redirect_uri);
        query.append_pair("code_challenge", request.challenge);
        query.append_pair("code_challenge_method", "S256");
        query.append_pair("state", request.state);
        query.append_pair("resource", request.resource);
        if !request.scopes.is_empty() {
            query.append_pair(request.scope_param, &request.scopes.join(" "));
        }
    }
    Ok(url.to_string())
}

async fn discover(
    client: &reqwest::Client,
    resource_url: &str,
    resource_metadata_url: Option<&str>,
) -> Result<Metadata> {
    let resource = reqwest::Url::parse(resource_url)
        .with_context(|| format!("invalid MCP url `{resource_url}`"))?;
    let origin = resource.origin().ascii_serialization();
    let mut resource_candidates = Vec::new();
    if let Some(url) = resource_metadata_url {
        resource_candidates.push(url.to_string());
    }
    let path = resource.path();
    if !path.is_empty() && path != "/" {
        resource_candidates.push(format!(
            "{origin}/.well-known/oauth-protected-resource{path}"
        ));
    }
    resource_candidates.push(format!("{origin}/.well-known/oauth-protected-resource"));

    let mut authorization_servers = Vec::new();
    let mut resource_scopes_supported = Vec::new();
    for candidate in &resource_candidates {
        let Ok(value) = get_json(client, candidate).await else {
            continue;
        };
        if let Some(scopes) = value.get("scopes_supported").and_then(Value::as_array) {
            resource_scopes_supported = scopes
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
        }
        if let Some(servers) = value.get("authorization_servers").and_then(Value::as_array) {
            authorization_servers = servers
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            if !authorization_servers.is_empty() {
                break;
            }
        }
    }
    if authorization_servers.is_empty() {
        authorization_servers.push(origin.clone());
    }

    for server in &authorization_servers {
        let Ok(parsed) = reqwest::Url::parse(server) else {
            continue;
        };
        let base = parsed.origin().ascii_serialization();
        let issuer_path = parsed.path().trim_end_matches('/');
        let mut urls = Vec::new();
        if !issuer_path.is_empty() {
            urls.push(format!(
                "{base}/.well-known/oauth-authorization-server{issuer_path}"
            ));
            urls.push(format!(
                "{base}/.well-known/openid-configuration{issuer_path}"
            ));
            urls.push(format!(
                "{base}{issuer_path}/.well-known/oauth-authorization-server"
            ));
            urls.push(format!(
                "{base}{issuer_path}/.well-known/openid-configuration"
            ));
        }
        urls.push(format!("{base}/.well-known/oauth-authorization-server"));
        urls.push(format!("{base}/.well-known/openid-configuration"));
        for url in urls {
            let Ok(value) = get_json(client, &url).await else {
                continue;
            };
            let (Some(authorization_endpoint), Some(token_endpoint)) = (
                value.get("authorization_endpoint").and_then(Value::as_str),
                value.get("token_endpoint").and_then(Value::as_str),
            ) else {
                continue;
            };
            return Ok(Metadata {
                authorization_endpoint: authorization_endpoint.to_string(),
                token_endpoint: token_endpoint.to_string(),
                registration_endpoint: value
                    .get("registration_endpoint")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                resource_scopes_supported,
                offline_access_supported: value
                    .get("scopes_supported")
                    .and_then(Value::as_array)
                    .is_some_and(|scopes| {
                        scopes
                            .iter()
                            .any(|scope| scope.as_str() == Some("offline_access"))
                    }),
            });
        }
    }

    bail!("could not discover OAuth endpoints for `{resource_url}`")
}

async fn get_json(client: &reqwest::Client, url: &str) -> Result<Value> {
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!("GET {url} -> {status}");
    }
    serde_json::from_str(&text).with_context(|| format!("parsing JSON from {url}"))
}

async fn wait_for_code(
    listener: TcpListener,
    expected_state: &str,
    server: &str,
) -> Result<String> {
    let (mut socket, _) = tokio::time::timeout(AUTHORIZE_TIMEOUT, listener.accept())
        .await
        .context("timed out waiting for the OAuth callback")?
        .context("accepting the OAuth callback")?;

    let mut buffer = vec![0u8; 8192];
    let read = socket.read(&mut buffer).await.unwrap_or(0);
    let request = String::from_utf8_lossy(&buffer[..read]);
    let target = request
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");

    let params: BTreeMap<String, String> =
        reqwest::Url::parse(&format!("http://localhost{target}"))
            .map(|url| url.query_pairs().into_owned().collect())
            .unwrap_or_default();

    let (status, page, failure) = if let Some(error) = params.get("error") {
        let detail = params
            .get("error_description")
            .map(String::as_str)
            .unwrap_or(error);
        (
            400,
            callback_error(server, detail),
            Some(format!("Authorization failed: {detail}")),
        )
    } else if params.get("state").map(String::as_str) != Some(expected_state) {
        (
            400,
            callback_error(
                server,
                "The response did not match this request (state mismatch).",
            ),
            Some("Authorization failed: state mismatch".to_string()),
        )
    } else if params.contains_key("code") {
        (200, callback_success(server), None)
    } else {
        (
            400,
            callback_error(server, "The authorization response did not include a code."),
            Some("Authorization failed: missing code".to_string()),
        )
    };

    let response = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{page}",
        if status == 200 { "OK" } else { "Bad Request" },
        page.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;

    if let Some(failure) = failure {
        bail!("{failure}");
    }
    params
        .get("code")
        .cloned()
        .context("authorization response missing code")
}

// Design tokens for the loopback callback page. The default scheme is light;
// dark applies through `prefers-color-scheme`.
const CALLBACK_STYLE: &str = r#":root {
  color-scheme: light dark;
  --ox-bg: #f6f7f9;
  --ox-card: #fdfdfd;
  --ox-text-strong: #16181d;
  --ox-text-base: #5f6572;
  --ox-text-weak: #878e9a;
  --ox-border: #e4e7ec;
  --ox-success: #1a9e4b;
  --ox-error: #d3382c;
  --ox-detail-bg: #fff7f5;
  --ox-detail-border: #f6c4bc;
  --ox-shadow: 0 16px 48px -6px rgb(15 23 42 / 10%), 0 6px 12px -2px rgb(15 23 42 / 5%), 0 1px 2px rgb(15 23 42 / 6%);
  --ox-font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --ox-font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ox-bg: #0d0f13;
    --ox-card: #16181d;
    --ox-text-strong: rgb(255 255 255 / 94%);
    --ox-text-base: rgb(255 255 255 / 62%);
    --ox-text-weak: rgb(255 255 255 / 42%);
    --ox-border: #262a32;
    --ox-success: #37c76a;
    --ox-error: #ff6b5a;
    --ox-detail-bg: #2a1410;
    --ox-detail-border: #5c2118;
    --ox-shadow: 0 16px 48px -6px rgb(0 0 0 / 55%), 0 6px 12px -2px rgb(0 0 0 / 35%), 0 1px 2px rgb(0 0 0 / 40%);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--ox-bg);
  color: var(--ox-text-base);
  font-family: var(--ox-font-sans);
  font-size: 16px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.card {
  width: min(100%, 28rem);
  padding: 2.25rem 2rem 1.75rem;
  text-align: center;
  background: var(--ox-card);
  border: 1px solid var(--ox-border);
  border-radius: 14px;
  box-shadow: var(--ox-shadow);
}
.brand {
  display: flex;
  justify-content: center;
  margin-bottom: 1.75rem;
}
.wordmark {
  display: inline-block;
  margin-right: -0.28em;
  font-size: 0.8125rem;
  font-weight: 600;
  letter-spacing: 0.28em;
  text-transform: uppercase;
  color: var(--ox-text-strong);
}
.status {
  display: flex;
  justify-content: center;
  margin-bottom: 1.125rem;
  line-height: 0;
}
.status svg { display: block; }
.card[data-status="success"] .icon-success { color: var(--ox-success); }
.card[data-status="error"] .icon-error { color: var(--ox-error); }
.headline {
  margin: 0;
  font-size: 1.1875rem;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.012em;
  color: var(--ox-text-strong);
}
.message { margin: 0.5rem 0 0; font-size: 0.9375rem; }
.detail {
  margin: 1.25rem 0 0;
  padding: 0.75rem 0.875rem;
  overflow: auto;
  max-height: 9.5rem;
  font-family: var(--ox-font-mono);
  font-size: 0.8125rem;
  line-height: 1.55;
  text-align: left;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ox-text-strong);
  background: var(--ox-detail-bg);
  border: 1px solid var(--ox-detail-border);
  border-radius: 8px;
}
.footnote { margin: 1.5rem 0 0; font-size: 0.8125rem; color: var(--ox-text-weak); }
"#;

// The block-letter wordmark from the TUI banner is font-dependent, so the page
// uses a letter-spaced text mark instead of an SVG.
const WORDMARK: &str = r#"<span class="wordmark" role="img" aria-label="Oxide">Oxide</span>"#;

const ICON_CHECK: &str = r#"<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.4 2.4 4.6-5.4"/></svg>"#;

const ICON_CROSS: &str = r#"<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/></svg>"#;

// Best-effort close: browsers only honor it for script-opened windows.
const AUTO_CLOSE_SCRIPT: &str = "setTimeout(function(){try{window.close()}catch(e){}},2500)";

fn callback_success(server: &str) -> String {
    render_document(
        "Authorization successful",
        &render_card(Card {
            status: "success",
            headline: "Authorization successful",
            message: &format!("Oxide is now connected to {}.", escape_html(server)),
            detail: None,
            footnote: "You can close this window.",
        }),
        Some(AUTO_CLOSE_SCRIPT),
    )
}

fn callback_error(server: &str, detail: &str) -> String {
    render_document(
        "Authorization failed",
        &render_card(Card {
            status: "error",
            headline: "Authorization failed",
            message: &format!(
                "Oxide could not finish connecting to {}.",
                escape_html(server)
            ),
            detail: Some(detail),
            footnote: "Close this window and try again from Oxide.",
        }),
        None,
    )
}

struct Card<'a> {
    status: &'a str,
    headline: &'a str,
    message: &'a str,
    detail: Option<&'a str>,
    footnote: &'a str,
}

fn render_card(card: Card<'_>) -> String {
    let icon = if card.status == "success" {
        ICON_CHECK
    } else {
        ICON_CROSS
    };
    let detail = card.detail.map(str::trim).filter(|text| !text.is_empty());
    let detail_block = match detail {
        Some(text) => format!("<pre class=\"detail\">{}</pre>\n", escape_html(text)),
        None => String::new(),
    };
    format!(
        concat!(
            "<main class=\"card\" data-status=\"{status}\" role=\"status\" aria-live=\"polite\">\n",
            "<div class=\"brand\">{wordmark}</div>\n",
            "<div class=\"status icon-{status}\">{icon}</div>\n",
            "<h1 class=\"headline\">{headline}</h1>\n",
            "<p class=\"message\">{message}</p>\n",
            "{detail}",
            "<p class=\"footnote\">{footnote}</p>\n",
            "</main>",
        ),
        status = card.status,
        wordmark = WORDMARK,
        icon = icon,
        headline = escape_html(card.headline),
        message = card.message,
        detail = detail_block,
        footnote = escape_html(card.footnote),
    )
}

fn render_document(title: &str, body: &str, script: Option<&str>) -> String {
    let script = script
        .map(|script| format!("\n  <script>{script}</script>"))
        .unwrap_or_default();
    format!(
        concat!(
            "<!doctype html>\n",
            "<html lang=\"en\">\n",
            "<head>\n",
            "  <meta charset=\"utf-8\">\n",
            "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n",
            "  <meta name=\"robots\" content=\"noindex\">\n",
            "  <title>{title} · Oxide</title>\n",
            "  <style>{style}</style>\n",
            "</head>\n",
            "<body>\n",
            "  {body}{script}\n",
            "</body>\n",
            "</html>\n",
        ),
        title = escape_html(title),
        style = CALLBACK_STYLE,
        body = body,
        script = script,
    )
}

fn escape_html(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

/// Parses a standard OAuth token response.
fn parse_token(value: &Value, status: reqwest::StatusCode) -> Result<StoredAuth> {
    let access_token = value
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::to_string);
    if !status.is_success() || access_token.as_ref().is_none_or(String::is_empty) {
        let error = value
            .get("error")
            .and_then(Value::as_str)
            .filter(|error| {
                error.len() <= 64 && error.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            })
            .unwrap_or("invalid_token_response");
        bail!("token endpoint failed ({status}): {error}");
    }
    let expires_in = value.get("expires_in").and_then(Value::as_u64);
    let issued_at = now();
    Ok(StoredAuth {
        access_token: access_token.unwrap(),
        refresh_token: value
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        token_type: value
            .get("token_type")
            .and_then(Value::as_str)
            .map(str::to_string),
        scope: value
            .get("scope")
            .and_then(Value::as_str)
            .map(str::to_string),
        expires_at: expires_in.map(|seconds| issued_at.saturating_add(seconds)),
        refresh_at: expires_in.map(|seconds| {
            issued_at.saturating_add(seconds.saturating_sub(REFRESH_MARGIN.min(seconds / 10)))
        }),
        client_id: None,
        token_endpoint: None,
        resource_url: None,
    })
}

/// The credentials file for a server. `<name>.json` is kept while it is free or
/// already belongs to this URL; a same-named server at another URL (a project
/// entry beside a global one, say) gets its own file, so the two never read,
/// refresh or erase each other's tokens.
fn token_path(name: &str, resource_url: &str) -> Option<PathBuf> {
    let dir = crate::config::config_dir()?.join("mcp-oauth");
    let base = sanitize(name);
    let shared = dir.join(format!("{base}.json"));
    let owned_elsewhere = load_stored(&shared)
        .and_then(|auth| auth.resource_url)
        .is_some_and(|url| url != resource_url);
    if !owned_elsewhere {
        return Some(shared);
    }
    let digest = base64url(&Sha256::digest(resource_url.as_bytes())[..6]);
    Some(dir.join(format!("{base}-{digest}.json")))
}

fn load_stored(path: &Path) -> Option<StoredAuth> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_private(path: &Path, contents: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let temporary = path.with_extension(format!("tmp-{}", base64url(&random_bytes(12))));
    let result = (|| -> Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temporary)
            .context("creating private OAuth token file")?;
        std::io::Write::write_all(&mut file, contents.as_bytes())
            .context("writing OAuth token file")?;
        file.sync_all().context("syncing OAuth token file")?;
        drop(file);
        std::fs::rename(&temporary, path).context("replacing OAuth token file")?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result?;
    Ok(())
}

fn sanitize(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buffer = vec![0u8; len];
    getrandom::getrandom(&mut buffer).expect("gathering randomness");
    buffer
}

fn pkce_verifier() -> String {
    base64url(&random_bytes(32))
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64url(&digest)
}

fn base64url(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        output.push(ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        output.push(ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            output.push(ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            output.push(ALPHABET[(triple & 0x3f) as usize] as char);
        }
    }
    output
}

/// Opens `url` in the platform's browser, detached from this process's
/// terminal. Shared by the MCP OAuth flow and a transcript link a reader
/// clicks; the caller decides how to report a failure.
#[cfg(target_os = "macos")]
pub fn open_browser(url: &str) -> std::io::Result<std::process::Child> {
    spawn_browser(std::process::Command::new("open").arg(url))
}

#[cfg(target_os = "windows")]
pub fn open_browser(url: &str) -> std::io::Result<std::process::Child> {
    // `rundll32 url.dll,FileProtocolHandler` hands the URL to the shell's own
    // protocol handler directly. `cmd /C start` would instead let `&`, `^` or
    // `|` in an assistant-generated link run a second command.
    spawn_browser(std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn open_browser(url: &str) -> std::io::Result<std::process::Child> {
    spawn_browser(std::process::Command::new("xdg-open").arg(url))
}

#[cfg(not(any(unix, target_os = "windows")))]
pub fn open_browser(_url: &str) -> std::io::Result<std::process::Child> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "unsupported platform",
    ))
}

/// Gives the opener a session with no controlling terminal (and, on Windows,
/// no console), so an opener that prints, or a browser launched in the
/// foreground, cannot read or paint over the interface. Null standard handles
/// alone do not detach it from `/dev/tty` or `CONIN$`/`CONOUT$`.
fn spawn_browser(command: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    crate::child::detach_terminal_std(command);
    command.spawn()
}

fn open_browser_notice(url: &str) {
    if let Err(err) = open_browser(url) {
        crate::notice::warn(format!("[mcp] could not open a browser: {err}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TokenStore(PathBuf);

    impl TokenStore {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("oxide-oauth-{}", base64url(&random_bytes(12)))))
        }

        fn path(&self) -> PathBuf {
            self.0.join("server.json")
        }

        fn save(&self, auth: &StoredAuth) {
            write_private(&self.path(), &serde_json::to_string(auth).unwrap()).unwrap();
        }

        fn state(&self) -> OAuthState {
            let mut state = OAuthState::new(
                "refresh-test",
                &McpOAuth::default(),
                "https://example.com/mcp",
            );
            state.token_file = Some(self.path());
            state.auth = Mutex::new(load_stored(&self.path()));
            state
        }
    }

    impl Drop for TokenStore {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn expired_auth(endpoint: &str) -> StoredAuth {
        StoredAuth {
            access_token: "old-access".into(),
            refresh_token: Some("old-refresh".into()),
            expires_at: Some(0),
            client_id: Some("test-client".into()),
            token_endpoint: Some(endpoint.into()),
            resource_url: Some("https://example.com/mcp".into()),
            ..Default::default()
        }
    }

    async fn token_server(
        responses: Vec<(u16, Value)>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in responses {
                let (mut socket, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept())
                        .await
                        .unwrap()
                        .unwrap();
                let mut request = Vec::new();
                loop {
                    let mut buffer = [0; 4096];
                    let read = socket.read(&mut buffer).await.unwrap();
                    assert!(read > 0);
                    request.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some((headers, body)) = text.split_once("\r\n\r\n") {
                        let length: usize = headers
                            .lines()
                            .find_map(|line| {
                                let (key, value) = line.split_once(':')?;
                                key.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse().unwrap())
                            })
                            .unwrap_or(0);
                        if body.len() >= length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(request).unwrap());
                let body = body.to_string();
                let response = format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (endpoint, server)
    }

    #[tokio::test]
    async fn concurrent_states_share_one_rotating_refresh() {
        let (endpoint, server) = token_server(vec![(
            200,
            json!({
                "access_token": "new-access", "refresh_token": "new-refresh", "expires_in": 3600
            }),
        )])
        .await;
        let store = TokenStore::new();
        store.save(&expired_auth(&endpoint));
        let first = std::sync::Arc::new(store.state());
        let second = std::sync::Arc::new(store.state());
        let mut calls = Vec::new();
        for index in 0..8 {
            let state = if index % 2 == 0 {
                first.clone()
            } else {
                second.clone()
            };
            calls.push(tokio::spawn(async move {
                state.access_token_if_available().await
            }));
        }
        for call in calls {
            assert_eq!(call.await.unwrap().as_deref(), Some("new-access"));
        }
        assert_eq!(server.await.unwrap().len(), 1);
        assert_eq!(
            load_stored(&store.path()).unwrap().refresh_token.as_deref(),
            Some("new-refresh")
        );
    }

    #[tokio::test]
    async fn refresh_reloads_rotated_credentials_even_when_access_token_expired() {
        let (endpoint, server) = token_server(vec![(
            200,
            json!({
                "access_token": "new-access", "expires_in": 3600
            }),
        )])
        .await;
        let store = TokenStore::new();
        let mut auth = expired_auth(&endpoint);
        store.save(&auth);
        let state = store.state();
        auth.refresh_token = Some("rotated-refresh".into());
        store.save(&auth);
        assert_eq!(
            state.access_token_if_available().await.as_deref(),
            Some("new-access")
        );
        let requests = server.await.unwrap();
        assert!(requests[0].contains("refresh_token=rotated-refresh"));
        assert_eq!(
            load_stored(&store.path()).unwrap().refresh_token.as_deref(),
            Some("rotated-refresh")
        );
    }

    #[tokio::test]
    async fn temporary_refresh_failure_keeps_credentials_and_retries() {
        let (endpoint, server) = token_server(vec![
            (
                503,
                json!({"error": "invalid_grant", "access_token": "must-not-use"}),
            ),
            (
                200,
                json!({"access_token": "new-access", "expires_in": 3600}),
            ),
        ])
        .await;
        let store = TokenStore::new();
        let mut auth = expired_auth(&endpoint);
        auth.expires_at = Some(now() + 30);
        auth.refresh_at = Some(0);
        store.save(&auth);
        let state = store.state();
        assert_eq!(
            state.access_token_if_available().await.as_deref(),
            Some("old-access")
        );
        assert_eq!(
            load_stored(&store.path()).unwrap().refresh_token,
            auth.refresh_token
        );
        assert_eq!(
            state.access_token_if_available().await.as_deref(),
            Some("new-access")
        );
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn rejected_refresh_clears_credentials() {
        let (endpoint, server) = token_server(vec![(400, json!({"error": "invalid_grant"}))]).await;
        let store = TokenStore::new();
        store.save(&expired_auth(&endpoint));
        let state = store.state();
        assert!(state.access_token_if_available().await.is_none());
        assert!(state.auth.lock().await.is_none());
        assert!(!store.path().exists());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unauthorized_token_is_not_restored_from_disk() {
        let store = TokenStore::new();
        let mut auth = expired_auth("http://127.0.0.1:1/token");
        auth.refresh_token = None;
        auth.expires_at = Some(now() + 3600);
        auth.refresh_at = Some(now() + 3540);
        store.save(&auth);
        let state = store.state();
        state
            .note_unauthorized(&reqwest::header::HeaderMap::new())
            .await;
        assert!(state.access_token_if_available().await.is_none());
    }

    #[tokio::test]
    async fn short_lived_access_tokens_are_usable() {
        let auth = parse_token(
            &json!({"access_token": "short", "expires_in": 30}),
            reqwest::StatusCode::OK,
        )
        .unwrap();
        assert!(!is_expired(&auth));
        assert!(auth.refresh_at.unwrap() < auth.expires_at.unwrap());
        let store = TokenStore::new();
        let state = store.state();
        *state.auth.lock().await = Some(auth);
        assert_eq!(
            state.access_token_if_available().await.as_deref(),
            Some("short")
        );
    }

    #[test]
    fn offline_access_preserves_scope_precedence_and_is_not_duplicated() {
        let mut metadata = Metadata {
            authorization_endpoint: String::new(),
            token_endpoint: String::new(),
            registration_endpoint: None,
            resource_scopes_supported: vec!["resource:read".into()],
            offline_access_supported: true,
        };
        assert_eq!(
            authorization_scopes(&[], &[], &metadata),
            ["resource:read", "offline_access"]
        );
        assert_eq!(
            authorization_scopes(&[], &["challenge".into()], &metadata),
            ["challenge", "offline_access"]
        );
        assert_eq!(
            authorization_scopes(&["custom".into()], &["challenge".into()], &metadata),
            ["custom", "offline_access"]
        );
        assert_eq!(
            authorization_scopes(&["offline_access".into()], &[], &metadata),
            ["offline_access"]
        );
        metadata.offline_access_supported = false;
        assert_eq!(authorization_scopes(&[], &[], &metadata), ["resource:read"]);
    }

    #[cfg(unix)]
    #[test]
    fn replacing_tokens_keeps_private_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let store = TokenStore::new();
        let auth = expired_auth("https://example.com/token");
        store.save(&auth);
        std::fs::set_permissions(store.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
        store.save(&auth);
        assert_eq!(
            std::fs::metadata(store.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(std::fs::read_dir(&store.0).unwrap().count(), 1);
    }

    #[test]
    fn token_errors_do_not_expose_response_credentials() {
        let error = parse_token(&json!({"access_token": "secret", "refresh_token": "secret", "error_description": "secret"}), reqwest::StatusCode::BAD_REQUEST).unwrap_err();
        assert!(!error.to_string().contains("secret"));
        assert!(parse_token(&json!({"access_token": ""}), reqwest::StatusCode::OK).is_err());
    }

    #[tokio::test]
    async fn authorization_recovery_requires_a_new_token_for_the_same_resource() {
        let state = OAuthState::new(
            "recovery-unit-test",
            &McpOAuth::default(),
            "https://example.com/mcp",
        );
        let token = |access: &str, resource: &str| {
            serde_json::from_value::<StoredAuth>(serde_json::json!({
                "access_token": access, "resource_url": resource,
            }))
            .unwrap()
        };
        assert!(!state.accept_authorization(None).await);
        assert!(
            !state
                .accept_authorization(Some(token("a", "https://other.example/mcp")))
                .await
        );
        assert!(
            state
                .accept_authorization(Some(token("a", "https://example.com/mcp")))
                .await
        );
        assert!(
            !state
                .accept_authorization(Some(token("a", "https://example.com/mcp")))
                .await
        );
        assert!(
            state
                .accept_authorization(Some(token("b", "https://example.com/mcp")))
                .await
        );
        assert_eq!(state.valid_token().await.as_deref(), Some("b"));
    }

    #[test]
    fn base64url_encodes_without_padding() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn pkce_challenge_matches_known_vector() {
        assert_eq!(
            pkce_challenge("secretpassword"),
            "ldMBaaWcQYtSATMV_IG8mf3wp7A6EW80arYoSW80ntU"
        );
    }

    #[test]
    fn builds_authorize_url_with_pkce_and_state() {
        let url = authorize_url(AuthorizationRequest {
            endpoint: "https://auth.example.com/oauth/authorize",
            client_id: "client-123",
            redirect_uri: "http://localhost:3000/callback",
            scopes: &["files:read".to_string(), "files:write".to_string()],
            scope_param: "scope",
            challenge: "challenge",
            state: "state123",
            resource: "https://mcp.example.com/mcp",
        })
        .unwrap();
        assert!(url.starts_with("https://auth.example.com/oauth/authorize?"));
        assert!(url.contains("client_id=client-123"));
        assert!(url.contains("code_challenge=challenge"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("state=state123"));
        assert!(url.contains("resource=https%3A%2F%2Fmcp.example.com%2Fmcp"));
        assert!(url.contains("scope=files%3Aread+files%3Awrite"));
    }

    #[test]
    fn parses_oauth_challenge_parameters() {
        let challenge = concat!(
            "Bearer resource_metadata=\"https://mcp.example.com/auth?scope=ignored\", ",
            "scope=\"files:read files:write\""
        );
        assert_eq!(
            challenge_parameter(challenge, "resource_metadata").as_deref(),
            Some("https://mcp.example.com/auth?scope=ignored")
        );
        assert_eq!(
            challenge_parameter(challenge, "scope").as_deref(),
            Some("files:read files:write")
        );
    }

    #[test]
    fn callback_pages_brand_each_outcome() {
        let success = callback_success("context7");
        assert!(success.starts_with("<!doctype html>"));
        assert!(success.contains("<title>Authorization successful · Oxide</title>"));
        assert!(success.contains("data-status=\"success\""));
        assert!(success.contains("Oxide is now connected to context7."));
        assert!(success.contains("aria-label=\"Oxide\""));
        assert!(success.contains("window.close"));

        let failure = callback_error("context7", "invalid <client_id> & \"id\"");
        assert!(failure.contains("<title>Authorization failed · Oxide</title>"));
        assert!(failure.contains("data-status=\"error\""));
        assert!(failure.contains("Oxide could not finish connecting to context7."));
        assert!(failure.contains(
            "<pre class=\"detail\">invalid &lt;client_id&gt; &amp; &quot;id&quot;</pre>"
        ));
        assert!(!failure.contains("window.close"));
    }

    #[test]
    fn callback_error_omits_an_empty_detail_block() {
        let page = callback_error("mcp", "   ");
        assert!(!page.contains("class=\"detail\""));
        assert!(page.contains("mcp"));
    }

    #[test]
    fn callback_page_escapes_text() {
        assert_eq!(
            escape_html("a&b<c>d\"e'f"),
            "a&amp;b&lt;c&gt;d&quot;e&#39;f"
        );
        assert!(callback_success("<script>").contains("&lt;script&gt;"));
    }

    #[tokio::test]
    async fn discovery_uses_protected_resource_scopes() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server_origin = origin.clone();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buffer = vec![0; 4096];
                let read = socket.read(&mut buffer).await.unwrap();
                let request = String::from_utf8_lossy(&buffer[..read]);
                let path = request
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap();
                let body = if path == "/.well-known/oauth-protected-resource/mcp" {
                    json!({
                        "authorization_servers": [server_origin],
                        "scopes_supported": ["resource:read", "offline_access"]
                    })
                } else {
                    json!({
                        "authorization_endpoint": format!("{server_origin}/authorize"),
                        "token_endpoint": format!("{server_origin}/token"),
                        "scopes_supported": ["openid", "resource:read", "offline_access"]
                    })
                }
                .to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let metadata = discover(&reqwest::Client::new(), &format!("{origin}/mcp"), None)
            .await
            .unwrap();
        server.await.unwrap();

        assert_eq!(
            metadata.resource_scopes_supported,
            ["resource:read", "offline_access"]
        );
        assert!(metadata.offline_access_supported);
    }

    #[test]
    fn parses_standard_token_response() {
        let standard = json!({
            "access_token": "abc",
            "refresh_token": "def",
            "expires_in": 3600,
            "token_type": "Bearer",
            "scope": "read"
        });
        let parsed = parse_token(&standard, reqwest::StatusCode::OK).unwrap();
        assert_eq!(parsed.access_token, "abc");
        assert_eq!(parsed.refresh_token.as_deref(), Some("def"));
        assert!(parsed.expires_at.unwrap() > now());
    }

    #[test]
    fn reports_token_errors() {
        let error = json!({ "ok": false, "error": "invalid_code" });
        let err = parse_token(&error, reqwest::StatusCode::OK).unwrap_err();
        assert!(err.to_string().contains("invalid_code"));
    }

    #[test]
    fn detects_rejected_refresh_tokens() {
        assert!(refresh_token_rejected(&json!({ "error": "invalid_grant" })));
        assert!(refresh_token_rejected(&json!({ "error": "access_denied" })));
        assert!(!refresh_token_rejected(&json!({ "error": "server_error" })));
        assert!(!refresh_token_rejected(&json!({})));
    }

    #[test]
    fn expiry_respects_refresh_margin() {
        let mut auth = StoredAuth {
            access_token: "a".into(),
            expires_at: Some(now() + 10),
            ..Default::default()
        };
        assert!(is_expired(&auth));
        auth.expires_at = Some(now() + 3600);
        assert!(!is_expired(&auth));
        auth.expires_at = None;
        assert!(!is_expired(&auth));
    }

    #[test]
    fn sanitizes_server_names_for_token_files() {
        assert_eq!(sanitize("atlassian"), "atlassian");
        assert_eq!(sanitize("my/server name"), "my_server_name");
    }
}
