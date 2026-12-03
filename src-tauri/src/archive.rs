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
    format!("Could not extract ZIP: {cause}")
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

fn extract(base: &Path, relative: &str) -> Result<String, String> {
    let requested = crate::workspace::resolve(base, relative, false)?;
    let parent = requested
        .parent()
        .ok_or_else(|| error("the archive has no parent folder"))?;
    let stem = requested
        .file_stem()
        .and_then(|part| part.to_str())
        .unwrap_or("archive");
    let stem = if entry_path(stem).is_ok() {
        stem
    } else {
        "archive"
    };
    if !requested.is_file() {
        return Err(error("only regular archive files can be opened"));
    }
    let staging = tempfile::Builder::new()
        .prefix(".devyy-zip-")
        .tempdir_in(parent)
        .map_err(error)?;
    unpack(File::open(&requested).map_err(error)?, staging.path())?;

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
                return Ok(crate::workspace::display_path(
                    target.strip_prefix(base).map_err(error)?,
                )
                .replace('\\', "/"));
            }
            Err(cause) if cause.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(cause) => return Err(error(cause)),
        }
    }
    Err(error("could not choose an unused folder name"))
}

#[tauri::command]
pub async fn extract_workspace_zip(
    path: String,
    state: State<'_, crate::workspace::Workspace>,
) -> Result<String, String> {
    let base = crate::workspace::root(&state)?;
    if crate::ssh::workspace(&base).is_some() {
        return Err("ZIP extraction is available in local workspaces.".into());
    }
    if !path
        .rsplit('.')
        .next()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"))
    {
        return Err(error("choose a .zip file"));
    }
    tauri::async_runtime::spawn_blocking(move || extract(&base, &path))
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
    fn zip_extracts_to_an_unused_sibling_folder() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        fs::create_dir(base.join("sample")).unwrap();
        fs::write(base.join("sample/existing"), b"keep").unwrap();
        archive(&base, &[("nested/file.txt", b"hello")]);
        assert_eq!(extract(&base, "sample.zip").unwrap(), "sample (2)");
        assert_eq!(
            fs::read(base.join("sample (2)/nested/file.txt")).unwrap(),
            b"hello"
        );
        assert_eq!(fs::read(base.join("sample/existing")).unwrap(), b"keep");
    }

    #[test]
    fn unsafe_entry_leaves_no_extracted_folder() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        archive(&base, &[("good.txt", b"hello"), ("../outside.txt", b"bad")]);
        assert!(extract(&base, "sample.zip").is_err());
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
