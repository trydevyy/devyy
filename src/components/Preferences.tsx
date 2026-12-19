import HardwareAcceleration from "./HardwareAcceleration";
// Copyright (C) 2026 Devyy contributors
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import AccountSettings from "./AccountSettings";
import Select from "./ui/Select";
import {
  AnimatePresence,
  motion,
  useIsPresent,
  type HTMLMotionProps,
} from "motion/react";
import { modalFrameUpdate, useSurfaceMotion } from "../lib/motion";
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  Asterisk,
  Check,
  Minus,
  Plus,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import {
  categories,
  controls,
  type SettingsCategory,
  type SettingControl,
} from "../lib/settingsCatalog";
import {
  useTerminalProfiles,
  refreshTerminalProfiles,
} from "../lib/terminalProfiles";
import { version } from "../../package.json";
import { native, nativeLinux } from "../lib/native";
import EditorPreview from "./EditorPreview";
import About from "./About";
import Credits from "./Credits";
import ExtensionManager from "./ExtensionManager";
import ExtensionIcon from "./ExtensionIcon";
import ExtensionSettings, {
  matchingExtensionSettings,
} from "./ExtensionSettings";
import LanguageServers from "./LanguageServers";
import SettingsImport from "./SettingsImport";
import DefaultApplications from "./DefaultApplications";
import AIProviders from "./AIProviders";
import AIGlobalAccess from "./AIGlobalAccess";
import AIPickerSettings from "./AIPickerSettings";
import GitHubSettings from "./GitHubSettings";
import CompletionSettings from "./CompletionSettings";
import { extensionThemes, useExtensions } from "../lib/extensions";
import StoreBrowser from "./StoreBrowser";
import ThemeStore from "./ThemeStore";
import { activateStoreTheme } from "../lib/store";
import AccentPicker from "./AccentPicker";
import { defaults, type Settings } from "../lib/types";
import {
  bindingsWith,
  commandInfo,
  displayBinding,
  eventBinding,
  validBinding,
  type CommandId,
} from "../lib/shortcuts";

function SettingsPage(props: HTMLMotionProps<"div">) {
  const present = useIsPresent();
  return (
    <motion.div
      {...props}
      onUpdate={modalFrameUpdate}
      inert={!present || undefined}
    />
  );
}

const settingsGroups = [
  {
    label: "Workspace",
    ids: ["appearance", "themes", "layout", "accessibility"],
  },
  { label: "Editing", ids: ["editor", "files", "keyboard", "terminal"] },
  {
    label: "Tools",
    ids: ["ai", "ai-chat", "languages", "git"],
  },
  {
    label: "Extensions",
    ids: ["extensions"],
  },
  {
    label: "Devyy",
    ids: ["account", "applications", "setup", "credits", "about"],
  },
].map(({ label, ids }) => ({
  label,
  entries: ids.map((id) => categories.find((entry) => entry.id === id)!),
}));

