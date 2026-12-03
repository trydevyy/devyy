use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use tauri::http::{header, Request, Response, StatusCode};

#[path = "media_http.rs"]
mod media_http;
pub use media_http::MediaServer;

const CHUNK_BYTES: u64 = 2 * 1024 * 1024;

pub fn content_type(path: &Path) -> Option<&'static str> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "ogg" | "oga" | "opus" => "audio/ogg",
            "m4a" => "audio/mp4",
            "flac" => "audio/flac",
            "mp4" | "m4v" => "video/mp4",
            "webm" => "video/webm",
            "ogv" => "video/ogg",
            "mov" => "video/quicktime",
            "mkv" => "video/x-matroska",
            _ => return None,
        },
    )
}

pub fn workspace_key(base: &Path) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(ring::digest::digest(
        &ring::digest::SHA256,
        crate::workspace::display_path(base).as_bytes(),
    ))
}

fn range(value: &str, len: u64, max_bytes: u64) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    if len == 0 {
        return None;
    }
    let (start, end) = if start.is_empty() {
        let count = end.parse::<u64>().ok()?.min(max_bytes);
        if count == 0 {
            return None;
        }
        (len.saturating_sub(count), len - 1)
    } else {
        let start = start.parse::<u64>().ok()?;
        let end = if end.is_empty() {
            len - 1
        } else {
            end.parse::<u64>().ok()?.min(len - 1)
        };
        (start, end)
    };
    (start <= end && start < len).then(|| (start, end.min(start.saturating_add(max_bytes - 1))))
}

pub fn response(base: &Path, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    serve(base, request).unwrap_or_else(|status| {
        Response::builder()
            .status(status)
            .body(Vec::new())
            .expect("valid empty response")
    })
}

fn serve(base: &Path, request: &Request<Vec<u8>>) -> Result<Response<Vec<u8>>, StatusCode> {
    let head = request.method() == "HEAD";
    if request.method() != "GET" && !head {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let path = percent_encoding::percent_decode_str(request.uri().path().trim_start_matches('/'))
        .decode_utf8()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let (key, relative) = path
        .trim_start_matches('/')
        .split_once('/')
        .ok_or(StatusCode::NOT_FOUND)?;
    if key != workspace_key(base) {
        return Err(StatusCode::NOT_FOUND);
    }
    let file =
        crate::workspace::resolve(base, relative, false).map_err(|_| StatusCode::NOT_FOUND)?;
    let mime = content_type(&file).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
    let meta = file.metadata().map_err(|_| StatusCode::NOT_FOUND)?;
    if !meta.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }
    let len = meta.len();
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let requested = request.headers().get(header::RANGE);
    let bounds = match requested {
        Some(value) => value
            .to_str()
            .ok()
            .and_then(|value| range(value, len, CHUNK_BYTES)),
        None if len > CHUNK_BYTES && !head => Some((0, CHUNK_BYTES - 1)),
        None => None,
    };
    if requested.is_some() && bounds.is_none() {
        return response
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }
    let (start, size) = if let Some((start, end)) = bounds {
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
        (start, end - start + 1)
    } else {
        (0, len)
    };
    let mut bytes = Vec::new();
    if !head {
        let mut file = File::open(file).map_err(|_| StatusCode::NOT_FOUND)?;
        file.seek(SeekFrom::Start(start))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        file.take(size)
            .read_to_end(&mut bytes)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if bytes.len() as u64 != size {
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
    }
    response
        .header(header::CONTENT_LENGTH, size)
        .body(bytes)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn serves_bounded_ranges_and_rejects_other_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        std::fs::write(base.join("clip.mp4"), b"abcdef").unwrap();
        let request = Request::builder()
            .uri(format!("/{}/clip.mp4", workspace_key(&base)))
            .header(header::RANGE, "bytes=2-4")
            .body(Vec::new())
            .unwrap();
        let result = response(&base, &request);
        assert_eq!(result.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(result.headers()[header::CONTENT_RANGE], "bytes 2-4/6");
        assert_eq!(result.body(), b"cde");
        let other = tempfile::tempdir().unwrap();
        assert_eq!(
            response(other.path(), &request).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn rejects_invalid_and_caps_long_ranges() {
        assert_eq!(range("bytes=9999-", 10, CHUNK_BYTES), None);
        assert_eq!(range("bytes=0-1,4-5", 10, CHUNK_BYTES), None);
        assert_eq!(range("bytes=-3", 10, CHUNK_BYTES), Some((7, 9)));
        assert_eq!(
            range("bytes=1-", CHUNK_BYTES * 3, CHUNK_BYTES),
            Some((1, CHUNK_BYTES))
        );
    }
}
