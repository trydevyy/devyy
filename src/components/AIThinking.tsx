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

import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleDashed,
  LoaderCircle,
  Terminal,
  Minus,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { memo, useState } from "react";
import type { AITool } from "../lib/ai";

const names: Record<string, string> = {
  read: "Read file",
  grep: "Search files",
  glob: "Find files",
  bash: "Run command",
  read_file: "Read file",
  read_files: "Read files",
  list_files: "List files",
  search_files: "Search files",
  find_files: "Find files",
  run_command: "Run command",
  propose_edit: "Propose edit",
  write_file: "Write file",
  move_file: "Move file",
  delete_file: "Delete file",
  vcs_status: "Check source control",
  vcs_diff: "Inspect changes",
  vcs_checkpoint: "Save checkpoint",
  qa_check: "Run checks",
};

function AIThinking({
  text = "",
  tools = [],
  active = false,
  startedAt,
  finishedAt,
}: {
  text?: string;
  tools?: AITool[];
  active?: boolean;
  startedAt?: number;
  finishedAt?: number;
}) {
  const count = tools.length;
  // The activity list stays open while the agent works, but the user can
  // still collapse it. Tracking the state keeps it from snapping back open.
  const [expanded, setExpanded] = useState(true);
  const duration =
    startedAt !== undefined && finishedAt !== undefined
      ? Math.max(1, Math.round((finishedAt - startedAt) / 1000))
      : undefined;

  const label = active ? "Working" : "Agent activity";
  const icon = active ? (
    <LoaderCircle size={13} className="spinning" />
  ) : tools.length ? (
    <Terminal size={13} />
  ) : (
    <CircleDashed size={13} />
  );
  if (!tools.length && !text) {
    return active ? (
      <div className="agent-activity-label" role="status">
        {icon}
        <span>{label}</span>
      </div>
    ) : null;
  }
  return (
    <details
      className="agent-activity"
      open={expanded}
      onToggle={(event) =>
        setExpanded((event.currentTarget as HTMLDetailsElement).open)
      }
    >
      <summary className="agent-activity-label">
        {icon}
        <span className="agent-activity-title">{label}</span>
        <small className="agent-activity-meta">
          {[
            count ? `${count} ${count === 1 ? "action" : "actions"}` : "",
            duration ? `${duration}s` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
        <ChevronDown size={12} className="agent-activity-chevron" />
      </summary>
      {text.trim() && (
        <div className="agent-reasoning">
          <strong>Thinking</strong>
          <p>
            {(text.trim().match(/\s+|\S+/gu) ?? []).map((part, index) =>
              /^\s+$/u.test(part) ? (
                part
              ) : (
                <ReasoningWord key={index} text={part} active={active} />
              ),
            )}
          </p>
        </div>
      )}
      {tools.length > 0 && (
        <ul aria-label="Tool activity">
          {tools.map((tool) => (
            <li key={tool.id}>
              {tool.status === "error" ? (
                <CircleAlert size={13} aria-label="Failed" />
              ) : tool.status === "running" ? (
                <LoaderCircle
                  size={13}
                  className="spinning"
                  aria-label="Running"
                />
              ) : tool.status === "cancelled" ? (
                <Minus size={13} aria-label="Cancelled" />
              ) : (
                <Check size={13} aria-label="Complete" />
              )}
              <span>
                <strong>
                  {names[tool.name] ?? tool.name.replaceAll("_", " ")}
                </strong>
                {(tool.detail || tool.path) && (
                  <small title={tool.detail || tool.path}>
                    {tool.detail || tool.path}
                  </small>
                )}
                {tool.output && <CommandOutput output={tool.output} />}
              </span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function ReasoningWord({ text, active }: { text: string; active: boolean }) {
  const [reveal] = useState(active);
  return <span className={reveal ? "ai-stream-word" : undefined}>{text}</span>;
}

function CommandOutput({ output }: { output: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = output.trimEnd().split("\n");
  return (
    <div className="agent-command-output">
      <header>
        <Terminal size={12} /> Command output
        <button
          type="button"
          className="icon-button"
          aria-expanded={expanded}
          aria-label={
            expanded ? "Collapse command output" : "Expand command output"
          }
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
        </button>
      </header>
      <pre tabIndex={0} aria-label="Recent command output">
        {(expanded ? lines : lines.slice(-4)).join("\n")}
      </pre>
    </div>
  );
}

export default memo(AIThinking);
