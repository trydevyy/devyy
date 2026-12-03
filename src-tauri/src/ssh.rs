use crate::workspace::{Document, Entry, SearchMatch, SearchOptions, WorkspaceInfo};
use russh::{
    client,
    keys::{self, HashAlg, PrivateKeyWithHashAlg},
    ChannelMsg,
};
use russh_sftp::{
    client::{error::Error as SftpError, SftpSession},
    protocol::{OpenFlags, StatusCode},
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

const TIMEOUT: Duration = Duration::from_secs(25);
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credentials {
    pub host: String,
    pub user: String,
    pub ssh_port: u16,
    pub password: Option<String>,
    pub identity_file: Option<PathBuf>,
    pub passphrase: Option<String>,
    pub fingerprint: Option<String>,
}

/// How Devyy can authenticate against a host without asking the user anything.
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SshAuthMethod {
    /// A private key file is available and is not protected by a passphrase.
    Key,
    /// A private key file is available but needs a passphrase to be unlocked.
    EncryptedKey,
    /// An SSH agent is reachable and holds at least one identity.
    Agent,
    /// No credential is available. The user has to provide a password.
    Password,
}

/// What the desktop app can offer when signing in to a host.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshAuthOptions {
    pub host: String,
    pub user: String,
    pub ssh_port: u16,
    /// The method Devyy will try first.
    pub preferred: SshAuthMethod,
    /// Every method the user may pick from.
    pub available: Vec<SshAuthMethod>,
    /// The key Devyy would use, when one is available.
    pub identity_file: Option<String>,
    /// Whether that key is protected by a passphrase.
    pub key_encrypted: bool,
    /// Whether an SSH agent is reachable.
    pub agent_available: bool,
    /// How many identities the agent holds.
    pub agent_identities: usize,
    /// A short sentence explaining the preferred method to the user.
    pub summary: String,
}

fn default_key_paths() -> Vec<PathBuf> {
    let home = std::env::home_dir().unwrap_or_default().join(".ssh");
    ["id_ed25519", "id_ecdsa", "id_rsa", "id_ed25519_sk"]
        .iter()
        .map(|name| home.join(name))
        .filter(|path| path.is_file())
        .collect()
}

/// Whether a private key needs a passphrase before it can be used.
fn key_is_encrypted(path: &Path) -> bool {
    match keys::load_secret_key(path, None) {
        Err(keys::Error::KeyIsEncrypted) => true,
        _ => false,
    }
}

