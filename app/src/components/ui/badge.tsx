import type { HTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.ts";

export const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 font-medium leading-none transition-colors",
  {
    variants: {
      tone: {
        neutral: "bg-surface-subtle text-ink-secondary",
        accent: "bg-accent-soft text-accent-hover",
        ai: "bg-ai-soft text-ai",
        success: "bg-success-bg text-success",
        warning: "bg-warning-bg text-warning",
        danger: "bg-danger-bg text-danger",
      },
      shape: {
        pill: "rounded-full px-2 py-0.5 text-[10px]",
        tag: "rounded-[5px] px-1.5 py-0.5 text-[10.5px]",
      },
    },
    defaultVariants: {
      tone: "neutral",
      shape: "pill",
    },
  },
);

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, shape, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone, shape }), className)} {...props} />
  );
}
