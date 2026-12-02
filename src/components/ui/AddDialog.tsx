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

import { AnimatePresence } from "motion/react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import {
  NativeModal,
  ModalHeader,
  ModalActions,
  ModalBody,
} from "./ModalSurface";
import { DialogToastHost } from "./ErrorToast";

/**
 * The shared shell for the dialogs that add something.
 *
 * Every "add" dialog in Devyy uses the same heading, body, and action bar so
 * the workbench feels like one application.
 */
export default function AddDialog({
  open,
  layout,
  title,
  description,
  icon,
  toastHost,
  formId = "devyy-add-dialog-form",
  busy,
  submitDisabled,
  onClose,
  onSubmit,
  submitLabel,
  cancelLabel = "Cancel",
  children,
  extraActions,
}: {
  open: boolean;
  layout?: "server" | "connection" | "port";
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  toastHost?: string;
  formId?: string;
  busy?: boolean;
  submitDisabled?: boolean;
  onClose: () => void;
  onSubmit: (form: HTMLFormElement) => void;
  submitLabel: string;
  cancelLabel?: string;
  children: ReactNode;
  extraActions?: ReactNode;
}) {
  return createPortal(
    <AnimatePresence>
      {open && (
        <NativeModal
          className={`devyy-modal-form devyy-add-dialog ${layout ? `service-dialog service-dialog-${layout}` : ""}`}
          aria-labelledby="devyy-add-dialog-title"
          onCancel={(event) => {
            event.preventDefault();
            if (!busy) onClose();
          }}
        >
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && !submitDisabled) onSubmit(event.currentTarget);
            }}
          >
            <ModalHeader
              id="devyy-add-dialog-title"
              title={title}
              description={description}
              icon={icon}
              busy={busy}
              onClose={onClose}
            />
            <ModalBody className="devyy-add-dialog-body">{children}</ModalBody>
            <ModalActions>
              {extraActions}
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={onClose}
              >
                {cancelLabel}
              </button>
              <button
                type="submit"
                className="button primary"
                disabled={busy || submitDisabled}
                aria-busy={busy}
              >
                {submitLabel}
              </button>
            </ModalActions>
          </form>
          {toastHost && <DialogToastHost id={toastHost} />}
        </NativeModal>
      )}
    </AnimatePresence>,
    document.body,
  );
}
