// This layer: the write route's "pick handler by kind + serialize per document"; doesn't parse body semantics.

import type { IncomingMessage } from "node:http";

import { z } from "zod";

import {
  annotationAddReply,
  annotationResolveReply,
  undoReply,
  type DocAnId,
} from "./annotation-replies";
import { optionalString, parseBody, requiredString } from "./body";
import { HrError } from "../hr-error";
import {
  annotateReply,
  annotationReply,
  docPermissionsReply,
  LOCK_WAIT_MS,
  normalizeReply,
  patchReply,
  styleReply,
  trustReply,
  type HandlerContext,
  type Written,
} from "./handlers";
import { bodyRecordOf } from "./http-io";
import { docMetaSetReply } from "./meta-replies";
import { docQueueKey, withDocQueue } from "./queue";
import { paramOf, type Route } from "./routes";
import {
  sidecarAddReply,
  sidecarDeleteReply,
  sidecarReopenReply,
  sidecarReplyReply,
  sidecarResolveReply,
} from "./sidecar-replies";

const requiredDocId = z.object({ docId: requiredString });
const optionalDocId = z.object({ docId: optionalString });

const docIdOf = (
  body: Readonly<Record<string, unknown>>,
  params: Readonly<Record<string, string>>,
): string => {
  const pathDocId = params["docId"];
  if (pathDocId === undefined) return parseBody(requiredDocId, body).docId;
  // The path `<docId>` is the single source of truth: the browser side may omit body.docId, but an inconsistent given value must be rejected.
  const { docId: bodyDocId } = parseBody(optionalDocId, body);
  if (bodyDocId !== undefined && bodyDocId !== pathDocId) {
    throw new HrError("invalid_payload", `body.docId（${bodyDocId}）与路径（${pathDocId}）不一致`);
  }
  return pathDocId;
};

const writeReplyOf = (
  context: HandlerContext,
  route: Route,
  body: Readonly<Record<string, unknown>>,
  ids: DocAnId,
): Promise<Written> => {
  if (route.kind === "patch") return patchReply(context, body, LOCK_WAIT_MS);
  if (route.kind === "style") return styleReply(context, body, LOCK_WAIT_MS);
  if (route.kind === "annotationAdd") {
    return annotationAddReply(context, ids.docId, body, LOCK_WAIT_MS);
  }
  if (route.kind === "annotationResolve") {
    return annotationResolveReply(context, ids, body, LOCK_WAIT_MS);
  }
  if (route.kind === "undo") return undoReply(context, ids.docId, LOCK_WAIT_MS);
  if (route.kind === "docTrust") return trustReply(context, ids.docId, body, LOCK_WAIT_MS);
  if (route.kind === "docAnnotate") return annotateReply(context, ids.docId);
  if (route.kind === "docPermissions") {
    return docPermissionsReply(context, ids.docId, body, LOCK_WAIT_MS);
  }
  if (route.kind === "docNormalize") return normalizeReply(context, ids.docId, LOCK_WAIT_MS);
  if (route.kind === "docMetaSet") {
    return docMetaSetReply(context, ids.docId, body, LOCK_WAIT_MS);
  }
  if (route.kind === "sidecarAdd") {
    return sidecarAddReply(context, ids.docId, body, LOCK_WAIT_MS);
  }
  if (route.kind === "sidecarResolve") {
    return sidecarResolveReply(context, ids, body, LOCK_WAIT_MS);
  }
  if (route.kind === "sidecarReopen") {
    return sidecarReopenReply(context, ids, body, LOCK_WAIT_MS);
  }
  if (route.kind === "sidecarReply") {
    return sidecarReplyReply(context, ids, body, LOCK_WAIT_MS);
  }
  if (route.kind === "sidecarDelete") {
    return sidecarDeleteReply(context, ids, body, LOCK_WAIT_MS);
  }
  return annotationReply(context, body, LOCK_WAIT_MS);
};

/** `dispatchWrite` is the write route's only entry: per-document serialization + body parsing live here; handlers only see record. */
interface WriteRequest {
  readonly req: IncomingMessage;
  readonly bodyMs: number;
}

export const dispatchWrite = async (
  context: HandlerContext,
  route: Route,
  params: Readonly<Record<string, string>>,
  request: WriteRequest,
): Promise<Written> => {
  const body = await bodyRecordOf(request.req, request.bodyMs);
  const docId = docIdOf(body, params);
  const ids: DocAnId = { docId, anId: paramOf(params, "anId", "") };
  const key = docQueueKey(context.workspace, docId);
  return withDocQueue(key, () => writeReplyOf(context, route, body, ids));
};
