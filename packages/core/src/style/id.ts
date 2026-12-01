// This layer: style-id legality and the path-traversal line of defense (an id joins a directory name — one `/` escapes).

import { HrError } from "../hr-error";

const STYLE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/u;

export const assertStyleId = (id: string): void => {
  if (!STYLE_ID_PATTERN.test(id)) {
    throw new HrError(
      "invalid_style",
      `风格 id 非法：${id}（必须匹配 ${STYLE_ID_PATTERN.source}，禁止 / 与 ..）`,
    );
  }
};
