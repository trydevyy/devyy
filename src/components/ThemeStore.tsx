import { AnimatePresence } from "motion/react";
import { installedThemesCache, themeCatalogCache } from "../lib/catalogCache";
import { useCachedRead } from "../lib/useCachedRead";
import { useEffect, useState } from "react";
import Skeleton from "./ui/Skeleton";
import {
  ArrowUpRight,
  BadgeCheck,
  Check,
  Download,
  FolderOpen,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  applyStoreTheme,
  defaultStoreThemes,
  importStoreTheme,
  installedThemes,
  installStoreTheme,
  removeInstalledTheme,
  storeOrigin,
  subscribeInstalled,
  themeCatalog,
  storeThemeDetails,
  useStoreTheme,
  useStoreInstallId,
  type StoreTheme,
  type StoreThemeSummary,
} from "../lib/store";
import { native } from "../lib/native";
import type { Settings } from "../lib/types";
import { InstallProgress } from "./ExtensionProgress";
import ThemeStorePreview from "./ThemeStorePreview";

const pageSize = 24;
function filterThemes<
  T extends { name: string; description: string; author: string },
>(themes: T[], query: string) {
  return themes.filter((theme) =>
    [theme.name, theme.description, theme.author].some((text) =>
      text.toLowerCase().includes(query.toLowerCase()),
    ),
  );
}

