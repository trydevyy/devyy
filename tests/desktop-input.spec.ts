// Copyright (C) 2026 Devyy contributors
// SPDX-License-Identifier: GPL-3.0-only

import { expect, test } from "@playwright/test";

test("Linux wheel distance follows cadence and settles without a momentum tail", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
    Object.defineProperty(window, "outerHeight", {
      get: () => Math.round(window.innerHeight * 1.05),
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main" },
        },
        transformCallback: () => 1,
        invoke: async (cmd: string) =>
          cmd === "set_appearance" ? { material: "solid" } : null,
      },
    });
  });
  await page.goto("/?playground=1");
  const tree = page.locator(".file-tree");
  await expect(tree.locator(".tree-file").first()).toBeVisible();
  const result = await tree.evaluate(async (el) => {
    el.style.maxHeight = "40px";
    const spacer = document.createElement("div");
    spacer.style.minHeight = "800px";
    el.append(spacer);
    const step = Math.trunc(outerHeight ** (2 / 3));
    const send = (
      deltaY: number,
      ticks: number,
      timestamp = performance.now(),
    ) => {
      const event = new WheelEvent("wheel", {
        deltaY,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "wheelDeltaY", { value: ticks });
      Object.defineProperty(event, "timeStamp", { value: timestamp });
      return !el.dispatchEvent(event);
    };
    const animated = send(step, -120);
    const start = el.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const single = el.scrollTop;
    const gestureStart = performance.now() + 150;
    send(step, -120, gestureStart);
    const accumulated = send(step, -120, gestureStart + 14);
    const fastStart = el.scrollTop;
    const burstFrames = [];
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
      burstFrames.push(el.scrollTop);
    }
    await new Promise((resolve) => setTimeout(resolve, 45));
    const fastDistance = el.scrollTop - single;
    send(-step, 120, gestureStart + 30);
    await new Promise((resolve) => setTimeout(resolve, 65));
    const reversed = el.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 65));
    const settled = el.scrollTop;
    el.scrollTop = single;
    send(step, -120, gestureStart + 300);
    send(step, -120, gestureStart + 380);
    await new Promise((resolve) => setTimeout(resolve, 90));
    const slowDistance = el.scrollTop - single;
    el.scrollTop = 0;
    const fineWheel = send(step / 4, -30, gestureStart + 600);
    await new Promise((resolve) => setTimeout(resolve, 70));
    const fineDistance = el.scrollTop;
    const precise = send(5.25, -14);
    const preciseWholeTick = send(40, -120);
    return {
      animated,
      accumulated,
      start,
      single,
      fastStart,
      burstFrames,
      fastDistance,
      slowDistance,
      reversed,
      settled,
      fineWheel,
      fineDistance,
      precise,
      preciseWholeTick,
    };
  });
  expect(result.animated).toBe(true);
  expect(result.accumulated).toBe(true);
  expect(result.start).toBe(0);
  expect(result.single).toBe(28);
  expect(result.fastStart).toBe(28);
  expect(
    result.burstFrames.some(
      (offset) => offset > 28 && offset < 28 + result.fastDistance,
    ),
  ).toBe(true);
  expect(result.slowDistance).toBeGreaterThan(56);
  expect(result.fastDistance).toBeGreaterThan(result.slowDistance + 15);
  expect(result.reversed).toBe(result.fastDistance);
  expect(result.settled).toBe(result.reversed);
  expect(result.fineWheel).toBe(true);
  expect(result.fineDistance).toBe(7);
  expect(result.precise).toBe(false);
  expect(result.preciseWholeTick).toBe(false);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
  const immediate = await tree.evaluate((el) => {
    const event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaMode: WheelEvent.DOM_DELTA_LINE,
      deltaY: 1,
    });
    el.dispatchEvent(event);
    return el.scrollTop;
  });
  expect(immediate).toBe(35);
});

test("desktop tooltip policy preserves labels, links and frame names", async ({
  page,
}) => {
  await page.addInitScript({ path: "public/native-tooltips.js" });
  await page.goto("/?playground=1");
  await expect(page.locator(".file-tree")).toBeVisible();
  await expect(page.locator('[title]:not([title=""])')).toHaveCount(0);
  await expect(page).toHaveTitle(/Development environment/);
  await page.evaluate(() => {
    const fixtures = document.createElement("section");
    fixtures.innerHTML = `
      <button id="icon-action" title="Refresh"><svg aria-hidden="true"></svg></button>
      <a id="docs-link" href="#docs" title="Documentation details">Docs</a>
      <svg id="file-image" role="img"><title>File image</title></svg>
      <iframe title="Fixture frame" sandbox="allow-scripts" srcdoc="<button title='Child action'></button>"></iframe>
    `;
    document.body.append(fixtures);
  });
  const button = page.getByRole("button", { name: "Refresh", exact: true });
  await expect(button).toBeAttached();
  await expect(button).not.toHaveAttribute("title");
  await button.evaluate((element) =>
    element.setAttribute("title", "Reload files"),
  );
  await expect(
    page.getByRole("button", { name: "Reload files" }),
  ).toBeAttached();
  const link = page.getByRole("link", { name: "Docs", exact: true });
  await expect(link).toHaveAttribute("href", "#docs");
  await expect(link).toHaveAccessibleDescription("Documentation details");
  await expect(link).not.toHaveAttribute("title");
  await expect(page.getByRole("img", { name: "File image" })).toBeAttached();
  await expect(page.locator("#file-image title")).toBeEmpty();
  const frame = page.frameLocator('iframe[aria-label="Fixture frame"]');
  await expect(
    frame.getByRole("button", { name: "Child action" }),
  ).not.toHaveAttribute("title");
});
