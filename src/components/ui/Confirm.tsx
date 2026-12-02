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

import { createPortal } from "react-dom";
import { AnimatePresence } from "motion/react";
import { useDialogMotion } from "../../lib/motion";
import ModalBackdrop from "./ModalBackdrop";
import { MotionModalSurface, ModalActions } from "./ModalSurface";
import * as Alert from "@radix-ui/react-alert-dialog";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle } from "lucide-react";
export interface Confirmation {
  title?: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  rememberLabel?: string;
  onRemember?: () => void;
  action?: () => Promise<void>;
}
export type RequestConfirmation = (options: Confirmation) => Promise<boolean>;
type Request = Confirmation & {
  resolve: (value: boolean) => void;
  container: HTMLDialogElement | null;
};
const Context = createContext<RequestConfirmation>(() =>
  Promise.resolve(false),
);
export const useConfirm = () => useContext(Context);
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const animation = useDialogMotion();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remember, setRemember] = useState(false);
  const [queue, setQueue] = useState<Request[]>([]);
  const requests = useRef<Request[]>([]);
  const confirm = useCallback(
    (options: Confirmation) =>
      new Promise<boolean>((resolve) => {
        const container =
          document.activeElement?.closest<HTMLDialogElement>("dialog[open]") ??
          null;
        const next = { ...options, resolve, container };
        requests.current.push(next);
        setQueue([...requests.current]);
      }),
    [],
  );
  const finish = (value: boolean) => {
    const request = requests.current.shift();
    if (value && remember) request?.onRemember?.();
    request?.resolve(value);
    setError("");
    setRemember(false);
    setQueue([...requests.current]);
  };
  async function accept() {
    if (pending.current) return;
    const action = requests.current[0]?.action;
    if (!action) {
      finish(true);
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      finish(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  useEffect(
    () => () => {
      requests.current.splice(0).forEach((request) => request.resolve(false));
    },
    [],
  );
  const last = useRef<Request | undefined>(undefined);
  if (queue[0]) last.current = queue[0];
  const current = queue[0] ?? last.current;
  return (
    <Context.Provider value={confirm}>
      {children}
      <Alert.Root
        open={queue.length > 0}
        onOpenChange={(open) => {
          if (!open && !pending.current && requests.current.length)
            finish(false);
        }}
      >
        {createPortal(
          <AnimatePresence>
            {queue.length > 0 && (
              <Alert.Overlay forceMount asChild key="overlay">
                <ModalBackdrop
                  className="devyy-dialog-overlay"
                  onClick={(event) => {
                    if (
                      event.target === event.currentTarget &&
                      !pending.current &&
                      requests.current.length
                    )
                      finish(false);
                  }}
                />
              </Alert.Overlay>
            )}
            {queue.length > 0 && (
              <Alert.Content
                asChild
                forceMount
                key="confirmation"
                onEscapeKeyDown={(event) => {
                  if (pending.current) event.preventDefault();
                }}
              >
                <MotionModalSurface
                  {...animation}
                  className="devyy-confirm compact-dialog"
                  data-escape-scope="active"
                >
                  <header className="devyy-modal-heading">
                    <span
                      className={`devyy-dialog-symbol ${current?.danger ? "danger" : ""}`}
                    >
                      <AlertTriangle size={21} />
                    </span>
                    <Alert.Title>
                      {current?.title ?? "Confirm action"}
                    </Alert.Title>
                  </header>
                  <div className="compact-dialog-content">
                    <Alert.Description>
                      {current?.description}
                    </Alert.Description>
                    {error && (
                      <p className="form-error" role="alert">
                        {error}
                      </p>
                    )}
                    {current?.rememberLabel && (
                      <label className="confirm-remember">
                        <input
                          type="checkbox"
                          checked={remember}
                          disabled={busy}
                          onChange={(event) =>
                            setRemember(event.target.checked)
                          }
                        />
                        {current.rememberLabel}
                      </label>
                    )}
                  </div>
                  <ModalActions>
                    <Alert.Cancel
                      className="devyy-button"
                      disabled={busy}
                      onClick={(event) => {
                        event.preventDefault();
                        finish(false);
                      }}
                    >
                      Cancel
                    </Alert.Cancel>
                    <Alert.Action
                      className={`devyy-button ${current?.danger ? "danger" : "primary"}`}
                      disabled={busy}
                      aria-busy={busy}
                      onClick={(event) => {
                        event.preventDefault();
                        void accept();
                      }}
                    >
                      {current?.confirmLabel ?? "Continue"}
                    </Alert.Action>
                  </ModalActions>
                </MotionModalSurface>
              </Alert.Content>
            )}
          </AnimatePresence>,
          current?.container?.isConnected ? current.container : document.body,
        )}
      </Alert.Root>
    </Context.Provider>
  );
}
