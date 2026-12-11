declare module "virtual:file-icons" {
  export const DEFAULT_ICON: string;
  export const ICON_BY_FILE: Map<string, string>;
  export const ICON_BY_EXTENSION: Map<string, string>;
  export const svgLoaders: Record<string, () => Promise<{ default: string }>>;
}

declare module "virtual:dock-release" {
  const release: import("@autopr/dock/build").DockRelease;
  export default release;
}
