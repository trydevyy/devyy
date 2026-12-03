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

import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Puzzle, RotateCcw, Settings2 } from "lucide-react";
import { useExtensions, type InstalledExtension } from "../lib/extensions";
import { hostRequest } from "../lib/extensionHost";
import ExtensionIcon from "./ExtensionIcon";
import Select from "./ui/Select";
import { showError } from "./ui/ErrorToast";

interface Property {
  type?: string | string[];
  default?: unknown;
  enum?: unknown[];
  description?: string;
  markdownDescription?: string;
  minimum?: number;
  maximum?: number;
}

interface Section {
  title?: string;
  properties?: Record<string, Property>;
}

/** The configuration sections an extension contributes. */
export function extensionSections(
  extension: InstalledExtension,
): { title: string; properties: [string, Property][] }[] {
  const configuration = extension.contributes.configuration;
  const sections = Array.isArray(configuration)
    ? configuration
    : configuration
      ? [configuration]
      : [];
  return sections.flatMap((section) => {
    const entry = section as Section;
    const properties = Object.entries(entry.properties ?? {});
    if (!properties.length) return [];
    return [
      {
        title: entry.title || extension.name,
        properties,
      },
    ];
  });
}

function settingLabel(key: string) {
  const segments = key.split(".");
  return (segments.length > 1 ? segments.slice(1) : segments)
    .map((segment) => {
      const words = segment
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
        .replace(/[_-]+/g, " ");
      return words.charAt(0).toUpperCase() + words.slice(1);
    })
    .join(" / ");
}

