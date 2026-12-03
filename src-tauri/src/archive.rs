use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use tauri::State;

const MAX_COMPRESSED: u64 = 512 * 1024 * 1024;
const MAX_EXPANDED: u64 = 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;

fn error(cause: impl std::fmt::Display) -> String {
    format!("Could not extract archive: {cause}")
}

fn entry_path(name: &str) -> Result<PathBuf, String> {
    let name = name.strip_suffix('/').unwrap_or(name);
    let valid = !name.is_empty()
        && name.split('/').all(|segment| {
            let stem = segment
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_uppercase();
            !segment.is_empty()
                && !segment.ends_with(['.', ' '])
                && !segment
                    .chars()
                    .any(|c| c.is_control() || r#"\:*?"<>|"#.contains(c))
                && !matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                && !["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|tail| {
                        matches!(
                            tail,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
                })
        });
    if !valid {
        return Err(error("the archive contains an unsafe filename"));
    }
    Ok(PathBuf::from(name))
}

fn unpack(file: File, destination: &Path) -> Result<(), String> {
    if file.metadata().map_err(error)?.len() > MAX_COMPRESSED {
        return Err(error("the archive exceeds 512 MiB"));
    }
    let mut archive = zip::ZipArchive::new(file).map_err(error)?;
    if archive.len() > MAX_ENTRIES {
        return Err(error("the archive has more than 20,000 entries"));
    }
    let mut expanded = 0;
    let mut seen = HashSet::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(error)?;
        let name = entry
            .name()
            .map_err(error)?
            .trim_end_matches('/')
            .to_owned();
        let relative = entry_path(&name)?;
        if entry.is_symlink()
            || entry
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000 | 0o040000))
        {
            return Err(error("links and special files are unsupported"));
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(error("the archive contains duplicate paths"));
        }
        let size = entry.size();
        if size > MAX_EXPANDED - expanded {
            return Err(error("the extracted contents exceed 1 GiB"));
        }
        expanded += size;
        let output = destination.join(&relative);
        if entry.is_dir() {
            if size != 0 {
                return Err(error("a directory entry contains file data"));
            }
            fs::create_dir_all(output).map_err(error)?;
        } else {
            fs::create_dir_all(output.parent().expect("entry has a parent")).map_err(error)?;
            let mut output = File::create_new(output).map_err(error)?;
            let copied =
                io::copy(&mut entry.by_ref().take(size + 1), &mut output).map_err(error)?;
            if copied != size {
                return Err(error("an entry does not match its declared size"));
            }
        }
    }
    Ok(())
}

fn unpack_7z(file: File, destination: &Path) -> Result<(), String> {
    use sevenz_rust2::{ArchiveReader, Password};

    let mut archive =
        ArchiveReader::new_with_memory_limit(file, Password::empty(), 128 * 1024).map_err(error)?;
    archive.set_thread_count(1);
    let entries = &archive.archive().files;
    if entries.len() > MAX_ENTRIES {
        return Err(error("the archive has more than 20,000 entries"));
    }
    let mut seen = HashSet::new();
    let mut expanded = 0;
    for entry in entries {
        let unix_type = (entry.windows_attributes >> 16) & 0o170000;
        if entry.is_anti_item
            || entry.windows_attributes & 0x400 != 0
            || !matches!(unix_type, 0 | 0o100000 | 0o040000)
        {
            return Err(error("links and special entries are unsupported"));
        }
        let name = entry.name.trim_end_matches('/');
        entry_path(name)?;
        if !seen.insert(name.to_lowercase()) {
            return Err(error("the archive contains duplicate paths"));
        }
        if entry.is_directory && entry.size != 0 {
            return Err(error("a directory entry contains file data"));
        }
        if entry.size > MAX_EXPANDED - expanded {
            return Err(error("the extracted contents exceed 1 GiB"));
        }
        expanded += entry.size;
    }
    archive
        .for_each_entries(|entry, reader| {
            let output = destination.join(entry.name.trim_end_matches('/'));
            if entry.is_directory {
                fs::create_dir_all(output)?;
            } else {
                fs::create_dir_all(output.parent().expect("entry has a parent"))?;
                let mut output = File::create_new(output)?;
                let copied = io::copy(&mut reader.take(entry.size + 1), &mut output)?;
                if copied != entry.size {
                    return Err(
                        io::Error::other("an entry does not match its declared size").into(),
                    );
                }
            }
            Ok(true)
        })
        .map_err(error)
}

