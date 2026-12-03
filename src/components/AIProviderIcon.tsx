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

import { Server, TerminalSquare } from "lucide-react";
import type { AIProvider } from "../lib/ai";
import SmallImage from "./ui/SmallImage";
export const providerLogoPresets = [
  ["codex", "OpenAI"],
  ["claude", "Anthropic"],
  ["antigravity", "Google Antigravity"],
  ["opencode", "OpenCode"],
] as const;

export default function AIProviderIcon({
  kind,
  logo,
  size = 18,
}: {
  kind: AIProvider["kind"];
  size?: number;
  logo?: string;
}) {
  const preset = providerLogoPresets.find(([id]) => id === logo)?.[0];
  const mark =
    preset ??
    (kind === "chatgpt" || kind === "codex" || kind === "openai"
      ? "codex"
      : kind === "claude" || kind === "anthropic"
        ? "claude"
        : kind === "antigravity"
          ? "antigravity"
          : kind === "opencode"
            ? "opencode"
            : undefined);
  if (logo?.startsWith("data:image/png;base64,"))
    return <SmallImage src={logo} className="ai-provider-logo" size={size} />;
  if (!mark && kind === "cli")
    return <TerminalSquare size={size} strokeWidth={1.65} aria-hidden="true" />;
  if (!mark)
    return <Server size={size} strokeWidth={1.65} aria-hidden="true" />;
  return (
    <SmallImage
      src={`${import.meta.env.BASE_URL}providers/${mark}.png`}
      className={`ai-provider-logo ai-provider-logo-${mark}`}
      size={size}
    />
  );
}
