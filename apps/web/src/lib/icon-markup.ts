import type { IconShape } from "@autopr/ui/lib/icon-shapes";

export function shapePaths({ line, solid }: IconShape, color: string) {
  return [
    line ? `<path d="${line}" fill="none" stroke="${color}" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>` : "",
    solid ? `<path d="${solid}" fill="${color}" fill-rule="evenodd"/>` : "",
  ].join("");
}
