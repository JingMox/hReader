// This layer: argument validation and intent construction for the new/normalize/read/patch/check/undo document commands; no fs.

import { basename, dirname, extname, join } from "node:path";

import {
  DEFAULT_DOC_KIND,
  DEFAULT_STYLE_ID,
  DOC_KINDS,
  isDocKind,
  type PatchAction,
} from "@hreader/core";

import {
  absoluteOf,
  commonOf,
  failure,
  homeOf,
  intInRange,
  strictOf,
  unusedFlag,
  type HtmlSource,
  type ParsedArgs,
} from "./intent";
import type { Raw } from "./raw";
import { templateConflictOf } from "./template";

const MAX_BYTES_CEILING = 10_000_000;

const ACTIONS: readonly string[] = ["replace", "insert_before", "insert_after", "append", "delete"];

const NEW_FLAGS = [
  "--force",
  "--json",
  "--kind",
  "--template",
  "--title",
  "--visual",
  "--workspace",
];

/** With `--template` the command is the `hr template new` alias, which understands `--home`; the skeleton path does not. */
const NEW_TEMPLATE_FLAGS = [...NEW_FLAGS, "--home"];

const IMPORT_FLAGS = ["--force", "--json", "--kind", "--out", "--title", "--workspace"];

/** Default output sits next to the source with a `.hr` infix: `a.html` → `a.hr.html`, `a` → `a.hr.html`. */
const defaultImportOutOf = (file: string): string =>
  join(dirname(file), `${basename(file, extname(file))}.hr.html`);

export const importIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", ...extra] = rest;
  const out = raw.values.get("--out");
  const problem =
    extra.length > 0
      ? `import 只接受 1 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "import 缺少 <file>"
        : raw.values.get("--title") === ""
          ? "--title 不能为空"
          : out === ""
            ? "--out 不能为空"
            : unusedFlag(raw, IMPORT_FLAGS);
  if (problem !== undefined) return failure(problem, "import");
  const docKind = raw.values.get("--kind");
  if (docKind !== undefined && !isDocKind(docKind)) {
    return failure(`未知的 --kind：${docKind}（可选：${DOC_KINDS.join(" | ")}）`, "import");
  }
  const path = absoluteOf(file, cwd);
  const target = absoluteOf(out ?? defaultImportOutOf(file), cwd);
  // Lexical gate first: `--out` pointing at the source file overwrites the input itself — a usage error (exit 2), not the write guard's job.
  if (target === path) return failure("--out 不能指向源文件自身", "import");
  return {
    ok: true,
    intent: {
      kind: "import",
      path,
      docKind,
      title: raw.values.get("--title"),
      out: target,
      force: raw.switches.has("--force"),
      ...commonOf(raw, cwd),
    },
  };
};

const isAction = (value: string): value is PatchAction => ACTIONS.includes(value);

const newShapeProblemOf = (raw: Raw, rest: readonly string[]): string | undefined => {
  const [file = "", ...extra] = rest;
  if (extra.length > 0) return `new 只接受 1 个位置参数，多出 ${String(extra.length)} 个`;
  if (file === "") return "new 缺少 <file>";
  if (raw.values.get("--template") === "") return "--template 不能为空";
  if (raw.values.get("--title") === "") return "--title 不能为空";
  return unusedFlag(
    raw,
    raw.values.get("--template") === undefined ? NEW_FLAGS : NEW_TEMPLATE_FLAGS,
  );
};

export const newIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const problem = newShapeProblemOf(raw, rest);
  if (problem !== undefined) return failure(problem, "new");
  const [file = ""] = rest;
  // `hr new --template <id>` is an alias for `hr template new`: same intent, so both paths share one output contract.
  const template = raw.values.get("--template");
  if (template !== undefined) {
    const conflict = templateConflictOf(raw);
    if (conflict !== undefined) return failure(conflict, "new");
    return {
      ok: true,
      intent: {
        kind: "templateNew",
        path: absoluteOf(file, cwd),
        template,
        title: raw.values.get("--title"),
        ...homeOf(raw, cwd),
        ...commonOf(raw, cwd),
      },
    };
  }
  const docKind = raw.values.get("--kind") ?? DEFAULT_DOC_KIND;
  if (!isDocKind(docKind)) {
    return failure(`未知的 --kind：${docKind}（可选：${DOC_KINDS.join(" | ")}）`, "new");
  }
  return {
    ok: true,
    intent: {
      kind: "new",
      path: absoluteOf(file, cwd),
      docKind,
      // Default title is the file name (sans extension): produce a readable draft first; the title can be patched later.
      title: raw.values.get("--title") ?? basename(file, extname(file)),
      // The default theme is decided here; validity is checked in core (`loadThemeCss`).
      visual: raw.values.get("--visual") ?? DEFAULT_STYLE_ID,
      force: raw.switches.has("--force"),
      ...commonOf(raw, cwd),
    },
  };
};

/** Only fills in ids, touches no other bytes: `--write` persists, otherwise the result just goes to stdout. */
export const normalizeIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", ...extra] = rest;
  const problem =
    extra.length > 0
      ? `normalize 只接受 1 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "normalize 缺少 <file>"
        : unusedFlag(raw, ["--json", "--write", "--workspace"]);
  if (problem !== undefined) return failure(problem, "normalize");
  return {
    ok: true,
    intent: {
      kind: "normalize",
      path: absoluteOf(file, cwd),
      write: raw.switches.has("--write"),
      ...commonOf(raw, cwd),
    },
  };
};