/// The number of identities an SSH agent is holding, if one is reachable.
async fn agent_identity_count() -> Option<usize> {
    #[cfg(unix)]
    {
        use russh::keys::agent::client::AgentClient;
        let mut agent = AgentClient::connect_env().await.ok()?;
        let identities = agent.request_identities().await.ok()?;
        Some(identities.len())
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Describes how Devyy can sign in to a host so the UI can explain the next
/// step instead of asking for a password that is not needed.
#[tauri::command]
pub async fn ssh_auth_options(
    host: String,
    user: String,
    ssh_port: Option<u16>,
    identity_file: Option<String>,
) -> Result<SshAuthOptions> {
    let ssh_port = ssh_port.unwrap_or(22);
    let chosen = identity_file
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let key = match chosen.clone() {
        Some(path) => path.is_file().then_some(path),
        None => default_key_paths().into_iter().next(),
    };
    let key_encrypted = key.as_deref().is_some_and(key_is_encrypted);
    let agent_identities = agent_identity_count().await.unwrap_or(0);
    let agent_available = agent_identities > 0;

    let mut available = Vec::new();
    if key.is_some() {
        available.push(SshAuthMethod::Key);
        if key_encrypted {
            available.push(SshAuthMethod::EncryptedKey);
        }
    }
    if agent_available {
        available.push(SshAuthMethod::Agent);
    }
    available.push(SshAuthMethod::Password);

    // An agent is the smoothest path because it never needs a passphrase.
    // Otherwise prefer an unencrypted key, then an encrypted key, and only
    // ask for a password when nothing else can be used.
    let preferred = if agent_available {
        SshAuthMethod::Agent
    } else if key_encrypted {
        SshAuthMethod::EncryptedKey
    } else if key.is_some() {
        SshAuthMethod::Key
    } else {
        SshAuthMethod::Password
    };

    let summary = match preferred {
        SshAuthMethod::Agent => {
            "Devyy will use your SSH agent. No password or passphrase is needed.".into()
        }
        SshAuthMethod::Key => {
            "Devyy will sign in with your private key. No password or passphrase is needed.".into()
        }
        SshAuthMethod::EncryptedKey => {
            "Your private key is protected by a passphrase. Enter it once to unlock the key.".into()
        }
        SshAuthMethod::Password => {
            "No private key was found. Enter the account password to sign in.".into()
        }
    };

    Ok(SshAuthOptions {
        host,
        user,
        ssh_port,
        preferred,
        available,
        identity_file: key.map(|path| path.to_string_lossy().into_owned()),
        key_encrypted,
        agent_available,
        agent_identities,
        summary,
    })
}

pub(crate) struct HostCheck {
    host: String,
    port: u16,
    approval: Option<String>,
    notice: Arc<Mutex<Option<String>>>,
}

impl client::Handler for HostCheck {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let key = server_key.public_key();
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let notice = match keys::check_known_hosts(&self.host, self.port, &key) {
            Ok(true) => return Ok(true),
            Ok(false) if self.approval.as_deref() == Some(&fingerprint) => {
                match keys::known_hosts::learn_known_hosts(&self.host, self.port, &key) {
                    Ok(()) => return Ok(true),
                    Err(error) => format!("Could not remember this server: {error}"),
                }
            }
            Ok(false) => format!("SSH_HOST_KEY:{fingerprint}"),
            Err(error) => format!("SSH host key could not be verified: {error}"),
        };
        if let Ok(mut error) = self.notice.lock() {
            *error = Some(notice);
        }
        Ok(false)
    }
}

pub(crate) async fn connect(options: Credentials) -> Result<client::Handle<HostCheck>> {
    if options.host.is_empty()
        || options.host.len() > 253
        || !options
            .host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-_:%".contains(&byte))
        || options.user.trim().is_empty()
        || options.ssh_port == 0
    {
        return Err("Enter a host, a username, and a valid SSH port.".into());
    }
    let notice = Arc::new(Mutex::new(None));
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        ..Default::default()
    });
    let handler = HostCheck {
        host: options.host.clone(),
        port: options.ssh_port,
        approval: options.fingerprint.clone(),
        notice: notice.clone(),
    };
    let connection = async {
        let mut session =
            client::connect(config, (options.host.as_str(), options.ssh_port), handler)
                .await
                .map_err(|error| {
                    notice
                        .lock()
                        .ok()
                        .and_then(|mut text| text.take())
                        .unwrap_or_else(|| {
                            format!("Could not connect to {}: {error}", options.host)
                        })
                })?;
        let authenticated = authenticate(&mut session, &options).await?;
        if !authenticated {
            return Err(
                "SSH_AUTH:Sign-in failed. Check the username, password, or private key.".into(),
            );
        }
        Ok(session)
    };
    tokio::time::timeout(TIMEOUT, connection)
        .await
        .map_err(|_| "The SSH connection timed out.".to_string())?
}

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// Tries every credential the user supplied and reports which one worked.
///
/// The order mirrors what a person expects: an explicit password first, then
/// the SSH agent, then the private key on disk. The agent is preferred over a
/// key file because it never needs a passphrase.
async fn authenticate(
    session: &mut client::Handle<HostCheck>,
    options: &Credentials,
) -> Result<bool> {
    if let Some(password) = options.password.clone().filter(|value| !value.is_empty()) {
        return Ok(session
            .authenticate_password(&options.user, password)
            .await
            .map_err(message)?
            .success());
    }

    let hash = session
        .best_supported_rsa_hash()
        .await
        .map_err(message)?
        .flatten();

    // An SSH agent already holds unlocked keys, so no passphrase is needed.
    if let Ok(true) = authenticate_with_agent(session, options, hash).await {
        return Ok(true);
    }

    let paths = if let Some(path) = options.identity_file.clone() {
        vec![path]
    } else {
        default_key_paths()
    };
    let mut encrypted = false;
    for path in paths {
        let key = match keys::load_secret_key(&path, options.passphrase.as_deref()) {
            Ok(key) => key,
            Err(keys::Error::KeyIsEncrypted) => {
                encrypted = true;
                continue;
            }
            Err(error) if options.passphrase.is_some() => {
                return Err(format!("Could not unlock the SSH key: {error}"))
            }
            Err(_) => continue,
        };
        if session
            .authenticate_publickey(
                &options.user,
                PrivateKeyWithHashAlg::new(Arc::new(key), hash),
            )
            .await
            .map_err(message)?
            .success()
        {
            return Ok(true);
        }
    }
    if encrypted && options.passphrase.is_none() {
        return Err(
            "SSH_AUTH:Your private key is protected by a passphrase. Enter the passphrase to unlock it."
                .into(),
        );
    }
    Ok(false)
}

