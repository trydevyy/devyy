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

import { useEffect } from "react";
import type { UpdateProgress } from "../lib/buildInfo";
import DevyyLogo from "./DevyyLogo";

const stages: Record<UpdateProgress["stage"], string> = {
  checking: "Checking release files",
  downloading: "Downloading update",
  verifying: "Verifying download",
  installing: "Installing update",
  restarting: "Restarting Devyy",
};

export default function UpdateOverlay({
  version,
  progress,
  error,
  onClose,
}: {
  version: string;
  progress: UpdateProgress;
  error?: string;
  onClose: () => void;
}) {
  const percent =
    progress.total && progress.stage === "downloading"
      ? Math.min(100, Math.floor((progress.downloaded / progress.total) * 100))
      : undefined;

  useEffect(() => {
    if (!error) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [error, onClose]);

  return (
    <div
      className="update-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={
        error ? "Update couldn’t finish" : `Updating to Devyy ${version}`
      }
    >
      <div className="update-overlay-content">
        <DevyyLogo size={72} />

        {error ? (
          <div className="update-overlay-error">
            <p role="alert">{error}</p>
            <button className="setting-action" onClick={onClose} autoFocus>
              Close
            </button>
          </div>
        ) : (
          <div className="update-overlay-progress-group">
            <div
              className="update-progress"
              role="progressbar"
              aria-label="Update progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              {percent !== undefined && (
                <span style={{ width: `${percent}%` }} />
              )}
            </div>
            <p className="update-overlay-status" role="status">
              {stages[progress.stage]}
              {percent !== undefined ? ` · ${percent}%` : ""}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
