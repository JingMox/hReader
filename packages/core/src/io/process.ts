// This layer: pid-liveness probing (only "is it there", not permissions); no takeover policy.

import { codeOf } from "./errors";

/** `EPERM` = the process exists but we may not signal it; only `ESRCH` means it's really gone. */
export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return codeOf(error) !== "ESRCH";
  }
};
