export { DEFAULT_ICON, ICON_BY_EXTENSION, ICON_BY_FILE } from "./lookup.gen";

export const svgLoaders = import.meta.glob<string>("./svg/*.svg", { query: "?raw", import: "default" });
