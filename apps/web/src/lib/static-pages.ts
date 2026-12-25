export const staticPages = {
  pages: [{ path: "/" }],
  prerender: {
    enabled: true,
    autoStaticPathsDiscovery: false,
    crawlLinks: false,
    onSuccess: ({ page, html }: { page: { path: string }; html: string }) => {
      if (html.includes("<!--$!-->")) throw new Error(`${page.path} failed to render`);
    },
  },
};