fn unpack_tar(reader: impl Read, destination: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(reader);
    let mut total = 0;
    let mut seen = HashSet::new();
    for (index, entry) in archive.entries().map_err(error)?.raw(true).enumerate() {
        if index >= MAX_ENTRIES {
            return Err(error("the archive has more than 20,000 entries"));
        }
        let mut entry = entry.map_err(error)?;
        let kind = entry.header().entry_type();
        let name = std::str::from_utf8(&entry.path_bytes())
            .map_err(error)?
            .to_owned();
        if kind.is_dir() && matches!(name.as_str(), "." | "./") && entry.size() == 0 {
            continue;
        }
        let name = name.strip_prefix("./").unwrap_or(&name);
        let relative = entry_path(name)?;
        if !seen.insert(name.trim_end_matches('/').to_lowercase()) {
            return Err(error("the archive contains duplicate paths"));
        }
        let size = entry.size();
        if size > MAX_EXPANDED - total {
            return Err(error("the extracted contents exceed 1 GiB"));
        }
        total += size;
        let output = destination.join(relative);
        if kind.is_dir() && size == 0 {
            fs::create_dir_all(output).map_err(error)?;
        } else if kind.is_file() {
            fs::create_dir_all(output.parent().expect("entry has a parent")).map_err(error)?;
            let mut output = File::create_new(output).map_err(error)?;
            if io::copy(&mut entry, &mut output).map_err(error)? != size {
                return Err(error("an entry does not match its declared size"));
            }
        } else {
            return Err(error(
                "unsupported TAR entry; only regular files and directories are accepted",
            ));
        }
    }
    Ok(())
}

fn unpack_stream(reader: impl Read, destination: &Path) -> Result<(), String> {
    let mut output = File::create_new(destination).map_err(error)?;
    let copied = io::copy(&mut reader.take(MAX_EXPANDED + 1), &mut output).map_err(error)?;
    if copied > MAX_EXPANDED {
        return Err(error("the extracted contents exceed 1 GiB"));
    }
    Ok(())
}

