export const IPC_CHANNELS = {
  ping: "app:ping",
} as const;

export interface AppVersions {
  electron: string;
  chrome: string;
  node: string;
}

export interface DesktopApi {
  readonly versions: AppVersions;
  ping(): Promise<string>;
}
