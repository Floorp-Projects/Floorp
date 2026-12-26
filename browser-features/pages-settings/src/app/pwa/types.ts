export type AppDialog = "rename" | "uninstall" | "container" | null;

export interface PwaBridge {
  NRGetInstalledApps(callback: (data: string) => void): void;
  NRGetContainers?(callback: (data: string) => void): void;
  NRRenameSsb(id: string, name: string): Promise<unknown>;
  NRUninstallSsb(id: string): Promise<unknown>;
  NRSetSsbContainer?(id: string, contextId: number): Promise<unknown>;
}
