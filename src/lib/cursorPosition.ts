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

import { useSyncExternalStore } from "react";

export interface CursorPosition {
  line: number;
  col: number;
}

let position: CursorPosition = { line: 1, col: 1 };
const listeners = new Set<() => void>();

/**
 * The cursor position lives outside React state.
 *
 * Moving the caret happens on every keystroke. Keeping it in component
 * state would re-render the whole workbench each time, so only the small
 * parts that show the position subscribe to it.
 */
export function setCursorPosition(next: CursorPosition) {
  if (position.line === next.line && position.col === next.col) return;
  position = next;
  listeners.forEach((listener) => listener());
}

export function cursorPosition() {
  return position;
}

export function useCursorPosition() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => position,
  );
}
