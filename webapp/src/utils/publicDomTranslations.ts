import type { Language } from "../types";

type TextMap = Record<string, string>;

type Translation = { original: string; rendered: string };
const textOriginals = new WeakMap<Text, Translation>();
const attrOriginals = new WeakMap<Element, Record<string, Translation>>();

function shouldSkipElement(element: Element) {
  return Boolean(element.closest("[data-no-translate], [data-dynamic-text]"));
}

function isDynamicText(value: string) {
  return /^\d+$/.test(value.trim());
}

function translateValue(value: string, language: Language, dictionary: TextMap) {
  if (language === "fr") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const normalized = trimmed.replace(/\s+/g, " ");
  const translated = dictionary[trimmed] || dictionary[normalized];
  if (typeof translated !== "string") return value;
  return value.replace(trimmed, translated);
}

export function translatePublicDom(
  root: ParentNode,
  language: Language,
  dictionary: TextMap,
) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (["SCRIPT", "STYLE", "TEXTAREA"].includes(parent.tagName)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (shouldSkipElement(parent)) return NodeFilter.FILTER_REJECT;
      if (!node.textContent?.trim()) return NodeFilter.FILTER_REJECT;
      if (isDynamicText(node.textContent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes: Text[] = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text);

  textNodes.forEach((node) => {
    // React may reuse a node for different content between renders.
    const current = node.data;
    const previous = textOriginals.get(node);
    const original = current === previous?.rendered ? previous.original : current;
    const rendered = translateValue(original, language, dictionary);
    textOriginals.set(node, { original, rendered });
    if (rendered !== current) node.data = rendered;
  });

  root.querySelectorAll?.("[placeholder], [aria-label], [title]").forEach(
    (element) => {
      if (shouldSkipElement(element)) return;
      const originals = attrOriginals.get(element) || {};
      ["placeholder", "aria-label", "title"].forEach((attribute) => {
        const current = element.getAttribute(attribute);
        if (!current) return;
        const previous = originals[attribute];
        const original = current === previous?.rendered ? previous.original : current;
        const rendered = translateValue(original, language, dictionary);
        originals[attribute] = { original, rendered };
        if (rendered !== current) element.setAttribute(attribute, rendered);
      });
      attrOriginals.set(element, originals);
    },
  );
}
