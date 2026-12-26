//! Outbound HTTP policy shared by every Oxide front-end.
//!
//! Clients honor the system proxy settings on macOS and Windows, plus
//! `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` (with their lowercase
//! spellings) on every platform. Explicit proxy variables replace the system
//! settings.

use reqwest::{Client, ClientBuilder, NoProxy, Proxy};

/// Builds an HTTP client with Oxide's proxy policy.
pub fn client_builder() -> ClientBuilder {
    if std::env::var_os("REQUEST_METHOD").is_some() {
        return Client::builder();
    }
    ProxySettings::from_env().apply(Client::builder())
}

/// Builds an HTTP client with Oxide's proxy policy.
pub fn client() -> Client {
    client_builder().build().unwrap_or_default()
}

/// Builds a client for an internal loopback service, which must never be sent
/// through a machine-wide proxy.
pub fn local_client() -> Client {
    Client::builder().no_proxy().build().unwrap_or_default()
}

#[derive(Default)]
struct ProxySettings {
    http: Option<String>,
    https: Option<String>,
    all: Option<String>,
    no_proxy: Option<String>,
}

impl ProxySettings {
    fn from_env() -> Self {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    fn from_lookup(mut lookup: impl FnMut(&str) -> Option<String>) -> Self {
        let first = |lookup: &mut dyn FnMut(&str) -> Option<String>, names: &[&str]| {
            names.iter().find_map(|name| lookup(name))
        };
        let http = first(&mut lookup, &["HTTP_PROXY", "http_proxy"]);
        let https = first(&mut lookup, &["HTTPS_PROXY", "https_proxy"]);
        let all = first(&mut lookup, &["ALL_PROXY", "all_proxy"]);
        let no_proxy = first(&mut lookup, &["NO_PROXY", "no_proxy"]);
        Self {
            http,
            https,
            all,
            no_proxy,
        }
    }

    fn apply(self, mut builder: ClientBuilder) -> ClientBuilder {
        if self.http.is_none() && self.https.is_none() && self.all.is_none() {
            return builder;
        }
        let no_proxy = self.no_proxy.as_deref().and_then(NoProxy::from_string);
        if let Some(proxy) = self.https {
            builder = add_proxy(builder, Proxy::https(proxy), no_proxy.as_ref());
        }
        if let Some(proxy) = self.http {
            builder = add_proxy(builder, Proxy::http(proxy), no_proxy.as_ref());
        }
        if let Some(proxy) = self.all {
            builder = add_proxy(builder, Proxy::all(proxy), no_proxy.as_ref());
        }
        builder
    }
}

fn add_proxy(
    builder: ClientBuilder,
    proxy: reqwest::Result<Proxy>,
    no_proxy: Option<&NoProxy>,
) -> ClientBuilder {
    match proxy {
        Ok(mut proxy) => {
            if let Some(no_proxy) = no_proxy {
                proxy = proxy.no_proxy(Some(no_proxy.clone()));
            }
            builder.proxy(proxy)
        }
        Err(_) => builder,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const PROXY_CHILD: &str = "OXIDE_TEST_HTTP_PROXY_CHILD";

    #[test]
    fn proxy_variables_use_the_standard_precedence() {
        let settings = ProxySettings::from_lookup(|name| match name {
            "ALL_PROXY" => Some("http://all.example:7890".into()),
            "http_proxy" => Some("http://http.example:7890".into()),
            "no_proxy" => Some("localhost".into()),
            _ => None,
        });
        assert_eq!(settings.http.as_deref(), Some("http://http.example:7890"));
        assert!(settings.https.is_none());
        assert_eq!(settings.all.as_deref(), Some("http://all.example:7890"));
        assert_eq!(settings.no_proxy.as_deref(), Some("localhost"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn all_proxy_routes_shared_clients() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_address = listener.local_addr().unwrap();
        let served = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0; 4096];
            let read = stream.read(&mut buffer).await.unwrap();
            let request = String::from_utf8_lossy(&buffer[..read]);
            assert!(
                request.starts_with("CONNECT oxide-proxy-test.invalid:443 HTTP/1.1\r\n"),
                "request did not use the proxy: {request}"
            );
            stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .unwrap();
        });

        let output = tokio::task::spawn_blocking(move || {
            let mut command =
                std::process::Command::new(std::env::current_exe().expect("test executable"));
            command.args([
                "--exact",
                "network::tests::proxy_child",
                "--ignored",
                "--nocapture",
            ]);
            for name in [
                "HTTP_PROXY",
                "http_proxy",
                "HTTPS_PROXY",
                "https_proxy",
                "ALL_PROXY",
                "all_proxy",
                "NO_PROXY",
                "no_proxy",
                "REQUEST_METHOD",
            ] {
                command.env_remove(name);
            }
            command.env("ALL_PROXY", format!("http://{proxy_address}"));
            command.env(PROXY_CHILD, "1");
            command.output().expect("run proxy child")
        })
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(10), served)
            .await
            .expect("proxy timed out")
            .unwrap();
        assert!(
            output.status.success(),
            "proxy child failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    #[ignore]
    fn proxy_child() {
        if std::env::var_os(PROXY_CHILD).is_none() {
            return;
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let error = client()
                .get("https://oxide-proxy-test.invalid/through-proxy")
                .send()
                .await
                .expect_err("the test proxy closes before the TLS handshake");
            assert!(error.is_connect(), "unexpected proxy error: {error}");
        });
    }
}
