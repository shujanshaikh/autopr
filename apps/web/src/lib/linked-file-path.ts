const ABSOLUTE_URL = /^([a-z][a-z0-9+.-]*:|\/\/)/i;

type Node = { tagName?: string; properties?: Record<string, unknown>; children?: Node[] };

export function linkedFilePath(from: string, href: string): string | undefined {
  if (ABSOLUTE_URL.test(href)) return undefined;
  try {
    const base = `file:///${from.split("/").map(encodeURIComponent).join("/")}`;
    return decodeURIComponent(new URL(href, base).pathname.slice(1));
  } catch {
    return undefined;
  }
}

function resolveLinks(node: Node, from: string) {
  const href = node.properties?.href;
  if (node.tagName === "a" && typeof href === "string") {
    const linked = linkedFilePath(from, href);
    if (linked !== undefined) {
      node.properties = { ...node.properties, href: `/${linked.split("/").map(encodeURIComponent).join("/")}` };
    }
  }
  for (const child of node.children ?? []) resolveLinks(child, from);
}

export function rehypeFileLinks({ from }: { from: string }) {
  return (tree: Node) => resolveLinks(tree, from);
}
