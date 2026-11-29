// This layer: the Chrome/Edge native-messaging protocol — 4-byte little-endian
// length + UTF-8 JSON frames over stdin/stdout, sequential one-request-one-
// reply handling. stdout carries NOTHING but frames (diagnostics go to stderr,
// already redacted upstream); a transport-level violation gets one error frame
// and the process exits — EOF exits 0 by simply returning.

import { cutAtCodePoint, HrError, writeCapture, type PatchDeps } from "@hreader/core";

import { allowedOriginsOf, workspaceFor, workspaceRootError, type HostConfig } from "./config";
import { redactDiag } from "./redact";
import { listTargets } from "./targets";

/** Chrome's own native-messaging inbound cap is 64 MB; over it, or a garbled length/JSON, is a fatal frame error. */
export const INBOUND_MAX_BYTES = 64 * 1024 * 1024;
/** Every response must fit in 1 MB; `writeFrame` substitutes a compact refusal rather than ever emit an oversize frame. */
export const OUTBOUND_MAX_BYTES = 1024 * 1024;

export const PROTOCOL_VERSION = 1;

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

interface ErrorReply {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export const errorReply = (code: string, message: string): ErrorReply => ({
  ok: false,
  code,
  message,
});

interface ServeIo {
  /** Inbound byte stream (process stdin at the boundary). */
  readonly stdin: AsyncIterable<Uint8Array>;
  /** Raw stdout sink: frames are serialized here — text stdout is never touched. */
  readonly stdout: (bytes: Uint8Array) => void;
  /** The argv origin verbatim (`undefined` = launched without one — refused like any unlisted origin). */
  readonly origin: string | undefined;
  readonly config: HostConfig;
  readonly deps: PatchDeps;
  /** Host-path roots for redaction (home, cwd, workspace paths) — collected by the caller. */
  readonly roots: readonly string[];
  /** Bounded stderr line writer. */
  readonly diagnose: (line: string) => void;
}

class TruncatedFrameError extends Error {}

/**
 * Buffered exact-length reads over a byte stream. `take(n)` returns `undefined`
 * ONLY on a clean frame-boundary EOF; a partial read throws TruncatedFrameError
 * — the difference between "peer closed politely" and "peer died mid-frame".
 */
const frameReaderOf = (
  stdin: AsyncIterable<Uint8Array>,
): { take: (n: number) => Promise<Uint8Array | undefined> } => {
  const iterator = stdin[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let buffered = 0;
  let ended = false;
  const take = async (n: number): Promise<Uint8Array | undefined> => {
    if (n === 0) return new Uint8Array(0);
    while (buffered < n && !ended) {
      const next = await iterator.next();
      if (next.done === true) ended = true;
      else {
        chunks.push(next.value);
        buffered += next.value.byteLength;
      }
    }
    if (buffered === 0 && ended) return undefined;
    if (buffered < n) {
      throw new TruncatedFrameError(
        `stdin ended mid-frame (${String(buffered)}/${String(n)} bytes)`,
      );
    }
    const out = new Uint8Array(n);
    let offset = 0;
    while (offset < n) {
      const head = chunks[0];
      /* v8 ignore next -- invariant: buffered >= n guarantees chunks[0] exists */
      if (head === undefined) throw new TruncatedFrameError("buffer underflow");
      const need = n - offset;
      if (head.byteLength <= need) {
        out.set(head, offset);
        offset += head.byteLength;
        chunks.shift();
      } else {
        out.set(head.subarray(0, need), offset);
        chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    buffered -= n;
    return out;
  };
  return { take };
};

/** Outbound frame: length-prefixed JSON. The cap substitutes a refusal — an oversize reply must never be sent. */
export const writeFrame = (stdout: (bytes: Uint8Array) => void, payload: unknown): void => {
  let body = encoder.encode(JSON.stringify(payload));
  if (body.byteLength > OUTBOUND_MAX_BYTES) {
    body = encoder.encode(
      JSON.stringify(errorReply("too_large", `响应超过 ${String(OUTBOUND_MAX_BYTES)} 字节上限`)),
    );
  }
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  stdout(frame);
};

const fieldOf = (message: object, key: string): unknown => Reflect.get(message, key);

const INVALID: unique symbol = Symbol("invalid field");

const stringField = (message: object, key: string): string | undefined | typeof INVALID => {
  const value = fieldOf(message, key);
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : INVALID;
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

const assetOf = (entry: unknown): { path: string; mime: string; bytes: Uint8Array } | undefined => {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const path = fieldOf(entry, "path");
  const mime = fieldOf(entry, "mime");
  const bytes = fieldOf(entry, "bytes");
  if (typeof path !== "string" || typeof bytes !== "string" || !BASE64.test(bytes)) {
    return undefined;
  }
  if (mime !== undefined && typeof mime !== "string") return undefined;
  return { path, mime: typeof mime === "string" ? mime : "", bytes: Buffer.from(bytes, "base64") };
};

const captureReply = async (
  message: object,
  io: ServeIo,
): Promise<{ ok: true; path: string } | ErrorReply> => {
  const html = fieldOf(message, "html");
  const workspaceField = stringField(message, "workspace");
  const dir = stringField(message, "dir");
  const title = stringField(message, "title");
  const sourceUrl = stringField(message, "sourceUrl");
  const assetsField = fieldOf(message, "assets");
  if (
    typeof html !== "string" ||
    workspaceField === INVALID ||
    dir === INVALID ||
    title === INVALID ||
    sourceUrl === INVALID ||
    (assetsField !== undefined && !Array.isArray(assetsField))
  ) {
    return errorReply(
      "invalid_payload",
      "capture 字段不合法（html 必填为字符串；workspace/dir/title/sourceUrl 须为字符串；assets 须为数组）",
    );
  }
  const assets: { path: string; mime: string; bytes: Uint8Array }[] = [];
  for (const entry of assetsField ?? []) {
    const asset = assetOf(entry);
    if (asset === undefined) {
      return errorReply(
        "invalid_payload",
        "assets 元素不合法（path 为字符串，mime 可缺省，bytes 为 base64 字符串）",
      );
    }
    assets.push(asset);
  }
  const workspace = workspaceFor(io.config, workspaceField);
  if (workspace === undefined) {
    return errorReply(
      "not_configured",
      "目标工作区未登记（先用 hr install-browser-host --workspace 登记）",
    );
  }
  // The registration is only trustworthy while the root still names the same
  // real directory it did at --workspace time — a symlink/file swap or a
  // realpath drift means the config's anchor no longer holds.
  const rootProblem = await workspaceRootError(workspace, io.deps.fs);
  if (rootProblem !== undefined) {
    return errorReply(rootProblem.code, redactDiag(rootProblem.message, io.roots));
  }
  try {
    const result = await writeCapture(
      {
        workspaceRoot: workspace.path,
        dir: dir ?? "",
        title: title ?? "",
        ...(sourceUrl === undefined ? {} : { sourceUrl }),
        html,
        assets,
      },
      io.deps,
    );
    return { ok: true, path: result.path };
  } catch (error: unknown) {
    if (error instanceof HrError) {
      return errorReply(error.code, redactDiag(error.message, io.roots));
    }
    return errorReply("io_failure", "内部错误（详情见宿主 stderr）");
  }
};

const dispatch = async (message: unknown, io: ServeIo): Promise<unknown> => {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return errorReply("unknown_type", "消息必须是带 type 的 JSON 对象");
  }
  const type = fieldOf(message, "type");
  if (typeof type !== "string") return errorReply("unknown_type", "消息缺少字符串 type 字段");
  if (type === "hello") {
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      capabilities: { capture: true, listTargets: true },
    };
  }
  if (type === "listTargets") {
    const targets = await listTargets(io.config, io.deps.fs);
    return { ok: true, workspaces: targets.workspaces, truncated: targets.truncated };
  }
  if (type === "capture") return captureReply(message, io);
  return errorReply("unknown_type", `未知消息类型：${cutAtCodePoint(type, 64)}`);
};

/** A fatal frame: error reply to the peer, one bounded stderr line, then the loop ends. */
const fatal = async (io: ServeIo, message: string): Promise<void> => {
  writeFrame(io.stdout, errorReply("invalid_payload", message));
  io.diagnose(redactDiag(message, io.roots));
  await Promise.resolve();
};

/**
 * The serve loop: the origin gate runs before the first frame is read (a
 * refused caller gets one error frame, then the HrError carries the exit
 * code); inside the loop, transport-level violations (short/overlong header,
 * invalid UTF-8/JSON, mid-frame EOF) get one error frame then a clean return —
 * everything else is answered and the loop continues until stdin closes.
 */
export const serveHost = async (io: ServeIo): Promise<void> => {
  if (io.origin === undefined || !allowedOriginsOf(io.config).includes(io.origin)) {
    writeFrame(io.stdout, errorReply("unknown_origin", "调用方来源不在允许列表"));
    throw new HrError("unknown_origin", "native-host 调用方来源不在允许列表");
  }
  const reader = frameReaderOf(io.stdin);
  for (;;) {
    let header: Uint8Array | undefined;
    try {
      header = await reader.take(4);
    } catch (error: unknown) {
      if (error instanceof TruncatedFrameError) {
        await fatal(io, "帧头不完整（stdin 在 4 字节长度内结束）");
        return;
      }
      throw error;
    }
    if (header === undefined) return;
    const length = new DataView(header.buffer, header.byteOffset).getUint32(0, true);
    if (length > INBOUND_MAX_BYTES) {
      writeFrame(
        io.stdout,
        errorReply("too_large", `帧长 ${String(length)} 超过 ${String(INBOUND_MAX_BYTES)} 上限`),
      );
      io.diagnose("帧超过 64MB 上限，回复错误帧后退出");
      return;
    }
    let payload: Uint8Array | undefined;
    try {
      payload = await reader.take(length);
    } catch (error: unknown) {
      if (error instanceof TruncatedFrameError) {
        await fatal(io, "帧体不完整（stdin 在载荷中间结束）");
        return;
      }
      throw error;
    }
    let message: unknown;
    try {
      const text = strictDecoder.decode(payload);
      message = JSON.parse(text) as unknown;
    } catch {
      await fatal(io, "帧不是合法 UTF-8 JSON");
      return;
    }
    writeFrame(io.stdout, await dispatch(message, io));
  }
};
