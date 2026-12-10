declare module "virtual:file-icons" {
  export const DEFAULT_ICON: string;
  export const ICON_BY_FILE: Map<string, string>;
  export const ICON_BY_EXTENSION: Map<string, string>;
  export const svgLoaders: Record<string, () => Promise<{ default: string }>>;
}
