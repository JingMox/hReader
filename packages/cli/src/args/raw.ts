// This layer: argv lexical scanning and option-table validation on top of node:util parseArgs; no subcommand semantics, no process.

import { parseArgs as parseNodeArgs, type ParseArgsOptionDescriptor } from "node:util";

export interface Raw {
  readonly values: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
  readonly allowHosts: readonly string[];
  /** Every `--tag` occurrence in order (multi-value option — `values` alone would keep only the last). */
  readonly tags: readonly string[];
  /** Every `--untag` occurrence in order. */
  readonly untags: readonly string[];
  /** Every `--address` occurrence in order — declared `multiple` so a repeat reaches the intent layer as a usage error instead of silently keeping the last. */
  readonly addresses: readonly string[];
  readonly positionals: readonly string[];
}

type Tokenized =
  { readonly ok: true; readonly raw: Raw } | { readonly ok: false; readonly message: string };

const OPTION_SPECS = {
  action: { type: "string" },
  address: { type: "string", multiple: true },
  "allow-host": { type: "string", multiple: true },
  "app-dir": { type: "string" },
  "base-url": { type: "string" },
  browser: { type: "string" },
  description: { type: "string" },
  home: { type: "string" },
  html: { type: "string" },
  "html-file": { type: "string" },
  id: { type: "string" },
  "inherits-visual": { type: "string" },
  kind: { type: "string" },
  limit: { type: "string" },
  "max-bytes": { type: "string" },
  "max-height": { type: "string" },
  model: { type: "string" },
  name: { type: "string" },
  out: { type: "string" },
  "page-size": { type: "string" },
  // Chrome may append `--parent-window=<handle>` to the native-host argv on Windows; accepted only under `native-host`, ignored there.
  "parent-window": { type: "string" },
  scale: { type: "string" },
  port: { type: "string" },
  "remove-workspace": { type: "string" },
  "source-url": { type: "string" },
  tag: { type: "string", multiple: true },
  template: { type: "string" },
  untag: { type: "string", multiple: true },
  visual: { type: "string" },
  tone: { type: "string" },
  timeout: { type: "string" },
  title: { type: "string" },
  width: { type: "string" },
  workspace: { type: "string" },
  "exit-with-parent": { type: "boolean" },
  force: { type: "boolean" },
  uninstall: { type: "boolean" },
  global: { type: "boolean" },
  "html-stdin": { type: "boolean" },
  json: { type: "boolean" },
  lint: { type: "boolean" },
  "no-llm": { type: "boolean" },
  "no-outline": { type: "boolean" },
  outline: { type: "boolean" },
  // `--strict` uses the boolean form: a bare flag is a switch, `--strict=warning` arrives via token.value —
  // that is exactly how "optional value" is expressed in tokens mode (the string form would swallow the next positional as its value).
  strict: { type: "boolean" },
  help: { type: "boolean" },
  write: { type: "boolean" },
  "clear-source-url": { type: "boolean" },
} satisfies Record<string, ParseArgsOptionDescriptor>;

const SPECS = new Map<string, ParseArgsOptionDescriptor>(Object.entries(OPTION_SPECS));

/**
 * Options that exist only under one subcommand, keyed by the first two positionals:
 * `--status` takes a value under `hr annotations list` but is a switch under
 * `hr install-browser-host` — everywhere else it must stay `未知参数`,
 * exactly like before the option existed.
 */
const COMMAND_SPECS: Readonly<Record<string, Record<string, ParseArgsOptionDescriptor>>> = {
  "annotations list": { status: { type: "string" } },
  "install-browser-host": { status: { type: "boolean" } },
};

const nodeArgs = (argv: readonly string[], options: typeof OPTION_SPECS) =>
  parseNodeArgs({ args: argv, options, allowPositionals: true, strict: false, tokens: true });

/**
 * strict: false + tokens: true lets node:util handle `--flag=val` and the `--` terminator, while this function
 * produces the unified error wording and preserves the existing lexical behavior (`--html --help`, negative
 * arguments, etc.).
 */
export const tokenize = (argv: readonly string[]): Tokenized => {
  // The option table is command-dependent, so a probe pass reads the positionals first:
  // unregistered options stay loose tokens under strict:false, leaving the command key intact.
  const probe = nodeArgs(argv, OPTION_SPECS);
  const scoped = COMMAND_SPECS[probe.positionals.slice(0, 2).join(" ")];
  const options = scoped === undefined ? OPTION_SPECS : { ...OPTION_SPECS, ...scoped };
  const specMap = scoped === undefined ? SPECS : new Map(Object.entries(options));
  const { tokens, positionals } = scoped === undefined ? probe : nodeArgs(argv, options);
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const allowHosts: string[] = [];
  const tags: string[] = [];
  const untags: string[] = [];
  const addresses: string[] = [];
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const spec = specMap.get(token.name);
    if (spec === undefined) {
      return { ok: false, message: `未知参数：${token.rawName}` };
    }
    const flag = `--${token.name}`;
    if (spec.type === "string") {
      if (token.value === undefined) {
        return { ok: false, message: `参数 ${token.rawName} 缺少取值` };
      }
      values.set(flag, token.value);
      if (token.name === "allow-host") allowHosts.push(token.value);
      if (token.name === "tag") tags.push(token.value);
      if (token.name === "untag") untags.push(token.value);
      if (token.name === "address") addresses.push(token.value);
      continue;
    }
    if (token.value !== undefined) {
      // The only switch allowed an `=value`: semantic validation (error | warning) belongs to the intent layer; this layer just captures the string.
      if (token.name === "strict") {
        values.set(flag, token.value);
        continue;
      }
      return { ok: false, message: `参数 ${token.rawName} 不接受取值` };
    }
    switches.add(flag);
  }
  return {
    ok: true,
    raw: { values, switches, allowHosts, tags, untags, addresses, positionals },
  };
};

/** `--allow-host` accepts repeats and comma-separated lists: split per item, trim, drop empties; an all-empty result counts as unset. */
export const allowHostsOf = (raw: Raw): readonly string[] | undefined => {
  if (raw.allowHosts.length === 0) return undefined;
  const hosts = raw.allowHosts
    .flatMap((entry) => entry.split(","))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return hosts.length > 0 ? hosts : undefined;
};
