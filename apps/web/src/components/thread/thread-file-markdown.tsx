import { useMemo } from "react";
import { defaultRehypePlugins, type StreamdownProps } from "streamdown";

import { MarkdownLinkHandlerContext } from "#/components/ai-elements/markdown-components";
import { MessageResponse } from "#/components/ai-elements/message";
import { linkedFilePath, rehypeFileLinks } from "#/lib/linked-file-path";

const { harden, ...sanitizers } = defaultRehypePlugins;

export function ThreadFileMarkdown({ path, content, onOpenPath }: {
  path: string;
  content: string;
  onOpenPath: (path: string) => void;
}) {
  const rehypePlugins = useMemo<StreamdownProps["rehypePlugins"]>(
    () => [...Object.values(sanitizers), [rehypeFileLinks, { from: path }], harden!],
    [path],
  );
  const openLink = (href: string) => {
    const linked = linkedFilePath(path, href);
    if (linked === undefined) return false;
    if (linked && linked !== path) onOpenPath(linked);
    return true;
  };

  return (
    <MarkdownLinkHandlerContext value={openLink}>
      <MessageResponse isAnimating={false} rehypePlugins={rehypePlugins}>{content}</MessageResponse>
    </MarkdownLinkHandlerContext>
  );
}