fn extract_at(requested: &Path, workspace: Option<&Path>) -> Result<PathBuf, String> {
    let parent = workspace
        .or_else(|| requested.parent())
        .ok_or_else(|| error("there is no parent folder for the extraction"))?;
    let name = requested
        .file_name()
        .and_then(|part| part.to_str())
        .unwrap_or_default();
    let lower = name.to_ascii_lowercase();
    let suffix = [
        ".tar.gz", ".tar.zst", ".tar.bz2", ".tar.xz", ".tgz", ".tzst", ".tbz2", ".txz", ".tar",
        ".zip", ".7z", ".gz", ".zst", ".bz2", ".xz",
    ]
    .into_iter()
    .find(|suffix| lower.ends_with(suffix))
    .ok_or_else(|| error("supported formats are ZIP, 7z, TAR, GZIP, Zstandard, BZIP2, and XZ"))?;
    let stem = &name[..name.len() - suffix.len()];
    let stem = if entry_path(stem).is_ok() {
        stem
    } else {
        "archive"
    };
    if !requested.is_file() {
        return Err(error("only regular archive files can be opened"));
    }
    let staging = tempfile::Builder::new()
        .prefix(".devyy-archive-")
        .tempdir_in(parent)
        .map_err(error)?;
    let file = File::open(requested).map_err(error)?;
    if file.metadata().map_err(error)?.len() > MAX_COMPRESSED {
        return Err(error("the archive exceeds 512 MiB"));
    }
    let unpack_compressed = |reader: Box<dyn Read>| {
        if matches!(suffix, ".gz" | ".zst" | ".bz2" | ".xz") {
            unpack_stream(reader, &staging.path().join(stem))
        } else {
            unpack_tar(reader, staging.path())
        }
    };
    match suffix {
        ".zip" => unpack(file, staging.path())?,
        ".7z" => unpack_7z(file, staging.path())?,
        ".tar" => unpack_tar(file, staging.path())?,
        ".tgz" | ".tar.gz" | ".gz" => {
            unpack_compressed(Box::new(flate2::read::MultiGzDecoder::new(file)))?
        }
        ".tbz2" | ".tar.bz2" | ".bz2" => {
            unpack_compressed(Box::new(bzip2::read::MultiBzDecoder::new(file)))?
        }
        ".txz" | ".tar.xz" | ".xz" => {
            let stream =
                liblzma::stream::Stream::new_stream_decoder(128 * 1024 * 1024, 0).map_err(error)?;
            unpack_compressed(Box::new(liblzma::read::XzDecoder::new_stream(file, stream)))?
        }
        ".tar.zst" | ".tzst" | ".zst" => {
            let mut reader = zstd::stream::read::Decoder::new(file).map_err(error)?;
            reader.window_log_max(27).map_err(error)?;
            unpack_compressed(Box::new(reader))?;
        }
        _ => unreachable!("suffix came from the supported archive list"),
    }

    for index in 1..=1000 {
        let name = if index == 1 {
            stem.to_owned()
        } else {
            format!("{stem} ({index})")
        };
        let target = parent.join(name);
        match fs::create_dir(&target) {
            Ok(()) => {
                let transfer = (|| {
                    for entry in fs::read_dir(staging.path())? {
                        let entry = entry?;
                        fs::rename(entry.path(), target.join(entry.file_name()))?;
                    }
                    Ok::<_, io::Error>(())
                })();
                if let Err(cause) = transfer {
                    let _ = fs::remove_dir_all(&target);
                    return Err(error(cause));
                }
                return Ok(target);
            }
            Err(cause) if cause.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(cause) => return Err(error(cause)),
        }
    }
    Err(error("could not choose an unused folder name"))
}