export const outlineIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", ...extra] = rest;
  const problem =
    extra.length > 0
      ? `outline 只接受 1 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "outline 缺少 <file>"
        : unusedFlag(raw, ["--json", "--workspace"]);
  if (problem !== undefined) return failure(problem, "outline");
  return {
    ok: true,
    intent: { kind: "outline", path: absoluteOf(file, cwd), ...commonOf(raw, cwd) },
  };
};

/** The `--address` vs positional-target fork shared by `read` and `patch`: `verb` only feeds the missing-positional wording. */
const addressProblemOf = (raw: Raw, target: string, verb: "read" | "patch"): string | undefined => {
  const addresses = raw.addresses;
  if (addresses.length > 1) return "--address 只能给一次";
  if (addresses[0] === "") return "--address 不能为空";
  if (target !== "" && addresses.length > 0) return "nodeId 和 address 只能给一个";
  if (target === "" && addresses.length === 0) return `${verb} 缺少 <nodeId|selector>`;
  return undefined;
};

export const readIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", target = "", ...extra] = rest;
  const message =
    extra.length > 0
      ? `read 只接受 2 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "read 缺少 <file>"
        : (addressProblemOf(raw, target, "read") ??
          unusedFlag(raw, ["--address", "--json", "--max-bytes", "--workspace"]));
  if (message !== undefined) return failure(message, "read");
  const maxBytes = intInRange(raw, "--max-bytes", 1, MAX_BYTES_CEILING);
  if (maxBytes === "invalid") {
    return failure(`--max-bytes 必须是 1..${String(MAX_BYTES_CEILING)} 的整数`, "read");
  }
  return {
    ok: true,
    intent: {
      kind: "read",
      path: absoluteOf(file, cwd),
      target,
      address: raw.addresses[0],
      maxBytes,
      ...commonOf(raw, cwd),
    },
  };
};

type SourceResult =
  | { readonly ok: true; readonly source: HtmlSource | undefined }
  | { readonly ok: false; readonly message: string };

const sourceOf = (raw: Raw, action: PatchAction, cwd: string): SourceResult => {
  const inline = raw.values.get("--html");
  const file = raw.values.get("--html-file");
  const stdin = raw.switches.has("--html-stdin");
  const given = [inline !== undefined, file !== undefined, stdin].filter((hit) => hit).length;
  if (action === "delete") {
    return given === 0
      ? { ok: true, source: undefined }
      : { ok: false, message: "delete 不接受 --html / --html-file / --html-stdin" };
  }
  if (given !== 1) {
    return { ok: false, message: "--html / --html-file / --html-stdin 必须且只能给一个" };
  }
  if (inline !== undefined) return { ok: true, source: { kind: "inline", text: inline } };
  if (file !== undefined)
    return { ok: true, source: { kind: "file", path: absoluteOf(file, cwd) } };
  return { ok: true, source: { kind: "stdin" } };
};

export const patchIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", nodeId = "", ...extra] = rest;
  const message =
    extra.length > 0
      ? `patch 只接受 2 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "patch 缺少 <file>"
        : (addressProblemOf(raw, nodeId, "patch") ??
          unusedFlag(raw, [
            "--action",
            "--address",
            "--html",
            "--html-file",
            "--html-stdin",
            "--json",
            "--workspace",
          ]));
  if (message !== undefined) return failure(message, "patch");
  const action = raw.values.get("--action");
  if (action === undefined) return failure("patch 缺少 --action", "patch");
  if (!isAction(action)) return failure(`未知的 --action：${action}`, "patch");
  const address = raw.addresses[0];
  if (address !== undefined && action === "append") {
    // A leaf block has no children to append into — `replace` covers the same need.
    return failure("append 不能配 --address（块地址定位的是叶子块，没有子级可插）", "patch");
  }
  const source = sourceOf(raw, action, cwd);
  if (!source.ok) return failure(source.message, "patch");
  const common = commonOf(raw, cwd);
  return {
    ok: true,
    intent: {
      kind: "patch",
      path: absoluteOf(file, cwd),
      nodeId,
      address,
      action,
      html: source.source,
      ...common,
    },
  };
};

export const plainIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", ...extra] = rest;
  const problem =
    extra.length > 0
      ? `undo 只接受 1 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "undo 缺少 <file>"
        : unusedFlag(raw, ["--json", "--workspace"]);
  if (problem !== undefined) return failure(problem, "undo");
  return { ok: true, intent: { kind: "undo", path: absoluteOf(file, cwd), ...commonOf(raw, cwd) } };
};

export const checkIntent = (raw: Raw, rest: readonly string[], cwd: string): ParsedArgs => {
  const [file = "", ...extra] = rest;
  const problem =
    extra.length > 0
      ? `check 只接受 1 个位置参数，多出 ${String(extra.length)} 个`
      : file === ""
        ? "check 缺少 <file>"
        : unusedFlag(raw, ["--json", "--strict", "--workspace"]);
  if (problem !== undefined) return failure(problem, "check");
  const strict = strictOf(raw);
  if (strict === "invalid") {
    return failure(
      `未知的 --strict：${String(raw.values.get("--strict"))}（可选：error | warning）`,
      "check",
    );
  }
  return {
    ok: true,
    intent: { kind: "check", path: absoluteOf(file, cwd), strict, ...commonOf(raw, cwd) },
  };
};