/// Signs in with an identity held by the SSH agent.
#[cfg(unix)]
async fn authenticate_with_agent(
    session: &mut client::Handle<HostCheck>,
    options: &Credentials,
    hash: Option<HashAlg>,
) -> Result<bool> {
    use russh::keys::agent::client::AgentClient;
    let mut agent = match AgentClient::connect_env().await {
        Ok(agent) => agent,
        Err(_) => return Ok(false),
    };
    let identities = match agent.request_identities().await {
        Ok(identities) => identities,
        Err(_) => return Ok(false),
    };
    for identity in identities {
        let key = match &identity {
            russh::keys::agent::AgentIdentity::PublicKey { key, .. } => key.clone(),
            russh::keys::agent::AgentIdentity::Certificate { certificate, .. } => {
                russh::keys::PublicKey::new(certificate.public_key().clone(), "")
            }
        };
        let result = session
            .authenticate_publickey_with(&options.user, key, hash, &mut agent)
            .await;
        if let Ok(result) = result {
            if result.success() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(not(unix))]
async fn authenticate_with_agent(
    _session: &mut client::Handle<HostCheck>,
    _options: &Credentials,
    _hash: Option<HashAlg>,
) -> Result<bool> {
    Ok(false)
}

pub(crate) struct SshWorkspace {
    pub session: client::Handle<HostCheck>,
    files: SftpSession,
    folder: String,
    pub label: String,
}

static WORKSPACES: Mutex<Vec<(PathBuf, Arc<SshWorkspace>)>> = Mutex::new(Vec::new());

pub(crate) fn workspace(path: &Path) -> Option<Arc<SshWorkspace>> {
    let current = WORKSPACES.lock().ok()?;
    current
        .iter()
        .find(|(root, _)| path.starts_with(root))
        .map(|(_, ssh)| Arc::clone(ssh))
}

fn join(base: &str, part: &str) -> String {
    format!("{}/{part}", base.trim_end_matches('/'))
}

fn relative(path: &str) -> Result<&str> {
    if path.is_empty()
        || path.contains(['\\', ':', '\0'])
        || path.split('/').any(|part| matches!(part, "." | ".." | ""))
    {
        return Err("Choose a path inside the SSH workspace.".into());
    }
    Ok(path)
}

pub(crate) fn release(path: &Path) {
    if let Ok(mut registry) = WORKSPACES.lock() {
        registry.retain(|(root, _)| root != path);
    }
}

#[tauri::command]
pub fn ssh_release_workspace(path: String, active: tauri::State<'_, crate::workspace::Workspace>) {
    let path = Path::new(&path);
    if crate::workspace::root(&active).ok().as_deref() != Some(path) {
        release(path);
    }
}

#[tauri::command]
pub async fn ssh_open_workspace(
    options: Credentials,
    remote_path: String,
    label: Option<String>,
) -> Result<String> {
    let label = label
        .filter(|label| !label.trim().is_empty())
        .unwrap_or_else(|| format!("{}@{}", options.user, options.host));
    let session = connect(options).await?;
    let channel = session.channel_open_session().await.map_err(message)?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(message)?;
    let files = SftpSession::new(channel.into_stream())
        .await
        .map_err(message)?;
    files.set_timeout(15);
    let path = remote_path.trim();
    let path = path.strip_prefix("~/").unwrap_or(path);
    let path = if matches!(path, "" | "~") { "." } else { path };
    let folder_error = |error| match error {
        SftpError::Status(status)
            if status.status_code == StatusCode::NoSuchFile && path != "." =>
        {
            format!("SSH_FOLDER:The SSH server could not find the project folder {path}.")
        }
        error => format!("Could not open the SSH project folder {path}: {error}"),
    };
    let folder = files.canonicalize(path).await.map_err(folder_error)?;
    if !files
        .metadata(&folder)
        .await
        .map_err(folder_error)?
        .is_dir()
    {
        return Err(if path == "." {
            "The SSH home directory is unavailable.".into()
        } else {
            format!("SSH_FOLDER:The SSH project path {path} is not a folder.")
        });
    }
    let key = std::env::temp_dir()
        .join("devyy-ssh")
        .join(uuid::Uuid::new_v4().to_string());
    let ssh = Arc::new(SshWorkspace {
        session,
        files,
        folder,
        label,
    });
    WORKSPACES.lock().map_err(message)?.push((key.clone(), ssh));
    Ok(crate::workspace::display_path(&key))
}

impl SshWorkspace {
    async fn checked(&self, path: &str) -> Result<String> {
        if path.is_empty() {
            return Ok(self.folder.clone());
        }
        let path = join(&self.folder, relative(path)?);
        let actual = self.files.canonicalize(&path).await.map_err(message)?;
        if actual != self.folder && !actual.starts_with(&join(&self.folder, "")) {
            return Err("This path points outside the SSH workspace.".into());
        }
        Ok(path)
    }

    async fn destination(&self, path: &str) -> Result<String> {
        let path = relative(path)?;
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
        Ok(join(&self.checked(parent).await?, name))
    }

    pub async fn directory(&self, path: &str) -> Result<Vec<Entry>> {
        Ok(self
            .directory_rows(path)
            .await?
            .into_iter()
            .map(|(entry, _)| entry)
            .collect())
    }

    async fn directory_rows(&self, path: &str) -> Result<Vec<(Entry, bool)>> {
        use futures_util::{stream, StreamExt};

        let mut rows = Vec::new();
        let mut links = Vec::new();
        for item in self
            .files
            .read_dir(self.checked(path).await?)
            .await
            .map_err(message)?
        {
            let name = item.file_name();
            if relative(&name).is_err() || name == ".git" {
                continue;
            }
            let kind = item.file_type();
            let entry = Entry {
                path: if path.is_empty() {
                    name.clone()
                } else {
                    join(path, &name)
                },
                name,
                directory: kind.is_dir(),
            };
            if kind.is_symlink() {
                links.push(entry);
            } else {
                rows.push((entry, false));
            }
        }
        let mut links = stream::iter(links)
            .map(|mut entry| async move {
                if let Ok(path) = self.checked(&entry.path).await {
                    entry.directory = self.files.metadata(path).await.is_ok_and(|m| m.is_dir());
                }
                (entry, true)
            })
            .buffer_unordered(8);
        while let Some(row) = links.next().await {
            rows.push(row);
        }
        rows.sort_by_cached_key(|(entry, _)| (!entry.directory, entry.name.to_lowercase()));
        Ok(rows)
    }

    pub async fn entries(&self, depth: usize, limit: usize) -> Result<Vec<Entry>> {
        self.entries_at("", depth, limit).await
    }

    pub async fn entries_at(&self, path: &str, depth: usize, limit: usize) -> Result<Vec<Entry>> {
        use futures_util::future::join_all;
        // Pipeline a bounded number of independent directory reads on one SFTP session.
        const READ_AHEAD: usize = 8;
        let mut queue = std::collections::VecDeque::from([(path.to_owned(), depth)]);
        let mut entries = Vec::new();
        while !queue.is_empty() && entries.len() < limit {
            let count = queue.len().min(READ_AHEAD);
            // Finish the batch before returning so open directory handles are closed.
            let reads = join_all(
                queue
                    .drain(..count)
                    .map(|(path, depth)| async move { (self.directory_rows(&path).await, depth) }),
            )
            .await;
            for (rows, depth) in reads {
                for (row, is_link) in rows? {
                    if depth > 1
                        && row.directory
                        && !is_link
                        && !matches!(
                            row.name.as_str(),
                            "node_modules"
                                | "target"
                                | ".next"
                                | "dist"
                                | ".venv"
                                | "vendor"
                                | "build"
                        )
                    {
                        queue.push_back((row.path.clone(), depth - 1));
                    }
                    entries.push(row);
                    if entries.len() >= limit {
                        return Ok(entries);
                    }
                }
            }
        }
        Ok(entries)
    }

    pub async fn info(&self, path: &Path, depth: usize, limit: usize) -> Result<WorkspaceInfo> {
        Ok(WorkspaceInfo {
            root: crate::workspace::display_path(path),
            name: self.label.clone(),
            files: self.entries(depth, limit).await?,
            logo: None,
            remote_path: Some(self.folder.clone()),
        })
    }

    async fn read_at(&self, path: &str, max: u64) -> Result<Vec<u8>> {
        self.read_bounded(path, max, "This file exceeds the preview or editing limit.")
            .await
    }

    async fn read_bounded(&self, path: &str, max: u64, limit_error: &str) -> Result<Vec<u8>> {
        let mut data = Vec::new();
        let mut file = self.files.open(path).await.map_err(message)?;
        let read = async {
            let metadata = file.metadata().await.map_err(message)?;
            if !metadata.is_regular() {
                return Err("Only regular files can be read".into());
            }
            if metadata.len() > max {
                return Err(limit_error.into());
            }
            (&mut file)
                .take(max + 1)
                .read_to_end(&mut data)
                .await
                .map_err(message)?;
            Ok::<_, String>(())
        }
        .await;
        let close = file.shutdown().await;
        read?;
        close.map_err(message)?;
        if data.len() as u64 > max {
            return Err(limit_error.into());
        }
        Ok(data)
    }

    pub async fn bytes(&self, path: &str, max: u64) -> Result<Vec<u8>> {
        self.read_at(&self.checked(path).await?, max).await
    }

    pub(crate) async fn open_media(&self, path: &str) -> Result<russh_sftp::client::fs::File> {
        let path = self.checked(path).await?;
        let metadata = self.files.metadata(&path).await.map_err(message)?;
        if !metadata.is_regular() {
            return Err("Only regular files can be previewed".into());
        }
        self.files.open(path).await.map_err(message)
    }

    pub async fn binary_page(
        &self,
        path: &str,
        requested: u64,
    ) -> Result<crate::workspace::BinaryPage> {
        use crate::workspace::{hex_page_offset, BinaryPage, HEX_PAGE_SIZE};
        let path = self.checked(path).await?;
        let metadata = self.files.metadata(&path).await.map_err(message)?;
        if !metadata.is_regular() {
            return Err("Only regular files can be previewed".into());
        }
        let size = metadata.len();
        let offset = hex_page_offset(requested, size);
        let mut file = self.files.open(path).await.map_err(message)?;
        let mut bytes = Vec::new();
        let read = async {
            file.seek(std::io::SeekFrom::Start(offset)).await?;
            (&mut file)
                .take(HEX_PAGE_SIZE)
                .read_to_end(&mut bytes)
                .await
        }
        .await;
        let close = file.shutdown().await;
        read.map_err(message)?;
        close.map_err(message)?;
        Ok(BinaryPage {
            offset,
            size,
            bytes,
        })
    }

    fn stamp(data: &[u8]) -> String {
        format!(
            "{:x?}",
            ring::digest::digest(&ring::digest::SHA256, data).as_ref()
        )
    }

    pub async fn read(&self, path: &str) -> Result<Document> {
        let path = self.checked(path).await?;
        let data = self
            .read_bounded(&path, 5_000_000, crate::workspace::LARGE_FILE)
            .await?;
        let modified = Self::stamp(&data);
        let content =
            String::from_utf8(data).map_err(|_| crate::workspace::BINARY_FILE.to_string())?;
        if content.contains('\0') {
            return Err(crate::workspace::BINARY_FILE.into());
        }
        Ok(Document { content, modified })
    }

    pub async fn write(&self, path: &str, content: &str, expected: &str) -> Result<String> {
        let new = expected == "devyy:new";
        let path = if new {
            self.destination(path).await?
        } else {
            self.checked(path).await?
        };
        if !new && Self::stamp(&self.read_at(&path, 5_000_000).await?) != expected {
            return Err("The file changed on the server. Reopen it before saving.".into());
        }
        let flags = if new {
            OpenFlags::CREATE | OpenFlags::EXCLUDE
        } else {
            OpenFlags::TRUNCATE
        };
        let mut file = self
            .files
            .open_with_flags(path, OpenFlags::WRITE | flags)
            .await
            .map_err(message)?;
        file.write_all(content.as_bytes()).await.map_err(message)?;
        file.shutdown().await.map_err(message)?;
        Ok(Self::stamp(content.as_bytes()))
    }

    pub async fn create(&self, path: &str, directory: bool) -> Result<()> {
        let path = relative(path)?;
        let mut prefix = String::new();
        if let Some((parent, _)) = path.rsplit_once('/') {
            for segment in parent.split('/') {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(segment);
                let destination = self.destination(&prefix).await?;
                if let Err(error) = self.files.create_dir(&destination).await {
                    match self.checked(&prefix).await {
                        Ok(checked)
                            if self
                                .files
                                .metadata(&checked)
                                .await
                                .is_ok_and(|m| m.is_dir()) => {}
                        _ => return Err(message(error)),
                    }
                }
            }
        }
        if directory {
            self.files
                .create_dir(self.destination(path).await?)
                .await
                .map_err(message)
        } else {
            self.write(path, "", "devyy:new").await.map(|_| ())
        }
    }

    pub async fn rename(&self, path: &str, new_path: &str) -> Result<()> {
        let (from, to) = tokio::try_join!(self.destination(path), self.destination(new_path))?;
        if self.files.symlink_metadata(&to).await.is_ok() {
            return Err("A file already exists at that path.".into());
        }
        self.files.rename(from, to).await.map_err(message)
    }

    pub async fn delete(&self, path: &str) -> Result<()> {
        let path = self.destination(path).await?;
        let mut pending = vec![(path, false)];
        while let Some((path, visited)) = pending.pop() {
            if !self
                .files
                .symlink_metadata(&path)
                .await
                .map_err(message)?
                .is_dir()
            {
                self.files.remove_file(path).await.map_err(message)?;
            } else if visited {
                self.files.remove_dir(path).await.map_err(message)?;
            } else {
                let children = self.files.read_dir(&path).await.map_err(message)?;
                pending.push((path, true));
                for child in children {
                    relative(&child.file_name())?;
                    pending.push((child.path(), false));
                }
            }
        }
        Ok(())
    }

    pub async fn search(&self, options: SearchOptions) -> Result<Vec<SearchMatch>> {
        if options.query.is_empty() {
            return Ok(Vec::new());
        }
        let needle = if options.case_sensitive {
            options.query
        } else {
            options.query.to_lowercase()
        };
        let mut matches = Vec::new();
        for file in self
            .entries(20, 30_000)
            .await?
            .into_iter()
            .filter(|entry| !entry.directory)
        {
            let Ok(bytes) = self.bytes(&file.path, 1_000_000).await else {
                continue;
            };
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            if text.contains('\0') {
                continue;
            }
            for (line, text) in text.lines().enumerate() {
                let lower;
                let hay = if options.case_sensitive {
                    text
                } else {
                    lower = text.to_lowercase();
                    &lower
                };
                if let Some(column) = hay.find(&needle) {
                    matches.push(SearchMatch {
                        path: file.path.clone(),
                        line: line + 1,
                        text: text.chars().take(500).collect(),
                        column,
                    });
                    if matches.len() == 500 {
                        return Ok(matches);
                    }
                }
            }
        }
        Ok(matches)
    }

    pub async fn ensure_parent(&self, path: &str) -> Result<()> {
        let path = relative(path)?;
        let Some((parent, _)) = path.rsplit_once('/') else {
            return Ok(());
        };
        let mut prefix = String::new();
        for dir in parent.split('/') {
            prefix = if prefix.is_empty() {
                dir.to_owned()
            } else {
                join(&prefix, dir)
            };
            if !self.exists(&prefix).await? {
                self.create(&prefix, true).await?;
            }
        }
        Ok(())
    }

    pub async fn exists(&self, path: &str) -> Result<bool> {
        self.files
            .try_exists(self.destination(path).await?)
            .await
            .map_err(message)
    }

    pub(crate) fn project_name(&self) -> &str {
        self.folder
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|name| !name.is_empty())
            .unwrap_or("Remote project")
    }

    pub fn relative_to(&self, path: &Path) -> String {
        let registry = WORKSPACES.lock().unwrap_or_else(|error| error.into_inner());
        registry
            .iter()
            .find_map(|(root, _)| path.strip_prefix(root).ok())
            .map(|relative| relative.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default()
    }

    pub fn run_blocking(
        &self,
        script: &str,
        report: impl FnMut(String),
    ) -> Result<std::process::Output> {
        let (code, stdout, stderr) =
            tauri::async_runtime::block_on(self.run_with_output("", script, report))?;
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;
        #[cfg(unix)]
        let code = (code as i32) << 8;
        Ok(std::process::Output {
            status: std::process::ExitStatus::from_raw(code),
            stdout,
            stderr,
        })
    }

    pub fn shell_command(&self, cwd: &str, command: &str) -> String {
        let path = if cwd.is_empty() {
            self.folder.clone()
        } else {
            join(&self.folder, cwd)
        };
        format!("cd {} && {command}", quote(&path))
    }

    pub async fn run(&self, cwd: &str, script: &str) -> Result<(u32, Vec<u8>, Vec<u8>)> {
        self.run_with_output(cwd, script, |_| {}).await
    }

    async fn run_with_output(
        &self,
        cwd: &str,
        script: &str,
        mut report: impl FnMut(String),
    ) -> Result<(u32, Vec<u8>, Vec<u8>)> {
        if !cwd.is_empty() {
            self.checked(cwd).await?;
        }
        let mut channel = self.session.channel_open_session().await.map_err(message)?;
        channel
            .exec(true, self.shell_command(cwd, script))
            .await
            .map_err(message)?;
        channel.eof().await.map_err(message)?;
        let result = tokio::time::timeout(Duration::from_secs(30), async {
            let (mut exit, mut stdout, mut stderr) = (None, Vec::new(), Vec::new());
            fn report_tail(stdout: &[u8], stderr: &[u8], report: &mut impl FnMut(String)) {
                let out = String::from_utf8_lossy(&stdout[stdout.len().saturating_sub(2048)..]);
                let err = String::from_utf8_lossy(&stderr[stderr.len().saturating_sub(2048)..]);
                if err.is_empty() {
                    report(out.into_owned());
                } else {
                    report(format!("{out}\n{err}"));
                }
            }
            let mut last_size = 0;
            let mut next_report = std::time::Instant::now();
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => exit = Some(exit_status),
                    _ => {}
                }
                if stdout.len() + stderr.len() > 16 * 1024 * 1024 {
                    return Err("Remote command output exceeded 16 MiB.".into());
                }
                let size = stdout.len() + stderr.len();
                if size != last_size && std::time::Instant::now() >= next_report {
                    report_tail(&stdout, &stderr, &mut report);
                    last_size = size;
                    next_report = std::time::Instant::now() + Duration::from_millis(240);
                }
            }
            if stdout.len() + stderr.len() != last_size {
                report_tail(&stdout, &stderr, &mut report);
            }
            Ok((
                exit.ok_or("The SSH command did not return an exit status.")?,
                stdout,
                stderr,
            ))
        })
        .await;
        let _ = channel.close().await;
        result.map_err(|_| "The SSH command timed out after 30 seconds.".to_string())?
    }
}

pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace(char::from(39), "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn default_keys_are_only_the_ones_that_exist() {
        let keys = default_key_paths();
        assert!(keys.iter().all(|path| path.is_file()));
        assert!(keys
            .iter()
            .all(|path| path.parent().is_some_and(|parent| parent.ends_with(".ssh"))));
    }

    #[test]
    fn an_encrypted_key_is_reported_as_encrypted() {
        let base = std::env::temp_dir().join(format!("devyy-ssh-key-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let path = base.join("id_ed25519");
        // An OpenSSH key protected by the passphrase "test".
        fs::write(
            &path,
            "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jYmMAAAAGYmNyeXB0AAAAGAAAABDLGyfA39\nJ2FcJygtYqi5ISAAAAEAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIN+Wjn4+4Fcvl2Jl\nKpggT+wCRxpSvtqqpVrQrKN1/A22AAAAkOHDLnYZvYS6H9Q3S3Nk4ri3R2jAZlQlBbUos5\nFkHpYgNw65KCWCTXtP7ye2czMC3zjn2r98pJLobsLYQgRiHIv/CUdAdsqbvMPECB+wl/UQ\ne+JpiSq66Z6GIt0801skPh20jxOO3F52SoX1IeO5D5PXfZrfSZlw6S8c7bwyp2FHxDewRx\n7/wNsnDM0T7nLv/Q==\n-----END OPENSSH PRIVATE KEY-----\n",
        )
        .unwrap();
        assert!(key_is_encrypted(&path));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_missing_key_is_not_reported_as_encrypted() {
        assert!(!key_is_encrypted(Path::new(
            "/devyy/does-not-exist/id_ed25519"
        )));
    }
}
