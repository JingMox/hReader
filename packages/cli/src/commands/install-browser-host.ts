// This layer: `hr install-browser-host` — register/deregister capture workspaces and
// write/remove the native-messaging manifest + launcher (+ HKCU keys on Windows).
// Thin command: all path/platform work lives in `native-host/`; this file only wires
// inputs to results and formats the receipt.

import { nodePatchDeps, type PatchDeps } from "@hreader/core";

import { addWorkspace, hostConfigPathOf, removeWorkspace } from "../native-host/config";
import {
  browserHostStatus,
  browsersOf,
  installBrowserHost,
  uninstallBrowserHost,
  type BrowserHostStatus,
  type BrowserStatus,
  type InstallDeps,
  type InstallResult,
} from "../native-host/install";
import { nodeInstallDeps } from "../native-host/node-io";
import { jsonOk, term } from "../output";

export interface InstallBrowserHostInput {
  /** `chrome | edge | all`, verbatim from args (install.ts's `browsersOf` owns validity). */
  readonly browser: string;
  readonly uninstall: boolean;
  /** `--status`: read-only install-state report — when set, every other flag is already refused upstream. */
  readonly status: boolean;
  /** Absolute path of the workspace to register; `undefined` = no add. */
  readonly addWorkspace: string | undefined;
  /** Registry id to remove; `undefined` = no removal. */
  readonly removeWorkspace: string | undefined;
  /** The caller's workspace dir (its cwd): `--status` reports whether IT is registered — compared by real path, never by name. */
  readonly statusWorkspace: string | undefined;
  /** Everything (config + browser dirs + host dir) anchors under it — never the literal `~`. */
  readonly home: string;
  readonly platform: string;
  readonly execPath: string;
  readonly cliEntry: string;
  readonly json: boolean;
  readonly warn: (message: string) => void;
  /** Injectable seams: real defaults come from `node-io.ts`; tests substitute runners/fs wholesale. */
  readonly deps?: PatchDeps;
  readonly installDeps?: InstallDeps;
}

interface WorkspaceOp {
  readonly action: "added" | "updated" | "removed";
  readonly id: string;
  readonly path: string;
  readonly label: string;
}

interface InstallReport {
  readonly mode: "install" | "uninstall";
  readonly launcher: string;
  readonly files: readonly string[];
  readonly registryKeys: readonly string[];
  readonly workspaces: readonly WorkspaceOp[];
  readonly configPath: string;
}

const dataReport = (report: InstallReport): string =>
  `{"mode":${JSON.stringify(report.mode)},"launcher":${JSON.stringify(report.launcher)},` +
  `"files":${JSON.stringify(report.files)},"registryKeys":${JSON.stringify(report.registryKeys)},` +
  `"workspaces":${JSON.stringify(report.workspaces)},"configPath":${JSON.stringify(report.configPath)}}`;

const humanReport = (report: InstallReport): string => {
  const lines = [
    report.mode === "install"
      ? `已写入宿主启动脚本：${report.launcher}`
      : `已移除宿主启动脚本：${report.launcher}`,
    ...report.files
      .filter((file) => file !== report.launcher)
      .map((file) => `${report.mode === "install" ? "已写入" : "已移除"} manifest：${file}`),
    ...report.registryKeys.map(
      (key) => `${report.mode === "install" ? "已写入" : "已删除"}注册表项：${key}`,
    ),
    ...report.workspaces.map(
      (op) =>
        `${
          op.action === "added"
            ? "已登记工作区"
            : op.action === "updated"
              ? "已更新工作区"
              : "已移除工作区"
        }：${op.id} → ${op.path}`,
    ),
    `宿主配置：${report.configPath}`,
    "",
  ];
  return term(lines.join("\n"));
};

const dataStatus = (status: BrowserHostStatus): string =>
  `{"browsers":{"chrome":{"installed":${String(status.browsers.chrome.installed)},"launcherOk":${String(status.browsers.chrome.launcherOk)}},"edge":{"installed":${String(status.browsers.edge.installed)},"launcherOk":${String(status.browsers.edge.launcherOk)}}},` +
  `"workspaces":${JSON.stringify(status.workspaces)},"defaultWorkspaceId":${JSON.stringify(status.defaultWorkspaceId)},` +
  `"registry":${JSON.stringify(status.registry)},"workspaceRegistered":${String(status.workspaceRegistered)}}`;

const browserStateText = (entry: BrowserStatus): string =>
  entry.installed ? (entry.launcherOk ? "已安装" : "需要修复") : "未安装";

const humanStatus = (status: BrowserHostStatus): string => {
  const registryLine =
    status.registry === "missing"
      ? "宿主配置：未配置"
      : status.registry === "invalid"
        ? "宿主配置：不可用"
        : `宿主配置：正常（已登记 ${String(status.workspaces.length)} 个工作区${
            status.defaultWorkspaceId === null ? "" : `，默认 ${status.defaultWorkspaceId}`
          }）`;
  return term(
    [
      `Chrome：${browserStateText(status.browsers.chrome)}`,
      `Edge：${browserStateText(status.browsers.edge)}`,
      registryLine,
      "",
    ].join("\n"),
  );
};

export const installBrowserHostCommand = async (
  input: InstallBrowserHostInput,
): Promise<string> => {
  const deps = input.deps ?? nodePatchDeps;
  const installDeps = input.installDeps ?? nodeInstallDeps();
  if (input.status) {
    const status = await browserHostStatus(
      { home: input.home, platform: input.platform, workspace: input.statusWorkspace },
      { fs: installDeps.fs, regQuery: installDeps.regQuery },
    );
    return input.json ? jsonOk(dataStatus(status)) : humanStatus(status);
  }
  const browsers = browsersOf(input.browser);
  const workspaces: WorkspaceOp[] = [];
  if (input.addWorkspace !== undefined) {
    const added = await addWorkspace(input.home, input.addWorkspace, deps.fs);
    workspaces.push({
      action: added.added ? "added" : "updated",
      id: added.entry.id,
      path: added.entry.path,
      label: added.entry.label,
    });
  }
  if (input.removeWorkspace !== undefined) {
    const removed = await removeWorkspace(input.home, input.removeWorkspace, deps.fs);
    workspaces.push({
      action: "removed",
      id: removed.id,
      path: removed.path,
      label: removed.label,
    });
  }
  let result: InstallResult;
  if (input.uninstall) {
    result = await uninstallBrowserHost(
      { home: input.home, platform: input.platform, browsers },
      { fs: deps.fs, regDelete: installDeps.regDelete },
    );
  } else {
    result = await installBrowserHost(
      {
        home: input.home,
        platform: input.platform,
        execPath: input.execPath,
        cliEntry: input.cliEntry,
        browsers,
      },
      installDeps,
    );
  }
  const report: InstallReport = {
    mode: input.uninstall ? "uninstall" : "install",
    launcher: result.launcher,
    files: result.files,
    registryKeys: result.registryKeys,
    workspaces,
    configPath: hostConfigPathOf(input.home),
  };
  return input.json ? jsonOk(dataReport(report)) : humanReport(report);
};
