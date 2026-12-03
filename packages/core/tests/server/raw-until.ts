// Raw-bytes "wait until the condition holds" exchange — bounded polling that
// returns the moment the condition is met and fails only on timeout.

import type { Socket } from "node:net";
import { connect } from "node:net";

interface Drive {
  readonly chunks: Buffer[];
  readonly until: (raw: string) => boolean;
  readonly settle: (ok: boolean, seen: string, reason?: string) => void;
}

/** Feed a chunk into the accumulator: settle success the moment the condition holds. */
const onChunk = (drive: Drive, chunk: Buffer): void => {
  drive.chunks.push(chunk);
  const seen = Buffer.concat(drive.chunks).toString("latin1");
  if (drive.until(seen)) drive.settle(true, seen);
};

/** Connection wrap-up: success if the condition held, otherwise fail with the raw bytes. */
const onEnd = (drive: Drive): void => {
  const seen = Buffer.concat(drive.chunks).toString("latin1");
  if (drive.until(seen)) drive.settle(true, seen);
  else drive.settle(false, seen, "connection ended before the condition held");
};

/** Arm listeners + timeout: this is the only place that "waits", and it fires only if the condition never holds. */
const drive = (socket: Socket, state: Drive, timeoutMs: number): void => {
  const raw = (): string => Buffer.concat(state.chunks).toString("latin1");
  setTimeout(() => {
    state.settle(false, raw(), `timed out waiting for the condition (${String(timeoutMs)}ms)`);
  }, timeoutMs);
  socket.on("data", (chunk: Buffer) => {
    onChunk(state, chunk);
  });
  socket.on("end", () => {
    onEnd(state);
  });
  socket.on("error", (error) => {
    state.settle(false, raw(), `socket error: ${error.message}`);
  });
};

export const rawExchangeUntil = (
  port: number,
  text: string,
  until: (raw: string) => boolean,
  timeoutMs = 2000,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect({ host: "127.0.0.1", port });
    let settled = false;
    const settle = (ok: boolean, seen: string, reason?: string): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (ok) resolve(seen);
      else
        reject(
          new Error(
            `${reason ?? "unknown failure"}; received ${String(seen.length)} bytes: ${seen.slice(0, 200)}`,
          ),
        );
    };
    drive(socket, { chunks, until, settle }, timeoutMs);
    socket.on("connect", () => socket.write(text, "latin1"));
  });
