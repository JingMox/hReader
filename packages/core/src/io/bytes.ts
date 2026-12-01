// This layer: strict bytes ↔ text round-trip and read-failure translation; no business rules, no path validation.

import { HrError } from "../hr-error";
import { failureOf } from "./errors";
import type { FileSystem } from "./ports";

const encoder = new TextEncoder();

/** `ignoreBOM: true` keeps the BOM in the text: the default would swallow it and the round-trip would lose 3 bytes (round-trip requires byte identity). */
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const encodeUtf8 = (text: string): Uint8Array => encoder.encode(text);

export const decodeUtf8 = (bytes: Uint8Array, path: string): string => {
  try {
    return decoder.decode(bytes);
  } catch (error: unknown) {
    throw new HrError("invalid_utf8", `目标文件不是合法 UTF-8：${path}`, {
      cause: error,
      paths: [path],
    });
  }
};

export const readBytes = async (fsApi: FileSystem, path: string): Promise<Uint8Array> => {
  try {
    return await fsApi.readFile(path);
  } catch (error: unknown) {
    throw failureOf("读取", path, error);
  }
};
