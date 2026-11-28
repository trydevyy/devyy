// Copyright (C) 2026 Devyy contributors
// SPDX-License-Identifier: GPL-3.0-only

import { nativeLinux } from "./native";

const singleNotchPixels = 28;
const gestureTimeout = 115;
const singleNotchDuration = 42;
const burstDuration = 28;

type Axis = "x" | "y";
type WheelTicks = WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
type WheelStep = {
  distance: number;
  started: number;
  duration: number;
  gentle: boolean;
  painted: boolean;
};
type WheelAnimation = {
  element: HTMLElement;
  position: "scrollTop" | "scrollLeft";
  origin: number;
  target: number;
  last: number;
  steps: WheelStep[];
  frame: number;
};
type WheelSample = Pick<WheelAnimation, "element" | "position"> & {
  direction: number;
  time: number;
};

function mouseWheelNotches(event: WheelTicks, axis: Axis, delta: number) {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE && Number.isInteger(delta))
    return delta;
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return 0;

  // WebKitGTK scales mouse ticks by the viewport and precise input by a
  // fixed line size. Check both fields so a trackpad tick stays direct.
  const ticks =
    -(axis === "x" ? (event.wheelDeltaX ?? 0) : (event.wheelDeltaY ?? 0)) / 120;
  // WebKit uses the widget's unzoomed size even when the CSS viewport is zoomed.
  const size =
    axis === "x"
      ? window.outerWidth || window.innerWidth
      : window.outerHeight || window.innerHeight;
  const step = Math.trunc(size ** (2 / 3));
  const mouseTicks = delta / step;
  const mouseError = Math.abs(mouseTicks - ticks);
  // Legacy wheelDelta reports whole 1/120ths of a tick. Accept fine wheel
  // movements as well as detents when they match the mouse scale more closely.
  return ticks &&
    mouseError <= 1 / 120 + 1e-6 &&
    mouseError < Math.abs(delta / 40 - ticks)
    ? mouseTicks
    : 0;
}

export function installLinuxWheelScroll() {
  if (!nativeLinux) return;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let pending: WheelAnimation | undefined;
  let lastInput: WheelSample | undefined;

  function cancelAnimation() {
    if (pending) cancelAnimationFrame(pending.frame);
    pending = undefined;
  }

  function stop() {
    cancelAnimation();
    lastInput = undefined;
  }

  function advance(now: number) {
    const state = pending;
    if (!state) return;
    const { element, position } = state;
    if (!element.isConnected || element[position] !== state.last) {
      stop();
      return;
    }

    let offset = state.origin;
    // Each wheel sample keeps its own deadline. Fast input adds distance
    // without restarting the motion for samples already on screen.
    state.steps = state.steps.filter((step) => {
      let progress = Math.max(
        0,
        Math.min(1, (now - step.started) / step.duration),
      );
      if (!step.gentle && !step.painted) {
        progress = Math.min(progress, 0.65);
        step.painted = progress > 0;
      }
      if (progress === 1) state.origin += step.distance;
      const fraction = step.gentle
        ? progress * progress * (3 - 2 * progress)
        : progress;
      offset += step.distance * fraction;
      return progress < 1;
    });
    element[position] = state.steps.length ? offset : state.target;
    state.last = element[position];
    if (state.steps.length) state.frame = requestAnimationFrame(advance);
    else pending = undefined;
  }

  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", stop, true);
  window.addEventListener("blur", stop);
  document.addEventListener(
    "wheel",
    (event) => {
      if (!event.deltaX && !event.deltaY) return;
      if (
        !event.cancelable ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        (event.deltaX && event.deltaY)
      ) {
        stop();
        return;
      }

      const axis = event.deltaX ? "x" : "y";
      const delta = mouseWheelNotches(
        event,
        axis,
        event.deltaX || event.deltaY,
      );
      if (!delta) {
        stop();
        return;
      }

      // xterm owns scrollback and mouse reporting. Form controls can also
      // use wheel input independently of their containing pane.
      const path = event.composedPath();
      if (
        path.some(
          (node) =>
            node instanceof HTMLElement &&
            node.matches(".xterm, input, select, textarea"),
        )
      ) {
        stop();
        return;
      }

      const position = axis === "x" ? "scrollLeft" : "scrollTop";
      const direction = Math.sign(delta);
      const time = event.timeStamp;
      for (const node of path) {
        if (!(node instanceof HTMLElement)) continue;
        const extent =
          axis === "x"
            ? node.scrollWidth - node.clientWidth
            : node.scrollHeight - node.clientHeight;
        const style = getComputedStyle(node);
        const overflow = axis === "x" ? style.overflowX : style.overflowY;
        if (!["auto", "scroll", "overlay"].includes(overflow)) continue;
        const overscroll =
          axis === "x" ? style.overscrollBehaviorX : style.overscrollBehaviorY;
        const from = node[position];
        const interval = lastInput ? time - lastInput.time : Infinity;
        const recent =
          lastInput?.element === node &&
          lastInput.position === position &&
          interval >= 0 &&
          interval <= gestureTimeout;
        const continued = recent && lastInput?.direction === direction;
        const magnitude = Math.abs(delta);
        const burst = magnitude > 1 || continued;
        const animation =
          pending?.element === node &&
          pending.position === position &&
          lastInput?.direction === direction &&
          pending.last === from
            ? pending
            : undefined;
        const base = animation?.target ?? from;
        const rate = continued
          ? (magnitude * 1000) / Math.max(12, interval)
          : burst
            ? (magnitude * 1000) / 55
            : 0;
        const gain = Math.min(
          84,
          singleNotchPixels + 18 * Math.log1p(rate / 9),
        );
        const rtl = axis === "x" && style.direction === "rtl";
        const target = Math.max(
          rtl ? -extent : 0,
          Math.min(rtl ? 0 : extent, base + delta * gain),
        );
        if (target === from) {
          if (overscroll === "contain" || overscroll === "none") {
            stop();
            return;
          }
          continue;
        }

        event.preventDefault();
        lastInput = { element: node, position, direction, time };
        const root = document.documentElement;
        if (
          reducedMotion.matches ||
          root.dataset.motion === "reduced" ||
          root.style.getPropertyValue("--enter-duration") === "0ms"
        ) {
          cancelAnimation();
          node[position] = target;
          return;
        }

        if (target === base) return;
        const gentle = !recent && !burst;
        const step: WheelStep = {
          distance: target - base,
          started: performance.now(),
          duration: gentle ? singleNotchDuration : burstDuration,
          gentle,
          painted: false,
        };
        if (animation) {
          animation.target = target;
          animation.steps.push(step);
          return;
        }

        cancelAnimation();
        pending = {
          element: node,
          position,
          origin: from,
          target,
          last: from,
          steps: [step],
          frame: requestAnimationFrame(advance),
        };
        return;
      }
      stop();
    },
    { passive: false },
  );
}
