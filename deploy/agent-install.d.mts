export declare class UsageError extends Error {}

export interface InstallArgs {
  hub: string;
  token: string;
  projectId: number;
  workdir: string;
  src: string;
  user: string;
  /** 跳过系统自启注册（systemd/launchd/任务计划），自带监控脚本拉起 */
  noService: boolean;
  claudeSettings?: string;
  permissionMode?: string;
  envFile?: string;
  claudeSettingsManaged?: boolean;
}

export declare function writeEnvFile(env: Record<string, string>, confDir: string): { ok: boolean; count: number };
export declare function writeSettingsObject(settings: Record<string, unknown>, rootDir: string): { ok: boolean };

export declare function parseArgs(argv: string[]): InstallArgs;

export declare function buildConfig(a: {
  hub: string;
  token: string;
  projectId: number;
  workdir: string;
  claudeSettings?: string;
  permissionMode?: string;
  claudeSettingsManaged?: boolean;
}): Record<string, unknown>;

export declare function renderSystemdUnit(a: { user: string; agentDir: string; confPath: string }): string;

export declare function renderPlist(a: { nodeBin: string; agentDir: string; confPath: string; logPath: string }): string;

export declare function winTaskCommand(a: { nodeBin: string; agentDir: string; confPath: string }): string;

export declare function main(argv?: string[]): Promise<void>;