export function matchingExtensionSettings(
  extensions: InstalledExtension[],
  query: string,
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const scopes = terms
    .filter((term) => term.startsWith("@ext:"))
    .map((term) => term.slice("@ext:".length));
  const words = terms.filter((term) => !term.startsWith("@ext:"));
  return extensions
    .filter((extension) => {
      if (scopes.length && !scopes.includes(extension.id.toLowerCase()))
        return false;
      const properties = extensionSections(extension).flatMap(
        (section) => section.properties,
      );
      const searchable = [
        extension.name,
        extension.id,
        ...properties.map(
          ([key, property]) =>
            `${key} ${settingLabel(key)} ${property.description ?? property.markdownDescription ?? ""}`,
        ),
      ]
        .join(" ")
        .toLowerCase();
      return words.every((word) => searchable.includes(word));
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export default function ExtensionSettings({
  query = "",
  extensionId,
}: {
  query?: string;
  extensionId?: string;
}) {
  const extensions = useExtensions();
  const visible = useMemo(
    () =>
      matchingExtensionSettings(extensions, query).filter(
        (extension) => !extensionId || extension.id === extensionId,
      ),
    [extensions, query, extensionId],
  );
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [open, setOpen] = useState<{ query: string; id?: string }>();
  const openId =
    open?.query === query
      ? open.id
      : visible.length === 1
        ? visible[0].id
        : undefined;
  useEffect(() => {
    let current = true;
    void hostRequest<Record<string, unknown>>("readConfiguration")
      .then((result) => {
        if (current) setValues(result ?? {});
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  if (!extensions.length && !query.trim())
    return (
      <div className="settings-empty">
        <Puzzle size={25} />
        <strong>No installed extensions</strong>
        <p>Install an extension to see it here.</p>
      </div>
    );

  if (!visible.length)
    return (
      <div className="settings-empty">
        <Settings2 size={25} />
        <strong>No matching extension settings</strong>
        <p>Try the extension name or one of its setting names.</p>
      </div>
    );

  return (
    <section className="extension-settings" aria-label="Extension settings">
      {visible.map((extension) => {
        const sections = extensionSections(extension);
        const expanded = Boolean(extensionId) || openId === extension.id;
        return (
          <div
            className={
              extensionId
                ? "extension-settings-page"
                : "extension-settings-group"
            }
            key={extension.id}
          >
            {extensionId ? (
              <header className="extension-page-title">
                <ExtensionIcon
                  id={extension.id}
                  path={extension.icon}
                  size={28}
                />
                <div>
                  <h2>{extension.name}</h2>
                  <p>{extension.id}</p>
                </div>
              </header>
            ) : (
              <button
                type="button"
                className="extension-settings-heading"
                aria-expanded={expanded}
                onClick={(event) => {
                  event.preventDefault();
                  setOpen({ query, id: expanded ? undefined : extension.id });
                }}
              >
                <ExtensionIcon id={extension.id} path={extension.icon} />
                <span>
                  <strong>{extension.name}</strong>
                  <small>{extension.id}</small>
                </span>
                <ChevronRight
                  size={13}
                  className="extension-settings-chevron"
                />
              </button>
            )}
            {expanded && !sections.length && (
              <p className="settings-note">This extension has no settings.</p>
            )}
            {expanded &&
              sections.map((section) => (
                <div className="extension-settings-section" key={section.title}>
                  {sections.length > 1 && (
                    <h5 className="settings-group-title">{section.title}</h5>
                  )}
                  {section.properties.map(([key, property]) => (
                    <ExtensionSetting
                      key={`${extension.id}:${key}`}
                      name={key}
                      property={property}
                      value={
                        Object.hasOwn(values, key)
                          ? values[key]
                          : property.default
                      }
                      onSave={async (value, reset = false) => {
                        await hostRequest("updateConfiguration", {
                          key,
                          value,
                          reset,
                        });
                        setValues((old) => ({
                          ...old,
                          [key]: reset ? property.default : value,
                        }));
                      }}
                    />
                  ))}
                </div>
              ))}
          </div>
        );
      })}
    </section>
  );
}

function ExtensionSetting({
  name,
  property,
  value,
  onSave,
}: {
  name: string;
  property: Property;
  value: unknown;
  onSave: (value: unknown, reset?: boolean) => Promise<void>;
}) {
  const serialize = (value: unknown) =>
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  const [draft, setDraft] = useState(() => serialize(value));
  const [busy, setBusy] = useState<"save" | "reset" | null>(null);
  useEffect(() => setDraft(serialize(value)), [value]);
  const save = async (value: unknown, reset = false) => {
    setBusy(reset ? "reset" : "save");
    try {
      await onSave(value, reset);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  };
  const numeric = property.type === "number" || property.type === "integer";
  return (
    <div className="setting-row extension-setting-row">
      <span>
        <strong title={name}>{settingLabel(name)}</strong>
        <small>{property.description ?? property.markdownDescription}</small>
      </span>
      <div className="extension-setting-control">
        {property.type === "boolean" ? (
          <button
            role="switch"
            aria-checked={!!value}
            aria-label={settingLabel(name)}
            className={`switch ${value ? "on" : ""}`}
            aria-busy={busy === "save"}
            aria-disabled={!!busy || undefined}
            onClick={() => {
              if (!busy) void save(!value);
            }}
          >
            <span />
          </button>
        ) : property.enum ? (
          <Select
            aria-label={settingLabel(name)}
            value={JSON.stringify(value) ?? ""}
            disabled={!!busy}
            onChange={(event) => void save(JSON.parse(event.target.value))}
          >
            {property.enum.map((option) => (
              <option
                key={JSON.stringify(option)}
                value={JSON.stringify(option)}
              >
                {String(option)}
              </option>
            ))}
          </Select>
        ) : (
          <form
            className="setting-inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              try {
                const parsed = numeric
                  ? Number(draft)
                  : property.type === "string"
                    ? draft
                    : JSON.parse(draft);
                if (
                  numeric &&
                  (!draft.trim() ||
                    !Number.isFinite(parsed) ||
                    (property.type === "integer" &&
                      !Number.isInteger(parsed)) ||
                    (property.minimum !== undefined &&
                      parsed < property.minimum) ||
                    (property.maximum !== undefined &&
                      parsed > property.maximum))
                )
                  throw Error("Enter a number within the setting's limits.");
                void save(parsed);
              } catch (error) {
                showError(error);
              }
            }}
          >
            {property.type === "string" || numeric ? (
              <input
                className="text-input"
                type={numeric ? "number" : "text"}
                min={property.minimum}
                max={property.maximum}
                step={property.type === "number" ? "any" : undefined}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label={settingLabel(name)}
              />
            ) : (
              <textarea
                className="text-input mono"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label={settingLabel(name)}
              />
            )}
            <button
              className="setting-action"
              aria-busy={busy === "save"}
              disabled={!!busy || draft === serialize(value)}
              type="submit"
            >
              Save
            </button>
          </form>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label={`Reset ${settingLabel(name)}`}
          title={`Reset ${settingLabel(name)}`}
          aria-busy={busy === "reset"}
          disabled={!!busy}
          onClick={() => void save(undefined, true)}
        >
          <RotateCcw size={13} />
        </button>
      </div>
    </div>
  );
}
