import { cn } from "@autopr/ui/lib/utils";
import type { CSSProperties, ElementType, ReactNode } from "react";
import { memo, useMemo } from "react";

export interface TextShimmerProps {
  children: ReactNode;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = 2,
  spread = 2,
}: TextShimmerProps) => {
  const dynamicSpread = useMemo(
    () => (typeof children === "string" || Array.isArray(children) ? children.length : 0) * spread,
    [children, spread]
  );
  return (
    <Component
      className={cn(
        "relative inline-block bg-[length:250%_100%,auto] bg-clip-text text-transparent motion-reduce:animate-none!",
        "[--bg:linear-gradient(90deg,#0000_calc(50%-var(--spread)),var(--color-background),#0000_calc(50%+var(--spread)))] [background-repeat:no-repeat,padding-box]",
        className
      )}
      style={{
        "--spread": `${dynamicSpread}px`,
        animation: `text-shimmer ${duration}s linear infinite`,
        backgroundImage:
          "var(--bg), linear-gradient(var(--color-muted-foreground), var(--color-muted-foreground))",
      } as CSSProperties}
    >
      {children}
    </Component>
  );
};

export const Shimmer = memo(ShimmerComponent);
