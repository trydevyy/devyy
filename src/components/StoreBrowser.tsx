import { useConfirm } from "./ui/Confirm";
import { languageCatalogCache } from "../lib/catalogCache";
import { useCachedRead } from "../lib/useCachedRead";
import { useEffect, useState, type ReactNode } from "react";
import Skeleton from "./ui/Skeleton";
import { ArrowUpRight, Check, Download, Search, Plug } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  installStoreLanguage,
  languageCatalog,
  useStoreInstallId,
  storeOrigin,
} from "../lib/store";
import { InstallProgress } from "./ExtensionProgress";
import { native } from "../lib/native";
import { readLanguageServers, type ServerConfig } from "../lib/languageServers";

const pageSize = 12;

export default function StoreBrowser({
  configured,
}: {
  configured: ReactNode;
}) {
  const confirm = useConfirm();
  const [tab, setTab] = useState<"browse" | "local">("browse");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [actionError, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const installing = useStoreInstallId("language");
  const [servers, setServers] = useState<ServerConfig[]>([]);
  useEffect(() => {
    if (!native || tab !== "browse") return;
    let active = true;
    const load = () =>
      void readLanguageServers()
        .then((entries) => {
          if (active) setServers(entries);
        })
        .catch(() => {});
    load();
    window.addEventListener("devyy-language-servers-changed", load);
    return () => {
      active = false;
      window.removeEventListener("devyy-language-servers-changed", load);
    };
  }, [tab]);
  const {
    data,
    loading,
    error: catalogError,
    retry,
  } = useCachedRead(languageCatalogCache, "", languageCatalog, {
    enabled: native && tab === "browse",
  });
  const languages = data ?? [];
  const error = actionError || catalogError;

  const matching = languages.filter((item) =>
    `${item.name} ${item.languages.join(" ")}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  const url = `${storeOrigin}/?view=language-servers`;
  return (
    <section className="settings-store" aria-label="Language server store">
      <div className="extensions-toolbar">
        <div
          className="segmented"
          role="tablist"
          aria-label="Language server store"
        >
          <button
            role="tab"
            aria-selected={tab === "browse"}
            onClick={() => setTab("browse")}
          >
            Browse
          </button>
          <button
            role="tab"
            aria-selected={tab === "local"}
            onClick={() => setTab("local")}
          >
            Configured
          </button>
        </div>
        <button
          className="setting-action"
          onClick={() =>
            native
              ? void run(() => openUrl(url))
              : window.open(url, "_blank", "noopener,noreferrer")
          }
        >
          Open website <ArrowUpRight size={13} />
        </button>
      </div>
      {error && (
        <p className="settings-note" role="alert">
          {error}
        </p>
      )}
      {tab === "local" ? (
        configured
      ) : !native ? (
        <p className="settings-note">
          Open the desktop app to install from the Store.
        </p>
      ) : (
        <>
          <label className="extensions-search">
            <Search size={14} />
            <input
              type="search"
              value={query}
              placeholder="Search languages and servers"
              aria-label="Search languages and servers"
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
          </label>
          {error && (
            <button className="setting-action" onClick={retry}>
              Try again
            </button>
          )}
          {loading ? (
            <Skeleton
              variant="servers"
              count={12}
              label="Loading language servers"
            />
          ) : (
            <ul className="settings-store-list">
              {matching
                .slice(page * pageSize, (page + 1) * pageSize)
                .map((item) => {
                  const installed = item.languages.map((language) =>
                    servers.find(
                      (server) =>
                        server.storeId === item.id &&
                        server.language === language,
                    ),
                  );
                  const configured =
                    installed.length > 0 && installed.every(Boolean);
                  const update =
                    configured &&
                    !!item.version &&
                    installed.some(
                      (server) =>
                        server?.storeVersion &&
                        server.storeVersion !== item.version,
                    );
                  return (
                    <li className="desktop-store-card" key={item.id}>
                      <div className="desktop-store-card-heading">
                        <Plug size={20} aria-hidden="true" />
                        <img
                          className="settings-store-icon"
                          onError={(event) => {
                            event.currentTarget.hidden = true;
                          }}
                          src={`${import.meta.env.BASE_URL}file-icons/${item.icon === "code" ? "file" : encodeURIComponent(item.icon)}.svg`}
                          alt=""
                          loading="lazy"
                        />
                        <span>
                          <strong>{item.name}</strong>
                          <small>{item.languages.join(", ")}</small>
                        </span>
                      </div>
                      <p className="settings-note">
                        {item.installer === "path"
                          ? "Use an existing installation"
                          : `Install with ${item.installer}`}
                      </p>
                      <button
                        className="setting-action"
                        aria-busy={installing === item.id}
                        disabled={
                          busy || !!installing || (configured && !update)
                        }
                        onClick={() =>
                          void run(() => installStoreLanguage(item, confirm))
                        }
                      >
                        {configured && !update ? (
                          <Check size={13} />
                        ) : (
                          <Download size={13} />
                        )}{" "}
                        {update
                          ? "Update"
                          : configured
                            ? "Configured"
                            : item.installer === "path"
                              ? "Configure"
                              : "Install"}
                      </button>
                      {installing === item.id && (
                        <InstallProgress
                          name={item.name}
                          status={
                            item.installer === "path"
                              ? "Configuring…"
                              : "Installing…"
                          }
                        />
                      )}
                    </li>
                  );
                })}
            </ul>
          )}
          {!loading && !error && !matching.length && (
            <p className="settings-note">No matching entries.</p>
          )}
          {(page > 0 || matching.length > (page + 1) * pageSize) && (
            <div className="settings-store-pages">
              <button
                className="setting-action"
                disabled={page === 0 || loading}
                onClick={() => setPage((value) => value - 1)}
              >
                Previous
              </button>
              <button
                className="setting-action"
                disabled={loading || matching.length <= (page + 1) * pageSize}
                onClick={() => setPage((value) => value + 1)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
