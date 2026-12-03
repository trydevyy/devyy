use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use futures_util::TryStreamExt;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header, Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt},
    net::TcpListener,
    sync::{Mutex, Semaphore},
};
use tokio_util::io::ReaderStream;

type Body = UnsyncBoxBody<Bytes, io::Error>;

#[derive(Default)]
pub struct MediaServer(Mutex<Option<String>>);

impl MediaServer {
    pub async fn url(&self, app: AppHandle, base: &Path, path: &str) -> Result<String, String> {
        let mut current = self.0.lock().await;
        if current.is_none() {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(|error| error.to_string())?;
            let address = listener.local_addr().map_err(|error| error.to_string())?;
            let token = uuid::Uuid::new_v4().simple().to_string();
            *current = Some(format!("http://{address}/{token}"));
            tauri::async_runtime::spawn(serve(listener, address, token, move || {
                crate::workspace::root(&app.state::<crate::workspace::Workspace>()).ok()
            }));
        }
        let origin = current.as_deref().expect("media listener was initialized");
        let key = super::workspace_key(base);
        let path = percent_encoding::utf8_percent_encode(path, percent_encoding::NON_ALPHANUMERIC);
        Ok(format!("{origin}/{key}/{path}"))
    }
}

async fn serve(
    listener: TcpListener,
    address: SocketAddr,
    token: String,
    root: impl Fn() -> Option<PathBuf> + Clone + Send + Sync + 'static,
) {
    let host: Arc<str> = address.to_string().into();
    let token: Arc<str> = token.into();
    let limit = Arc::new(Semaphore::new(32));
    while let Ok((stream, _)) = listener.accept().await {
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let (host, token, root) = (host.clone(), token.clone(), root.clone());
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let service = hyper::service::service_fn(move |request| {
                let (host, token, root) = (host.clone(), token.clone(), root.clone());
                async move {
                    let result = media_response(request, &host, &token, root()).await;
                    Ok::<_, std::convert::Infallible>(result.unwrap_or_else(empty_response))
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .keep_alive(false)
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(5))
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

fn empty() -> Body {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn empty_response(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(empty())
        .expect("valid empty response")
}

async fn media_response(
    request: Request<Incoming>,
    host: &str,
    token: &str,
    base: Option<PathBuf>,
) -> Result<Response<Body>, StatusCode> {
    let head = request.method() == Method::HEAD;
    if request.method() != Method::GET && !head {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    if request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        != Some(host)
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let base = base.ok_or(StatusCode::NOT_FOUND)?;
    let path = request
        .uri()
        .path()
        .strip_prefix('/')
        .ok_or(StatusCode::NOT_FOUND)?;
    let (secret, path) = path.split_once('/').ok_or(StatusCode::NOT_FOUND)?;
    let (key, path) = path.split_once('/').ok_or(StatusCode::NOT_FOUND)?;
    if secret != token || key != super::workspace_key(&base) {
        return Err(StatusCode::NOT_FOUND);
    }
    let path = percent_encoding::percent_decode_str(path)
        .decode_utf8()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let mime =
        super::content_type(Path::new(path.as_ref())).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;

    if let Some(ssh) = crate::ssh::workspace(&base) {
        let file = ssh
            .open_media(&path)
            .await
            .map_err(|_| StatusCode::NOT_FOUND)?;
        let metadata = file.metadata().await.map_err(|_| StatusCode::NOT_FOUND)?;
        if !metadata.is_regular() {
            return Err(StatusCode::NOT_FOUND);
        }
        return stream_response(&request, head, mime, metadata.len(), file).await;
    }

    let path = crate::workspace::resolve(&base, &path, false).map_err(|_| StatusCode::NOT_FOUND)?;
    if !tokio::fs::metadata(&path)
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    let metadata = file.metadata().await.map_err(|_| StatusCode::NOT_FOUND)?;
    if !metadata.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }
    stream_response(&request, head, mime, metadata.len(), file).await
}

async fn stream_response(
    request: &Request<Incoming>,
    head: bool,
    mime: &str,
    length: u64,
    mut file: impl AsyncRead + AsyncSeek + Send + Unpin + 'static,
) -> Result<Response<Body>, StatusCode> {
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::ACCEPT_RANGES, "bytes");
    let (offset, size) = if let Some(range) = request.headers().get(header::RANGE) {
        let Some((start, end)) = range
            .to_str()
            .ok()
            .and_then(|range| super::range(range, length, u64::MAX))
        else {
            return response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{length}"))
                .body(empty())
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
        };
        response = response.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{length}"),
        );
        (start, end - start + 1)
    } else {
        (0, length)
    };
    let body = if head {
        empty()
    } else {
        if offset != 0 {
            file.seek(io::SeekFrom::Start(offset))
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        }
        StreamBody::new(ReaderStream::with_capacity(file.take(size), 64 * 1024).map_ok(Frame::data))
            .boxed_unsync()
    };
    response
        .header(header::CONTENT_LENGTH, size)
        .body(body)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as SyncMutex;

    #[tokio::test]
    async fn streams_large_media_and_restricts_requests_to_the_active_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let base = directory.path().canonicalize().unwrap();
        let media = base.join("clip with space.webm");
        let length = 40 * 1024 * 1024;
        let mut file = tokio::fs::File::create(&media).await.unwrap();
        file.seek(io::SeekFrom::Start(length - 3)).await.unwrap();
        use tokio::io::AsyncWriteExt;
        file.write_all(b"end").await.unwrap();
        file.sync_all().await.unwrap();
        drop(file);

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let active = Arc::new(SyncMutex::new(Some(base.clone())));
        let current = active.clone();
        let server = tokio::spawn(serve(listener, address, "secret".into(), move || {
            current.lock().unwrap().clone()
        }));
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let key = super::super::workspace_key(&base);
        let url = format!("http://{address}/secret/{key}/clip%20with%20space.webm");

        let head = client.head(&url).send().await.unwrap();
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers()[header::CONTENT_LENGTH], length.to_string());
        assert_eq!(head.headers()[header::ACCEPT_RANGES], "bytes");

        let response = client
            .get(&url)
            .header(header::RANGE, "bytes=-3")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.bytes().await.unwrap(), &b"end"[..]);
        let response = client
            .get(&url)
            .header(header::RANGE, format!("bytes={length}-"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            response.headers()[header::CONTENT_RANGE],
            format!("bytes */{length}")
        );

        assert_eq!(
            client
                .head(url.replace("/secret/", "/wrong/"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .head(&url)
                .header(header::HOST, "example.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        *active.lock().unwrap() = None;
        assert_eq!(
            client.head(&url).send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        server.abort();
    }
}
