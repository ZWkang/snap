import type { DesktopApi } from "../../shared/ipc";

declare global {
  interface Window {
    readonly desktop: DesktopApi;
  }
}
