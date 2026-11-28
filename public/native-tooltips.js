// Copyright (C) 2026 Devyy contributors
// SPDX-License-Identifier: GPL-3.0-only

// WKWebView and WebView2 show native tooltips for HTML and SVG titles.
// Keep the accessibility text without exposing it to the WebView hover UI.
(() => {
  const titles = "[title], svg title";
  const controls =
    'a[href], button, iframe, input, select, textarea, [role="button"], [role="link"], [role="tab"]';
  const labels = new WeakMap();

  function preserveText(element, text, preferName) {
    const previous = labels.get(element);
    const owns = (attribute) =>
      previous?.attribute === attribute &&
      element.getAttribute(attribute) === previous.text;
    const hasName =
      element.hasAttribute("aria-labelledby") ||
      (element.hasAttribute("aria-label") && !owns("aria-label"));
    if (hasName && element.getAttribute("aria-label") === text) return;
    const attribute =
      preferName && !hasName ? "aria-label" : "aria-description";
    if (
      (element.hasAttribute(attribute) && !owns(attribute)) ||
      (attribute === "aria-description" &&
        element.hasAttribute("aria-describedby"))
    )
      return;
    if (
      previous &&
      previous.attribute !== attribute &&
      owns(previous.attribute)
    ) {
      element.removeAttribute(previous.attribute);
    }
    element.setAttribute(attribute, text);
    labels.set(element, { attribute, text });
  }

  function suppress(element) {
    if (
      element.namespaceURI === "http://www.w3.org/2000/svg" &&
      element.localName === "title"
    ) {
      const owner = element.parentElement;
      const text = element.textContent.trim();
      if (text) {
        if (owner) preserveText(owner, text, true);
        element.textContent = "";
      }
      return;
    }
    const text = element.getAttribute("title")?.trim();
    if (!text) return;
    const namedByContent =
      element.labels?.length ||
      element.textContent.trim() ||
      element.querySelector('img[alt]:not([alt=""]), svg[aria-label]');
    preserveText(
      element,
      text,
      element.localName === "iframe" ||
        (element.matches(controls) && !namedByContent),
    );
    element.removeAttribute("title");
  }

  function suppressTree(root) {
    if (root instanceof Element && root.matches(titles)) suppress(root);
    root.querySelectorAll(titles).forEach(suppress);
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        suppress(record.target);
      } else if (record.type === "characterData") {
        const title = record.target.parentElement?.closest("svg title");
        if (title) suppress(title);
      } else {
        if (
          record.target instanceof Element &&
          record.target.matches("svg title")
        )
          suppress(record.target);
        for (const node of record.addedNodes) {
          if (node instanceof Element) suppressTree(node);
        }
      }
    }
  });
  const options = {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["title"],
  };
  observer.observe(document, options);
  suppressTree(document);

  // Custom elements can introduce their own open shadow trees.
  const shadows = new WeakSet();
  document.addEventListener(
    "pointerover",
    (event) => {
      for (const node of event.composedPath()) {
        if (!(node instanceof ShadowRoot) || shadows.has(node)) continue;
        shadows.add(node);
        observer.observe(node, options);
        suppressTree(node);
      }
    },
    true,
  );
})();
