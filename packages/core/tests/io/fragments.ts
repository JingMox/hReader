// This layer: the adversarial corpus for fragment validation plus the single entry point
// for "error code + message"; no assertions.

import { parseFragment } from "../../src/ops/patch-node";

export interface RejectedFragment {
  readonly fragment: string;
  readonly code: string;
  /** String that must appear in the message: the right code naming the wrong thing is still a failure. */
  readonly marker: string;
}

export interface FragmentFailure {
  readonly code: string;
  readonly message: string;
}

export const rejectedFragmentOf = (fragment: string): FragmentFailure => {
  try {
    parseFragment(fragment);
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    const message: unknown = Reflect.get(Object(error), "message");
    return {
      code: typeof code === "string" ? code : "no_code",
      message: typeof message === "string" ? message : "no_message",
    };
  }
  return { code: "no_throw", message: "" };
};

export const REJECTED_FRAGMENTS: RejectedFragment[] = [
  { fragment: "<ScRiPt>alert(1)</ScRiPt>", code: "forbidden_content", marker: "<script>" },
  { fragment: '<svg onload="alert(1)"></svg>', code: "forbidden_content", marker: "onload" },
  { fragment: '<p onfocus="x()">y</p>', code: "forbidden_content", marker: "onfocus" },
  {
    fragment: '<a href="&#106;avascript:alert(1)">x</a>',
    code: "forbidden_content",
    marker: "javascript:",
  },
  {
    fragment: '<meta http-equiv="refresh" content="0;url=x">',
    code: "forbidden_content",
    marker: "meta http-equiv",
  },
  { fragment: "<p>a</p><p>b</p>", code: "invalid_fragment", marker: "恰好有一个根元素" },
  { fragment: "纯文本", code: "invalid_fragment", marker: "根不是元素" },
  {
    fragment: "<p>a</style><style>body{}</style></p>",
    code: "forbidden_content",
    marker: "<style>",
  },
  {
    fragment: '<a href="JaVa\tScRiPt:alert(1)">x</a>',
    code: "forbidden_content",
    marker: "javascript:",
  },
  {
    fragment: '<img src="data:text/html;base64,eA==">',
    code: "forbidden_content",
    marker: "data:",
  },
  { fragment: '<P ONCLICK="x">y</P>', code: "forbidden_content", marker: "onclick" },
  { fragment: "<!-- 只有注释 -->", code: "invalid_fragment", marker: "根不是元素" },
  { fragment: "", code: "invalid_fragment", marker: "根元素" },
  { fragment: "   \n\t ", code: "invalid_fragment", marker: "根元素" },
  { fragment: "<!-- only a comment -->", code: "invalid_fragment", marker: "根不是元素" },
  // Single-root but unclosed/cross-nested fragments are **no longer illegal**:
  // `fragment.ts` now "parses first, validates after" — optional end tags are auto-closed
  // by HTML5 error-tolerant parsing (see the two contrast entries in ACCEPTED_FRAGMENTS).
  // Bare `<tr>` / `<td>` fragments are the same: `CONTEXT_ANCESTORS` wraps them in a
  // `<table><tbody>` ancestor chain for parsing, and they come back as the same element,
  // so they belong to ACCEPTED_FRAGMENTS (see the two entries below).
];

/** Shell optional, structure intact: these must be accepted, or "rejection" has no control group. */
export const ACCEPTED_FRAGMENTS: readonly { readonly fragment: string; readonly tag: string }[] = [
  { fragment: "<p>普通</p>", tag: "p" },
  { fragment: "<html><body><p>外壳</p></body></html>", tag: "p" },
  { fragment: "<div><!-- 注释 --><p>带注释</p></div>", tag: "div" },
  { fragment: "<ul><li>a<li>b</ul>", tag: "ul" },
  // Negative control: a table only gets table context when the whole table is the fragment.
  { fragment: "<table><tr><td>x</td></tr></table>", tag: "table" },
  // Table-structure fragments: parsing alone would drop the tags; with the ancestor chain
  // the tags survive parsing, so they are accepted (landing position: fragment-gate-io).
  { fragment: "<tr><td>b</td></tr>", tag: "tr" },
  { fragment: "<td>b</td>", tag: "td" },
  // Unclosed and cross-nested: still a single-root element after HTML5 error-tolerant
  // parsing, so accepted (rejecting them would mean reinventing parser rules).
  { fragment: "<div>", tag: "div" },
  { fragment: "<b><i>x</b></i>", tag: "b" },
];
