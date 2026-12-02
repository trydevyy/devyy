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

import ErrorToast from "./ui/ErrorToast";
import IDEIcon from "./IDEIcon";
import { useEffect, useState } from "react";
import {
  ArrowDownToLine,
  Check,
  FileCode2,
  LoaderCircle,
  Package,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { invoke, native } from "../lib/native";
import {
  translateSettings,
  type ImportData,
  type ImportSource,
} from "../lib/settingsImport";
import { controls } from "../lib/settingsCatalog";
import type { Settings } from "../lib/types";

export default function SettingsImport({
  settings,
  onChange,
  onSuggestions,
}: {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  onSuggestions?: (ids: string[]) => void;
}) {
  const [sources, setSources] = useState<ImportSource[]>([]);
  const [busy, setBusy] = useState(true);
  const [loading, setLoading] = useState<string>();
  const [error, setError] = useState("");
  const [data, setData] = useState<ImportData | null>(null);
  const [applied, setApplied] = useState(false);
  async function discover() {
    setBusy(true);
    setError("");
    try {
      setSources(
        native ? await invoke<ImportSource[]>("detect_ide_settings") : [],
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void discover();
  }, []);
  const preview = data ? translateSettings(data, settings) : null;
  /** Maps an editor name back to its identification mark. */
  const sourceId = (name: string) =>
    sources.find((source) => source.name === name)?.id ?? "";
  return (
    <div className="settings-import">
      <p className="settings-note">
        Devyy looks for editors on this computer and brings over the settings
        that map cleanly: appearance, editor, saving, terminal, and keyboard
        preferences. Nothing is changed until you review and apply it.
      </p>
      {busy ? (
        <p className="import-progress">
          <LoaderCircle size={14} className="spinning" /> Looking for installed
          editors…
        </p>
      ) : (
        <div className="import-sources">
          {sources.map((source) => {
            const selected = data?.name === source.name;
            return (
              <button
                disabled={!!loading}
                className={selected ? "selected" : ""}
                key={source.id}
                aria-pressed={selected}
                onClick={() => {
                  setLoading(source.id);
                  setError("");
                  setApplied(false);
                  void invoke<ImportData>("read_ide_settings", {
                    id: source.id,
                  })
                    .then((result) => {
                      setData(result);
                      setLoading(undefined);
                    })
                    .catch((e) => {
                      setError(String(e));
                      setLoading(undefined);
                    });
                }}
              >
                <span className="import-source-icon">
                  <IDEIcon id={source.id} />
                </span>
                <span className="import-source-text">
                  <strong>{source.name}</strong>
                  <small>{source.path}</small>
                </span>
                {loading === source.id ? (
                  <LoaderCircle size={15} className="spinning" />
                ) : selected ? (
                  <Check size={15} />
                ) : (
                  <ArrowDownToLine size={15} />
                )}
              </button>
            );
          })}
        </div>
      )}
      {!busy && !sources.length && (
        <div className="import-empty">
          <FileCode2 size={24} />
          <strong>
            {native
              ? "No editor settings found"
              : "Available in the desktop app"}
          </strong>
          <p>
            Devyy looks in the standard configuration folders for Visual Studio
            Code, VS Code Insiders, VSCodium, Cursor, Windsurf, Trae,
            Antigravity, Kiro, Void, Positron, Codeium, PearAI, and Zed.
          </p>
        </div>
      )}
      {error && <ErrorToast message={error} />}
      {preview && data && (
        <section className="import-preview" aria-label="Import preview">
          <header className="import-preview-header">
            <span className="import-preview-icon">
              <IDEIcon id={sourceId(data.name)} />
            </span>
            <div>
              <h4>{data.name} preferences</h4>
              <small>
                {preview.changes.length
                  ? `${preview.changes.length} ${
                      preview.changes.length === 1 ? "setting" : "settings"
                    } ready to import`
                  : "Nothing to import"}
              </small>
            </div>
          </header>
          {preview.changes.length ? (
            <dl>
              {preview.changes.map((key) => (
                <div key={key}>
                  <dt>
                    {controls.find((c) => c.key === key)?.label ??
                      (key === "bindings" ? "Keyboard shortcuts" : key)}
                  </dt>
                  <dd>
                    {key === "bindings"
                      ? `${Object.keys(preview.patch.bindings ?? {}).length} assignments`
                      : String(preview.patch[key as keyof Settings])}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>
              {applied
                ? "Preferences imported."
                : "Your compatible preferences already match."}
            </p>
          )}
          {preview.notes.map((note) => (
            <p className="settings-note" key={note}>
              {note}
            </p>
          ))}
          {!!data.extensions.length && (
            <p className="settings-note import-extensions-note">
              <Package size={13} /> {data.extensions.length} extension
              {data.extensions.length === 1 ? "" : "s"} found. You can browse
              matching packages on Open VSX in the next step.
            </p>
          )}
          <button
            className="primary import-apply"
            disabled={!preview.changes.length || applied}
            onClick={() => {
              onChange(preview.patch);
              onSuggestions?.(data.extensions);
              setApplied(true);
              toast.success(`Imported ${data.name} preferences`);
            }}
          >
            {applied ? <Check size={13} /> : <Sparkles size={13} />}{" "}
            {applied
              ? "Imported"
              : `Import ${preview.changes.length} ${
                  preview.changes.length === 1 ? "preference" : "preferences"
                }`}
          </button>
        </section>
      )}
      {!busy && (
        <button
          className="setting-action import-rescan"
          onClick={() => void discover()}
        >
          <RefreshCw size={13} /> Scan again
        </button>
      )}
    </div>
  );
}