export default function ThemeStore({
  base,
  followSystem,
}: {
  base: Settings["theme"];
  followSystem: boolean;
}) {
  const active = useStoreTheme();
  const installing = useStoreInstallId("theme");
  const [tab, setTab] = useState<"browse" | "installed">("browse");
  const [installed, setInstalled] = useState<StoreTheme[]>(() =>
    native ? (installedThemesCache.peek("") ?? []) : [],
  );
  const [loadingInstalled, setLoadingInstalled] = useState(
    () => native && installedThemesCache.peek("") === undefined,
  );
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState<string>();
  const busy = pendingAction !== undefined;
  const [latestThemes, setLatestThemes] = useState<Record<string, StoreTheme>>(
    {},
  );
  const [preview, setPreview] = useState<StoreTheme | StoreThemeSummary>();

  useEffect(() => {
    if (!native) return;
    let current = true;
    let request = 0;
    function refresh() {
      const id = ++request;
      void installedThemes().then(
        (themes) => {
          if (current && id === request) {
            setInstalled(themes);
            setLoadingInstalled(false);
          }
        },
        (error) => {
          if (current && id === request) {
            setActionError(String(error));
            setLoadingInstalled(false);
          }
        },
      );
    }
    const unsubscribe = subscribeInstalled(refresh);
    refresh();
    return () => {
      current = false;
      unsubscribe();
    };
  }, []);

  const search = query.trim();
  const {
    data,
    loading,
    error: catalogError,
    retry,
  } = useCachedRead(
    themeCatalogCache,
    JSON.stringify([search, offset]),
    () => themeCatalog(search, offset),
    { enabled: native && tab === "browse", delay: search ? 180 : 0 },
  );
  const remote = data ?? [];
  const catalogThemes = remote.filter(
    (entry) => !defaultStoreThemes.some((theme) => theme.id === entry.id),
  );
  const defaults = filterThemes(defaultStoreThemes, search);
  const downloaded = filterThemes(installed, search);
  const themes =
    tab === "installed"
      ? [
          ...defaults,
          ...downloaded.map((entry) => ({
            ...(latestThemes[entry.id] ?? entry),
            colors: (latestThemes[entry.id] ?? entry).manifest.colors,
          })),
        ]
      : [
          ...catalogThemes.filter((entry) => entry.creator?.official),
          ...(offset === 0 ? defaults : []),
          ...catalogThemes.filter((entry) => !entry.creator?.official),
        ];
  const pending = tab === "browse" ? loading : loadingInstalled;
  const selected =
    active?.id ??
    defaultStoreThemes.find((theme) => theme.manifest.base === base)?.id;
  function changeTab(next: typeof tab) {
    setTab(next);
    setOffset(0);
    setQuery("");
  }
  async function run(id: string, action: () => void | Promise<void>) {
    if (busy) return;
    setPendingAction(id);
    setActionError("");
    try {
      await action();
    } catch (error) {
      setActionError(String(error));
    } finally {
      setPendingAction(undefined);
    }
  }
  function localTheme(id: string) {
    return [...defaultStoreThemes, ...installed].find(
      (entry) => entry.id === id,
    );
  }
  async function apply(entry: StoreTheme | StoreThemeSummary) {
    const local = localTheme(entry.id);
    if (local && (!entry.version || entry.version === local.version))
      applyStoreTheme(local);
    else await installStoreTheme(entry.id);
  }

  const url = `${storeOrigin}/?view=themes`;
  return (
    <section className="settings-theme-store" aria-label="Theme store">
      <div className="extensions-toolbar">
        <div className="segmented" role="tablist" aria-label="Themes">
          <button
            role="tab"
            aria-selected={tab === "browse"}
            onClick={() => changeTab("browse")}
          >
            Browse
          </button>
          <button
            role="tab"
            aria-selected={tab === "installed"}
            onClick={() => changeTab("installed")}
          >
            Installed{" "}
            <small>{installed.length + defaultStoreThemes.length}</small>
          </button>
        </div>
        <div className="theme-store-actions">
          {native && (
            <button
              className="setting-action"
              aria-busy={pendingAction === "import"}
              disabled={busy || !!installing}
              onClick={() => void run("import", importStoreTheme)}
            >
              <FolderOpen size={14} /> Import theme JSON
            </button>
          )}
          <button
            className="setting-action"
            aria-busy={pendingAction === "website"}
            disabled={busy}
            onClick={() =>
              native
                ? void run("website", () => openUrl(url))
                : window.open(url, "_blank", "noopener,noreferrer")
            }
          >
            Open website <ArrowUpRight size={13} />
          </button>
        </div>
      </div>
      <label className="extensions-search">
        <Search size={14} />
        <input
          type="search"
          value={query}
          placeholder={
            tab === "browse"
              ? "Search the theme store…"
              : "Filter installed themes…"
          }
          aria-label={
            tab === "browse"
              ? "Search the theme store"
              : "Filter installed themes"
          }
          onChange={(event) => {
            setQuery(event.target.value);
            setOffset(0);
          }}
        />
      </label>
      {actionError && (
        <p className="settings-note" role="alert">
          {actionError}
        </p>
      )}
      {catalogError && tab === "browse" && (
        <div className="theme-store-actions">
          <p className="settings-note" role="status">
            {catalogError}
          </p>
          <button className="setting-action" onClick={retry}>
            Try again
          </button>
        </div>
      )}
      <div className="extensions-list extension-catalog" aria-busy={pending}>
        {themes.map((entry) => {
          const local = localTheme(entry.id);
          const applied = selected === entry.id;
          const update =
            !!local && !!entry.version && entry.version !== local.version;
          const canApply =
            update || !applied || (entry.bundled && followSystem);
          return (
            <article className="extension-row theme-store-card" key={entry.id}>
              <button
                className="theme-store-thumbnail"
                aria-label={`Preview ${entry.name}`}
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  setPreview(update ? entry : (local ?? entry));
                }}
              >
                <ThemeSwatch colors={entry.colors} />
              </button>
              <div className="extension-description">
                <strong>{entry.name}</strong>
                <span>
                  {entry.author}{" "}
                  {entry.creator?.verified && (
                    <BadgeCheck
                      size={13}
                      aria-label="Verified creator"
                      role="img"
                    />
                  )}
                </span>
                <p className="extension-card-summary" title={entry.description}>
                  {entry.description}
                </p>
                {entry.bundled && (
                  <small>
                    {applied && followSystem
                      ? "Following system"
                      : "Default theme"}
                  </small>
                )}
              </div>
              <div className="theme-store-actions">
                <button
                  className={`extension-install ${applied ? "installed" : ""}`}
                  aria-busy={pendingAction === `apply:${entry.id}`}
                  disabled={!canApply || busy || !!installing}
                  onClick={() =>
                    void run(`apply:${entry.id}`, () => apply(entry))
                  }
                >
                  {applied ? (
                    <Check size={13} />
                  ) : (
                    !local && <Download size={13} />
                  )}
                  {update
                    ? "Update"
                    : applied && !canApply
                      ? "Active"
                      : local
                        ? "Apply"
                        : "Install"}
                </button>
                {tab === "installed" && !entry.bundled && !update && (
                  <button
                    className="setting-action"
                    aria-busy={pendingAction === `check:${entry.id}`}
                    disabled={busy || !!installing}
                    onClick={() =>
                      void run(`check:${entry.id}`, async () => {
                        const latest = await storeThemeDetails(entry.id, true);
                        setLatestThemes((current) => ({
                          ...current,
                          [entry.id]: latest,
                        }));
                        if (
                          !latest.version ||
                          latest.version === local?.version
                        ) {
                          toast.success(`${entry.name} is up to date`);
                        }
                      })
                    }
                  >
                    Check for update
                  </button>
                )}
                {tab === "installed" && !entry.bundled && (
                  <button
                    className="setting-action"
                    aria-label={`Remove ${entry.name}`}
                    disabled={busy}
                    aria-busy={pendingAction === `remove:${entry.id}`}
                    onClick={() =>
                      void run(`remove:${entry.id}`, () =>
                        removeInstalledTheme(entry.id),
                      )
                    }
                  >
                    Remove
                  </button>
                )}
              </div>
              {installing === entry.id && (
                <InstallProgress name={entry.name} status="Installing…" />
              )}
            </article>
          );
        })}
        {pending && <Skeleton variant="themes" label="Loading themes" />}
      </div>
      {!themes.length && !pending && (
        <p className="settings-note">No matching themes.</p>
      )}
      {tab === "browse" && (offset > 0 || remote.length === pageSize) && (
        <div className="settings-store-pages">
          <button
            className="setting-action"
            disabled={offset === 0 || loading}
            onClick={() => setOffset(offset - pageSize)}
          >
            Previous
          </button>
          <button
            className="setting-action"
            disabled={remote.length < pageSize || loading}
            onClick={() => setOffset(offset + pageSize)}
          >
            Next
          </button>
        </div>
      )}
      <AnimatePresence>
        {preview && (
          <ThemeStorePreview
            key={preview.id}
            entry={preview}
            update={
              !!localTheme(preview.id) &&
              !!preview.version &&
              preview.version !== localTheme(preview.id)?.version
            }
            active={
              selected === preview.id && !(preview.bundled && followSystem)
            }
            installed={!!localTheme(preview.id)}
            busy={busy || !!installing}
            onClose={() => setPreview(undefined)}
            onApply={apply}
          />
        )}
      </AnimatePresence>
    </section>
  );
}

function ThemeSwatch({ colors }: { colors: Record<string, string> }) {
  return (
    <div
      className="desktop-theme-swatch"
      aria-hidden="true"
      style={
        {
          "--swatch-shell": colors.shell ?? "#18191b",
          "--swatch-panel": colors.surface ?? "#292b30",
          "--swatch-editor": colors.paper ?? "#212226",
          "--swatch-accent": colors.accent ?? "#ebebeb",
        } as React.CSSProperties
      }
    >
      <span />
      <div>
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}
