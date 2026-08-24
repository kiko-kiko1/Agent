import { isAbsolute, relative, resolve } from "node:path";
import type { ToolRiskLevel } from "./tool-registry.ts";

export interface PermissionConfig {
  enabled?: boolean;
  workspaceRoot?: string;
  blockDangerousCommands?: boolean;
  blockWritesOutsideWorkspace?: boolean;
  blockReadsOutsideWorkspace?: boolean;
}

export interface PermissionContext {
  toolName: string;
  riskLevel: ToolRiskLevel;
  args: Record<string, unknown>;
  workspaceRoot?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  reason?: string;
  severity?: "info" | "warning" | "error";
}

const DEFAULT_PERMISSION_CONFIG = {
  enabled: true,
  workspaceRoot: process.cwd(),
  blockDangerousCommands: true,
  blockWritesOutsideWorkspace: true,
  blockReadsOutsideWorkspace: false,
} satisfies Required<PermissionConfig>;

const DANGEROUS_COMMAND_PATTERNS: Array<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /\brm\s+(-[^\s]*r[^\s]*f|-rf|-fr)\s+(\/|~|\$HOME)(\s|$)/i,
    reason: "拒绝执行疑似删除根目录或用户主目录的 rm -rf 命令。",
  },
  {
    pattern: /\brm\b/i,
    reason: "拒绝执行 rm 删除命令。删除文件属于破坏性操作，需要使用受控删除工具或由用户显式手动执行。",
  },
  {
    pattern: /\brmdir\b/i,
    reason: "拒绝执行 rmdir 删除目录命令。删除目录属于破坏性操作，需要使用受控删除工具或由用户显式手动执行。",
  },
  {
    pattern: /\bunlink\b/i,
    reason: "拒绝执行 unlink 删除文件命令。删除文件属于破坏性操作，需要使用受控删除工具或由用户显式手动执行。",
  },
  {
    pattern: /\bsudo\b/i,
    reason: "拒绝执行 sudo 命令。",
  },
  {
    pattern: /\bmkfs(\.|\/|\s|$)/i,
    reason: "拒绝执行磁盘格式化相关命令。",
  },
  {
    pattern: /\bchmod\s+(-R\s+)?777\b/i,
    reason: "拒绝执行 chmod 777 权限放开命令。",
  },
  {
    pattern: /\b(curl|wget)\b[\s\S]*\|\s*(sh|bash)\b/i,
    reason: "拒绝执行 curl/wget 下载安装脚本后直接 pipe 到 shell 的命令。",
  },
  {
    pattern: />\s*\/etc\//i,
    reason: "拒绝向 /etc 目录写入内容。",
  },
  {
    pattern: /\bdd\s+[\s\S]*\bof=\/dev\//i,
    reason: "拒绝执行可能写入块设备的 dd 命令。",
  },
];

export function checkToolPermission(
  context: PermissionContext,
  config: PermissionConfig = {},
): PermissionDecision {
  const resolvedConfig = {
    ...DEFAULT_PERMISSION_CONFIG,
    ...config,
  };

  if (!resolvedConfig.enabled) {
    return { allowed: true };
  }

  const workspaceRoot = resolve(
    context.workspaceRoot ?? resolvedConfig.workspaceRoot,
  );

  if (
    context.riskLevel === "exec" &&
    resolvedConfig.blockDangerousCommands
  ) {
    const command = readStringArg(context.args, "command");
    const blockedCommand = command
      ? findDangerousCommandReason(command)
      : "执行命令缺少 command 参数。";

    if (blockedCommand) {
      return {
        allowed: false,
        reason: blockedCommand,
        severity: "error",
      };
    }
  }

  if (
    context.riskLevel === "write" &&
    resolvedConfig.blockWritesOutsideWorkspace
  ) {
    const blockedPath = findPathOutsideWorkspace(context.args, workspaceRoot, [
      "file_path",
      "path",
      "targetPath",
      "outputPath",
    ]);

    if (blockedPath) {
      return {
        allowed: false,
        reason: `拒绝写入工作区外路径：${blockedPath}`,
        severity: "error",
      };
    }
  }

  if (
    context.riskLevel === "read" &&
    resolvedConfig.blockReadsOutsideWorkspace
  ) {
    const blockedPath = findPathOutsideWorkspace(context.args, workspaceRoot, [
      "file_path",
      "dir_path",
      "directory",
      "path",
    ]);

    if (blockedPath) {
      return {
        allowed: false,
        reason: `拒绝读取工作区外路径：${blockedPath}`,
        severity: "error",
      };
    }
  }

  return { allowed: true };
}

function findDangerousCommandReason(command: string): string | undefined {
  for (const { pattern, reason } of DANGEROUS_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      return reason;
    }
  }

  return undefined;
}

function findPathOutsideWorkspace(
  args: Record<string, unknown>,
  workspaceRoot: string,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = readStringArg(args, key);
    if (!value) continue;

    const resolvedPath = isAbsolute(value)
      ? resolve(value)
      : resolve(workspaceRoot, value);

    if (!isPathInside(workspaceRoot, resolvedPath)) {
      return resolvedPath;
    }
  }

  return undefined;
}

function isPathInside(parent: string, child: string): boolean {
  const relativePath = relative(parent, child);
  return (
    relativePath === "" ||
    (!relativePath.startsWith("..") && !isAbsolute(relativePath))
  );
}

function readStringArg(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}