#[tauri::command]
pub async fn extract_workspace_archive(
    path: String,
    absolute: bool,
    in_workspace: bool,
    state: State<'_, crate::workspace::Workspace>,
) -> Result<String, String> {
    let workspace = if in_workspace {
        let base = crate::workspace::root(&state)?;
        if crate::ssh::workspace(&base).is_some() {
            return Err("Archive extraction is available for local workspaces.".into());
        }
        Some(base)
    } else {
        None
    };
    let requested = if absolute {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err(error("expected an absolute archive path"));
        }
        path
    } else {
        let base = workspace
            .as_deref()
            .ok_or_else(|| error("open a folder before opening a relative archive path"))?;
        crate::workspace::resolve(base, &path, false)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        extract_at(&requested, workspace.as_deref())
            .map(|target| crate::workspace::display_path(&target))
    })
    .await
    .map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn archive(base: &Path, entries: &[(&str, &[u8])]) {
        let mut zip = zip::ZipWriter::new(File::create(base.join("sample.zip")).unwrap());
        for (name, data) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn seven_zip_extracts_files_and_rejects_traversal() {
        use sevenz_rust2::{ArchiveEntry, ArchiveWriter};
        let temp = tempfile::tempdir().unwrap();
        for (archive, entry) in [
            ("valid.7z", "nested/readme.txt"),
            ("invalid.7z", "../escaped.txt"),
        ] {
            let path = temp.path().join(archive);
            let mut writer = ArchiveWriter::new(File::create(&path).unwrap()).unwrap();
            writer
                .push_archive_entry(ArchiveEntry::new_file(entry), Some(&b"hello"[..]))
                .unwrap();
            writer.finish().unwrap();
            let result = extract_at(&path, None);
            if archive == "valid.7z" {
                assert_eq!(fs::read(result.unwrap().join(entry)).unwrap(), b"hello");
            } else {
                assert!(result.is_err());
                assert!(!temp.path().join("invalid").exists());
                assert!(!temp.path().join("escaped.txt").exists());
            }
        }
    }

    #[test]
    fn zip_extracts_to_an_unused_sibling_folder() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        fs::create_dir(base.join("sample")).unwrap();
        fs::write(base.join("sample/existing"), b"keep").unwrap();
        archive(&base, &[("nested/file.txt", b"hello")]);
        assert_eq!(
            extract_at(&base.join("sample.zip"), None).unwrap(),
            base.join("sample (2)")
        );
        assert_eq!(
            fs::read(base.join("sample (2)/nested/file.txt")).unwrap(),
            b"hello"
        );
        assert_eq!(fs::read(base.join("sample/existing")).unwrap(), b"keep");
    }

    #[test]
    fn zip_extracts_inside_the_workspace_from_a_nested_directory() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let workspace = base.join("project");
        let nested = workspace.join("downloads");
        fs::create_dir_all(&nested).unwrap();
        archive(&nested, &[("hello.txt", b"hello")]);
        assert_eq!(
            extract_at(&nested.join("sample.zip"), Some(&workspace)).unwrap(),
            workspace.join("sample")
        );
        assert_eq!(
            fs::read(workspace.join("sample/hello.txt")).unwrap(),
            b"hello"
        );
        assert!(!nested.join("sample").exists());
    }

    #[test]
    fn compressed_tar_extracts_next_to_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let mut archive = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_ustar();
        header.set_mode(0o644);
        header.set_size(5);
        header.set_cksum();
        archive
            .append_data(&mut header, "hello.txt", &b"hello"[..])
            .unwrap();
        let tar = archive.into_inner().unwrap();
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut bzip = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::default());
        let mut xz = liblzma::write::XzEncoder::new(Vec::new(), 3);
        gzip.write_all(&tar).unwrap();
        bzip.write_all(&tar).unwrap();
        xz.write_all(&tar).unwrap();
        for (name, data) in [
            ("gzip.tar.gz", gzip.finish().unwrap()),
            ("bzip.tar.bz2", bzip.finish().unwrap()),
            ("xz.tar.xz", xz.finish().unwrap()),
            (
                "zstd.tar.zst",
                zstd::stream::encode_all(&tar[..], 1).unwrap(),
            ),
        ] {
            let source = base.join(name);
            fs::write(&source, data).unwrap();
            let folder = extract_at(&source, None).unwrap();
            assert_eq!(folder, base.join(name.split('.').next().unwrap()));
            assert_eq!(fs::read(folder.join("hello.txt")).unwrap(), b"hello");
        }
    }

    #[test]
    fn zstd_and_gzip_streams_extract_single_files() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let zstd_path = base.join("zstd.txt.zst");
        let gzip_path = base.join("gzip.txt.gz");
        zstd::stream::copy_encode(&b"hello"[..], File::create(&zstd_path).unwrap(), 1).unwrap();
        let mut gzip = flate2::write::GzEncoder::new(
            File::create(&gzip_path).unwrap(),
            flate2::Compression::default(),
        );
        gzip.write_all(b"hello").unwrap();
        gzip.finish().unwrap();
        for (path, name) in [(zstd_path, "zstd.txt"), (gzip_path, "gzip.txt")] {
            let folder = extract_at(&path, None).unwrap();
            assert_eq!(folder, base.join(name));
            assert_eq!(fs::read(folder.join(name)).unwrap(), b"hello");
        }
    }

    #[test]
    fn unsafe_entry_leaves_no_extracted_folder() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        archive(&base, &[("good.txt", b"hello"), ("../outside.txt", b"bad")]);
        assert!(extract_at(&base.join("sample.zip"), None).is_err());
        assert_eq!(fs::read_dir(&base).unwrap().count(), 1);
    }

    #[test]
    fn nonportable_and_traversal_paths_are_rejected() {
        for name in [
            "/absolute",
            "a/../b",
            "a//b",
            r"a\b",
            "a:stream",
            "COM1.txt",
            "a/dir.",
        ] {
            assert!(entry_path(name).is_err(), "{name}");
        }
    }
}