export default function Preferences({
  settings,
  onChange,
  onClose,
  onResetLayout,
  category,
  onCategoryChange,
  onSetup,
  onInstallUpdate,
  initialQuery = "",
}: {
  settings: Settings;
  onChange: Dispatch<SetStateAction<Settings>>;
  onClose: () => void;
  onSetup: () => void;
  onInstallUpdate: (version: string) => Promise<void>;
  onResetLayout: () => void;
  category: SettingsCategory;
  onCategoryChange: (category: SettingsCategory) => void;
  initialQuery?: string;
}) {
  const present = useIsPresent();
  const installed = useExtensions();
  const { transition, instant } = useSurfaceMotion();
  const slide = !instant;
  const pageTransition = {
    type: "tween",
    duration: instant ? 0 : 0.18,
    ease: [0.16, 1, 0.3, 1],
    opacity: { duration: instant ? 0 : 0.18, ease: "easeOut" },
  } as const;
  const [query, setQuery] = useState(initialQuery);
  const [extensionId, setExtensionId] = useState<string>();
  const selectedExtension =
    category === "extensions"
      ? installed.find(
          (ext) => ext.id.toLowerCase() === extensionId?.toLowerCase(),
        )
      : undefined;
  const navigationGroups = settingsGroups.map((group) => ({
    ...group,
    entries: group.entries.flatMap((entry) => {
      const base = {
        ...entry,
        tabId: entry.id as string,
        extension: undefined as (typeof installed)[number] | undefined,
      };
      if (entry.id !== "extensions") return [base];
      return [
        { ...base, label: "Browse Extensions" },
        ...[...installed]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((extension) => ({
            ...base,
            tabId: `extension-${extension.id}`,
            label: extension.name,
            extension,
          })),
      ];
    }),
  }));
  const navigationOrder = navigationGroups.flatMap(({ entries }) => entries);
  const selectedTab = selectedExtension
    ? `extension-${selectedExtension.id}`
    : category;
  useEffect(() => {
    if (!present) return;
    const requestedExtension = /^@ext:([^\s]+)$/i.exec(initialQuery.trim());
    setExtensionId(requestedExtension?.[1].toLowerCase());
    setQuery(requestedExtension ? "" : initialQuery);
  }, [initialQuery, present]);
  const shells = useTerminalProfiles();
  const [recording, setRecording] = useState<CommandId | null>(null),
    [candidate, setCandidate] = useState("");
  const searchRef = useRef<HTMLInputElement>(null),
    scrollRef = useRef<HTMLDivElement>(null);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    searching = terms.length > 0;
  const extensionMatches = searching
    ? matchingExtensionSettings(installed, query).length
    : 0;
  const matches = controls.filter((c) => {
    return searching
      ? terms.every((t) =>
          `${c.label} ${c.description} ${c.keywords} ${c.category}`
            .toLowerCase()
            .includes(t),
        )
      : c.category === category &&
          c.key !== "vcsProvider" &&
          c.type !== "theme-store";
  });
  const keys = commandInfo.filter(([, label, group]) =>
    searching
      ? terms.every((t) =>
          `${label} ${group} keyboard shortcut keybind`
            .toLowerCase()
            .includes(t),
        )
      : category === "keyboard",
  );
  const bindings = bindingsWith(settings.bindings);
  const reserved = [
    "Mod+Q",
    "Mod+H",
    "Mod+Alt+H",
    "Mod+C",
    "Mod+X",
    "Mod+V",
    "Mod+A",
    "Alt+F4",
  ].includes(candidate);
  const candidateError = reserved
    ? "This shortcut is reserved for a system or clipboard action."
    : candidate && !validBinding(candidate)
      ? "Use Command, Control, or Option with a key, or a function key."
      : "";
  const conflicts = candidate
    ? commandInfo.filter(
        ([id]) => id !== recording && bindings[id] === candidate,
      )
    : [];
  const [navigation, setNavigation] = useState({ category, direction: 1 });
  let direction = navigation.direction;
  if (navigation.category !== category) {
    direction =
      navigationOrder.findIndex((entry) => entry.id === category) >
      navigationOrder.findIndex((entry) => entry.id === navigation.category)
        ? 1
        : -1;
    setNavigation({ category, direction });
  }
  function choose(id: SettingsCategory, extension?: string) {
    setExtensionId(extension);
    onCategoryChange(id);
    setQuery("");
    setRecording(null);
    scrollRef.current?.scrollTo(0, 0);
  }
  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    if (key === "followSystemTheme" && value) activateStoreTheme(undefined);
    onChange((s) => ({ ...s, [key]: value }));
  }
  function applyBinding() {
    if (!recording || !candidate || candidateError) return;
    onChange((s) => ({
      ...s,
      bindings: {
        ...s.bindings,
        ...Object.fromEntries(conflicts.map(([id]) => [id, ""])),
        [recording]: candidate,
      },
    }));
    setRecording(null);
    setCandidate("");
  }
  function control(item: SettingControl) {
    const key = item.key,
      value = settings[key];
    if (item.type === "theme-store")
      return (
        <button className="setting-action" onClick={() => choose("themes")}>
          Open Themes
        </button>
      );
    if (item.type === "accent")
      return (
        <AccentPicker
          settings={settings}
          onChange={(patch) => onChange((s) => ({ ...s, ...patch }))}
        />
      );
    if (item.type === "range")
      return (
        <div className="setting-range">
          <input
            type="range"
            aria-label={item.label}
            aria-describedby={`setting-${key}-description`}
            min={item.min}
            max={item.max}
            step={item.step}
            value={Number(value)}
            disabled={item.section === "Glass" && !settings.vibrancy}
            onChange={(e) => update(key, Number(e.target.value))}
          />
          <output>
            {value as number}
            {item.unit}
          </output>
        </div>
      );
    if (item.type === "font-size" || item.type === "stepper") {
      const current = Number(value);
      const min = item.min ?? 10;
      const max = item.max ?? 28;
      const step = item.step ?? 1;
      const label = item.label.toLowerCase();
      return (
        <div
          className="stepper"
          role="group"
          aria-label={item.label}
          aria-describedby={`setting-${key}-description`}
        >
          <button
            aria-label={`Decrease ${label}`}
            disabled={current <= min}
            onClick={() => update(key, Math.max(min, current - step))}
          >
            <Minus size={13} />
          </button>
          <span aria-live="polite">
            {current}
            {item.unit}
          </span>
          <button
            aria-label={`Increase ${label}`}
            disabled={current >= max}
            onClick={() => update(key, Math.min(max, current + step))}
          >
            <Plus size={13} />
          </button>
        </div>
      );
    }
    if (item.type === "select")
      return (
        <Select
          aria-label={key === "tabSize" ? "Spaces per tab" : item.label}
          value={String(value)}
          onChange={(e) =>
            update(
              key,
              typeof value === "number"
                ? Number(e.target.value)
                : e.target.value,
            )
          }
        >
          {item.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      );
    if (item.type === "profile")
      return (
        <div className="shell-setting">
          <Select
            aria-label="Default shell"
            value={settings.terminalProfile}
            disabled={!native || shells.loading}
            onChange={(e) => update("terminalProfile", e.target.value)}
          >
            <option value="">System default</option>
            {shells.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {settings.terminalProfile &&
              !shells.profiles.some(
                (p) => p.id === settings.terminalProfile,
              ) && (
                <option value={settings.terminalProfile} disabled>
                  Unavailable profile
                </option>
              )}
          </Select>
          <button
            className="icon-button"
            aria-label="Refresh shells"
            title="Refresh installed shells"
            disabled={!native || shells.loading}
            onClick={() => void refreshTerminalProfiles()}
          >
            <RotateCcw size={13} />
          </button>
        </div>
      );
    const checked = Boolean(value);
    return (
      <button
        role="switch"
        aria-label={item.label}
        aria-describedby={`setting-${key}-description`}
        aria-checked={checked}
        className={`switch ${checked ? "on" : ""}`}
        onClick={() => update(key, !value)}
      >
        <span />
      </button>
    );
  }
  return (
    <div className="settings-layout settings-workbench">
      <div className="settings-chrome">
        <div className="settings-identity">
          <Asterisk className="devyy-accent-mark" size={21} strokeWidth={2.2} />
          <strong>Settings</strong>
        </div>
        <div className="settings-search">
          <Search size={15} />
          <input
            ref={searchRef}
            autoFocus
            type="search"
            aria-label="Search settings"
            placeholder="Search settings…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              scrollRef.current?.scrollTo(0, 0);
            }}
          />
          {query && (
            <button
              className="icon-button"
              aria-label="Clear settings search"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <button
          className="icon-button settings-close"
          aria-label="Close preferences"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </div>
      <aside className="settings-navigation">
        <div
          className="settings-tabs"
          role="tablist"
          aria-label="Settings categories"
          aria-orientation="vertical"
        >
          {navigationGroups.map(({ label, entries }) => (
            <div
              className="settings-nav-group"
              key={label}
              role="group"
              aria-label={label}
            >
              <span className="settings-nav-label" aria-hidden="true">
                {label}
              </span>
              {entries.map((c) => {
                const i = navigationOrder.indexOf(c);
                return (
                  <button
                    key={c.tabId}
                    id={`settings-tab-${c.tabId}`}
                    role="tab"
                    aria-label={c.label}
                    aria-selected={!searching && selectedTab === c.tabId}
                    aria-controls="settings-panel"
                    tabIndex={selectedTab === c.tabId ? 0 : -1}
                    className={
                      !searching && selectedTab === c.tabId ? "active" : ""
                    }
                    onClick={() => choose(c.id, c.extension?.id)}
                    onKeyDown={(e) => {
                      const n =
                        e.key === "ArrowDown"
                          ? (i + 1) % navigationOrder.length
                          : e.key === "ArrowUp"
                            ? (i + navigationOrder.length - 1) %
                              navigationOrder.length
                            : e.key === "Home"
                              ? 0
                              : e.key === "End"
                                ? navigationOrder.length - 1
                                : -1;
                      if (n < 0) return;
                      e.preventDefault();
                      choose(
                        navigationOrder[n].id,
                        navigationOrder[n].extension?.id,
                      );
                      document
                        .getElementById(
                          `settings-tab-${navigationOrder[n].tabId}`,
                        )
                        ?.focus();
                    }}
                  >
                    {c.extension ? (
                      <ExtensionIcon
                        id={c.extension.id}
                        path={c.extension.icon}
                        size={16}
                      />
                    ) : (
                      <c.icon size={16} />
                    )}
                    <span>{c.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <span className="settings-brand">
          <Asterisk size={15} /> devyy <small>v{version}</small>
        </span>
      </aside>
      <div
        className="settings-content"
        id="settings-panel"
        role={searching ? "region" : "tabpanel"}
        aria-labelledby={
          searching ? "settings-results-title" : `settings-tab-${selectedTab}`
        }
      >
        {searching && (
          <div className="settings-search-summary">
            <h3 id="settings-results-title">Search results</h3>
            <p aria-live="polite">
              {matches.length +
                keys.length +
                extensionMatches +
                (native &&
                "hardware acceleration gpu graphics rendering".includes(
                  query.trim().toLowerCase(),
                )
                  ? 1
                  : 0)}{" "}
              results for “{query.trim()}”
            </p>
          </div>
        )}
        <div className="settings-scroll" ref={scrollRef}>
          <AnimatePresence mode="wait" initial={false} custom={direction}>
            <SettingsPage
              className={
                category === "ai" && !searching
                  ? "settings-inner settings-inner-ai"
                  : "settings-inner"
              }
              initial={{
                opacity: 0,
                y: slide ? direction * 12 : 0,
                filter: slide ? "blur(4px)" : "none",
              }}
              animate={{
                opacity: 1,
                y: 0,
                filter: slide ? "blur(0px)" : "none",
                transition: pageTransition,
                transitionEnd: { filter: "none" },
              }}
              variants={{
                leave: (d: number) => ({
                  opacity: 0,
                  y: slide ? -d * 10 : 0,
                  filter: slide ? "blur(3px)" : "none",
                  transition: {
                    type: "tween",
                    duration: instant ? 0 : 0.1,
                    ease: "easeIn",
                  },
                }),
              }}
              key={searching ? "search" : selectedTab}
              exit="leave"
              transition={transition}
            >
              {!searching && category === "about" ? (
                <About onInstallUpdate={onInstallUpdate} />
              ) : null}
              {searching && extensionMatches > 0 && (
                <ExtensionSettings query={query} />
              )}
              {!searching &&
                category === "extensions" &&
                (selectedExtension ? (
                  <ExtensionSettings extensionId={selectedExtension.id} />
                ) : (
                  <ExtensionManager />
                ))}
              {!searching && category === "languages" && (
                <StoreBrowser configured={<LanguageServers />} />
              )}
              {!searching && category === "themes" && (
                <ThemeStore
                  base={settings.theme}
                  followSystem={settings.followSystemTheme}
                />
              )}
              {!searching && category === "ai" && <AIProviders />}
              {!searching && category === "ai-chat" && (
                <>
                  <AIGlobalAccess />
                  <AIPickerSettings />
                </>
              )}
              {!searching && category === "account" && (
                <AccountSettings settings={settings} onChange={onChange} />
              )}
              {!searching && category === "git" && (
                <GitHubSettings settings={settings} onChange={onChange} />
              )}
              {!searching && category === "editor" && (
                <CompletionSettings
                  settings={settings}
                  onChange={(patch) => onChange((s) => ({ ...s, ...patch }))}
                />
              )}
              {!searching && category === "applications" && (
                <DefaultApplications />
              )}
              {!searching && category === "credits" && <Credits />}
              {!searching && category === "setup" && (
                <>
                  <div className="setting-row">
                    <span>
                      <strong>Set up devyy</strong>
                      <small>
                        Revisit appearance, editing, import, and extensions.
                      </small>
                    </span>
                    <button className="setting-action" onClick={onSetup}>
                      Open setup
                    </button>
                  </div>
                  <SettingsImport
                    settings={settings}
                    onChange={(patch) => onChange((s) => ({ ...s, ...patch }))}
                  />
                </>
              )}
              {!searching &&
                category === "themes" &&
                extensionThemes().length > 0 && (
                  <div className="setting-row">
                    <span>
                      <strong>Extension color theme</strong>
                      <small>
                        Syntax colors from installed Open VSX themes.
                      </small>
                    </span>
                    <Select
                      aria-label="Extension color theme"
                      value={settings.extensionTheme}
                      onChange={(e) => {
                        const theme = extensionThemes().find(
                          (t) => t.key === e.target.value,
                        );
                        activateStoreTheme(undefined);
                        onChange((s) => ({
                          ...s,
                          extensionTheme: e.target.value,
                          followSystemTheme: false,
                          ...(theme
                            ? {
                                theme:
                                  theme.uiTheme.includes("dark") ||
                                  theme.uiTheme === "hc-black"
                                    ? "midnight"
                                    : "paper",
                              }
                            : {}),
                        }));
                      }}
                    >
                      <option value="">devyy default</option>
                      {extensionThemes().map((theme) => (
                        <option key={theme.key} value={theme.key}>
                          {theme.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              {!searching && category === "editor" && (
                <EditorPreview settings={settings} />
              )}
              {!searching && category === "editor" && (
                <nav className="settings-jumps" aria-label="Editor sections">
                  {Array.from(new Set(matches.map((c) => c.section))).map(
                    (section) => (
                      <button
                        key={section}
                        onClick={() =>
                          document
                            .getElementById(`settings-section-${section}`)
                            ?.scrollIntoView({
                              behavior: "instant",
                              block: "start",
                            })
                        }
                      >
                        {section}
                      </button>
                    ),
                  )}
                </nav>
              )}
              {native &&
                ((!searching && category === "appearance") ||
                  (searching &&
                    "hardware acceleration gpu graphics rendering".includes(
                      query.trim().toLowerCase(),
                    ))) && <HardwareAcceleration />}

              {matches.map((item, i) => (
                <div key={item.key}>
                  {(i === 0 || matches[i - 1].section !== item.section) && (
                    <h4
                      className="settings-group-title"
                      id={`settings-section-${item.section}`}
                    >
                      {searching
                        ? categories.find((c) => c.id === item.category)!.label
                        : item.section}
                    </h4>
                  )}
                  <div className="setting-row">
                    <span>
                      <strong>{item.label}</strong>
                      <small id={`setting-${item.key}-description`}>
                        {item.key === "vibrancy" && nativeLinux
                          ? "Let the desktop show through. Blur depends on your compositor."
                          : item.description}
                      </small>
                    </span>
                    {control(item)}
                  </div>
                </div>
              ))}
              {!searching && category === "terminal" && (
                <p className="settings-note">
                  {shells.error
                    ? `Shell discovery: ${shells.error}`
                    : native
                      ? `${shells.profiles.length} installed ${shells.profiles.length === 1 ? "shell" : "shells"}. Use the arrow beside + in the terminal toolbar to start a specific profile.`
                      : "Shell profiles are available in the desktop app."}
                </p>
              )}

              {!searching && category === "layout" && (
                <div className="setting-row">
                  <span>
                    <strong>Panel sizes</strong>
                    <small>
                      Drag panel edges to resize. Double-click an edge to reset
                      it.
                    </small>
                  </span>
                  <button className="setting-action" onClick={onResetLayout}>
                    <RotateCcw size={13} /> Reset layout
                  </button>
                </div>
              )}
              {keys.length > 0 && (
                <>
                  <h4 className="settings-group-title">
                    {searching ? "Keyboard shortcuts" : "Commands"}{" "}
                    <span>{keys.length}</span>
                  </h4>
                  <p className="settings-note">
                    Click a shortcut to record a new combination. Escape
                    cancels. Conflicts can be reassigned here.
                  </p>
                  {keys.map(([id, label, group]) => (
                    <div className="shortcut-row" key={id}>
                      <span>
                        <strong>{label}</strong>
                        <small>{group}</small>
                      </span>
                      <button
                        data-shortcut-recorder="true"
                        className={`shortcut-binding ${recording === id ? "recording" : ""}`}
                        aria-label={`Change shortcut for ${label}`}
                        onClick={() => {
                          setRecording(id);
                          setCandidate("");
                        }}
                        onKeyDown={(e) => {
                          if (recording !== id) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (e.key === "Escape") {
                            setRecording(null);
                            return;
                          }
                          const value = eventBinding(e.nativeEvent);
                          if (value) setCandidate(value);
                        }}
                      >
                        <kbd>
                          {recording === id
                            ? candidate
                              ? displayBinding(candidate)
                              : "Press shortcut…"
                            : displayBinding(bindings[id]) || "Unassigned"}
                        </kbd>
                      </button>
                      <button
                        className="icon-button"
                        aria-label={`Reset shortcut for ${label}`}
                        onClick={() =>
                          onChange((s) => {
                            const bindings = { ...s.bindings };
                            delete bindings[id];
                            return { ...s, bindings };
                          })
                        }
                      >
                        <RotateCcw size={12} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label={`Remove shortcut for ${label}`}
                        disabled={!bindings[id]}
                        onClick={() =>
                          onChange((s) => ({
                            ...s,
                            bindings: { ...s.bindings, [id]: "" },
                          }))
                        }
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </>
              )}
              {recording && (
                <div className="shortcut-recording" role="status">
                  <span>
                    {candidateError ||
                      (candidate
                        ? `${displayBinding(candidate)}${conflicts.length ? ` is used by ${conflicts.map(([, l]) => l).join(", ")}.` : " is available."}`
                        : "Press the keys you want to use.")}
                  </span>
                  <button
                    disabled={!candidate || !!candidateError}
                    onClick={applyBinding}
                  >
                    {conflicts.length ? "Reassign shortcut" : "Use shortcut"}
                  </button>
                  <button onClick={() => setRecording(null)}>Cancel</button>
                </div>
              )}
              {searching &&
                !matches.length &&
                !keys.length &&
                !extensionMatches && (
                  <div className="settings-empty">
                    <Search size={25} />
                    <strong>No matching settings</strong>
                    <p>Try “transparency”, “font”, or a command name.</p>
                    <button
                      onClick={() => {
                        setQuery("");
                        searchRef.current?.focus();
                      }}
                    >
                      Clear search
                    </button>
                  </div>
                )}
            </SettingsPage>
          </AnimatePresence>
        </div>
        <footer className="settings-footer">
          <span>
            {!["ai", "credits", "about"].includes(category) && (
              <>
                <Check size={12} /> Saved automatically
              </>
            )}
          </span>
          <button
            onClick={() => {
              activateStoreTheme(undefined);
              onChange({ ...defaults, bindings: {} });
              setRecording(null);
            }}
          >
            Reset preferences
          </button>
        </footer>
      </div>
    </div>
  );
}
