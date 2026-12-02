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

import { useMemo, useState } from "react";
import { ChevronDown, FileDiff, FolderTree } from "lucide-react";
import type { AIProposal } from "../lib/ai";
import { AttachmentIcon } from "./AIContextPicker";

interface Group {
  directory: string;
  proposals: AIProposal[];
}

/** Groups proposals by the folder they live in. */
function groupByFolder(proposals: AIProposal[]): Group[] {
  const groups = new Map<string, AIProposal[]>();
  for (const proposal of proposals) {
    const parts = proposal.path.split("/");
    parts.pop();
    const directory = parts.join("/");
    const list = groups.get(directory) ?? [];
    list.push(proposal);
    groups.set(directory, list);
  }
  return Array.from(groups.entries()).map(([directory, list]) => ({
    directory,
    proposals: list,
  }));
}

/**
 * Shows the proposed changes without flooding the chat.
 *
 * A single card per file becomes unreadable once the agent touches a dozen
 * files. The list is grouped by folder and stays collapsed until it is
 * opened, so the conversation keeps its shape.
 */
export default function AIProposals({
  proposals,
  onReview,
  onDismiss,
  onApproveAll,
}: {
  proposals: AIProposal[];
  onReview: (proposal: AIProposal) => void;
  onDismiss: (proposal: AIProposal) => void;
  onApproveAll?: (proposals: AIProposal[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => groupByFolder(proposals), [proposals]);
  const pending = proposals.filter(
    (proposal) =>
      proposal.status !== "applied" && proposal.status !== "dismissed",
  );
  const files = new Set(proposals.map((proposal) => proposal.path)).size;
  const applied = proposals.filter(
    (proposal) => proposal.status === "applied",
  ).length;
  const dismissed = proposals.filter(
    (proposal) => proposal.status === "dismissed",
  ).length;

  return (
    <section className="ai-proposals" aria-label="Proposed changes">
      <div className="ai-proposals-header">
        <button
          type="button"
          className="ai-proposals-heading ai-proposals-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronDown
            size={13}
            className={
              open ? "ai-proposals-chevron open" : "ai-proposals-chevron"
            }
          />
          <FileDiff size={13} />
          <span>
            {files} {files === 1 ? "file" : "files"} changed
            {pending.length ? ` · ${pending.length} to review` : ""}
            {applied ? ` · ${applied} applied` : ""}
            {dismissed ? ` · ${dismissed} dismissed` : ""}
          </span>
        </button>
        {onApproveAll && pending.length > 0 && (
          <button
            type="button"
            className="ai-approve-all-btn"
            title="Approve and apply all proposals"
            onClick={() => void onApproveAll(proposals)}
          >
            Approve all
          </button>
        )}
      </div>
      {open && (
        <div className="ai-proposal-groups">
          {groups.map((group) => (
            <div className="ai-proposal-group" key={group.directory || "."}>
              <div className="ai-proposal-group-title">
                <FolderTree size={12} />
                <span>{group.directory || "Workspace root"}</span>
                <small>{group.proposals.length}</small>
              </div>
              {group.proposals.map((proposal) => (
                <div className="ai-proposal" key={proposal.id}>
                  <div>
                    <AttachmentIcon
                      kind="file"
                      path={proposal.path}
                      size={14}
                    />
                    <strong>
                      {proposal.path.split("/").pop() ?? proposal.path}
                    </strong>
                    <small>
                      {proposal.status === "applied"
                        ? "Applied to editor"
                        : proposal.create
                          ? "New file"
                          : "Edit"}
                    </small>
                  </div>
                  <footer>
                    <button
                      disabled={proposal.status === "applied"}
                      onClick={() => onReview(proposal)}
                    >
                      Review diff
                    </button>
                    {!["applied", "dismissed"].includes(proposal.status) && (
                      <button onClick={() => onDismiss(proposal)}>
                        Dismiss
                      </button>
                    )}
                    {proposal.status === "dismissed" && (
                      <small>Dismissed</small>
                    )}
                  </footer>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
