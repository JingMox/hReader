// Fail-closed output audit. Everything upstream is construction; this is the
// check that decides whether the constructed bytes may leave the worker at
// all. The final HTML is re-parsed with parse5 — the same parser the host's
// sanitize layer uses — and the first construct that could only have come
// from a rewrite bug or hostile input refuses the whole capture with
// `unsafe_output`. The checks duplicate the serializer's invariants on
// purpose: escaping is the mechanism, this gate is the guarantee that the
// mechanism held. Nothing here can turn a good capture bad — every forbidden
// shape is one the serializer never emits legitimately.

import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";

import { normalizedScheme, tokenizeSrcset, URL_ATTRS } from "./serialize.ts";

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Parent = DefaultTreeAdapterTypes.ParentNode;

const SCHEME_BLOCKED = (scheme: string): boolean =>
  scheme === "javascript:" || scheme === "vbscript:";

/** `data:` is only dangerous as a document — `data:text/html` navigates to markup. */
const dangerousUrl = (value: string): boolean => {
  if (SCHEME_BLOCKED(normalizedScheme(value))) return true;
  const flat = value.replaceAll(/[\s\p{Cc}]/gu, "").toLowerCase();
  return flat.startsWith("data:text/html");
};

// Spec candidate parsing (shared tokenizer): the url runs until whitespace
// with commas inside — `a.png, javascript:x 1x` is ONE candidate whose url is
// `a.png`; `javascript:x` is inert descriptor text. Only real candidate urls
// are checked — descriptor positions can never be fetched.
const srcsetUrls = (value: string): readonly string[] =>
  tokenizeSrcset(value).map((cand) => cand.url);

const textOf = (el: P5Element): string =>
  el.childNodes.map((c) => ("value" in c ? c.value : "")).join("");

const attrValue = (el: P5Element, name: string): string | undefined =>
  el.attrs.find((a) => a.name === name)?.value;

const SMIL_TAGS: ReadonlySet<string> = new Set([
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "discard",
]);

const checkElement = (el: P5Element): string | undefined => {
  // Foreign-content tag names keep their case (`animateMotion`); html tags are
  // already lowercase. Normalize so both namespaces are checked.
  const tag = el.tagName.toLowerCase();
  if (tag === "script") return "script element in output";
  if (SMIL_TAGS.has(tag)) return `smil element ${el.tagName} in output`;
  if (el.tagName === "meta") {
    const equiv = (attrValue(el, "http-equiv") ?? "").trim().toLowerCase();
    if (equiv === "refresh") return "meta refresh in output";
  }
  if (el.tagName === "style" && textOf(el).toLowerCase().includes("</style")) {
    return "literal </style inside style text";
  }
  for (const attr of el.attrs) {
    if (attr.name.startsWith("on")) return `handler attribute ${attr.name} in output`;
    if (attr.name === "srcset") {
      for (const url of srcsetUrls(attr.value)) {
        if (dangerousUrl(url)) return `dangerous srcset url in output`;
      }
    } else if (URL_ATTRS.has(attr.name) && dangerousUrl(attr.value)) {
      return `dangerous ${attr.name} url in output`;
    }
  }
  return undefined;
};

/**
 * Re-parse the finished capture and return why it is unsafe, or undefined
 * when clean. `<template>` contents are walked too — a template is inert on
 * its own but its contents become live the moment they are cloned, so the
 * audit treats them exactly like ordinary markup.
 */
export const unsafeOutputReason = (html: string): string | undefined => {
  const doc = parse5(html, { scriptingEnabled: true });
  const stack: P5Node[] = [...doc.childNodes];
  let node = stack.pop();
  while (node !== undefined) {
    if ("tagName" in node) {
      const bad = checkElement(node);
      if (bad !== undefined) return bad;
    }
    if (node.nodeName === "template" && "content" in node) {
      stack.push((node as { content: P5Parent }).content);
    }
    if ("childNodes" in node) {
      stack.push(...node.childNodes);
    }
    node = stack.pop();
  }
  return undefined;
};
