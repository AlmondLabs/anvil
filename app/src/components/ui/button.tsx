import type { ComponentPropsWithoutRef } from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.ts";

export const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/35 disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        primary: "bg-accent text-white hover:bg-accent-hover",
        secondary:
          "border border-[rgba(55,53,47,0.14)] bg-white text-ink hover:bg-surface-subtle",
        ghost: "text-ink-secondary hover:bg-hover hover:text-ink",
        subtle: "bg-surface-subtle text-ink-secondary hover:bg-active hover:text-ink",
        ai: "bg-ai-soft text-ai hover:bg-[rgba(110,86,207,0.15)]",
        danger: "bg-danger-solid text-white hover:bg-[#b83b37]",
        dangerGhost: "text-danger hover:bg-danger-bg",
        link: "text-accent underline-offset-2 hover:underline",
      },
      size: {
        xs: "h-6 rounded-[5px] px-2 text-[11px]",
        sm: "h-7 rounded-[6px] px-2.5 text-[12px]",
        md: "h-8 rounded-[6px] px-3.5 text-[12.5px]",
        "icon-xs": "h-5 w-5 rounded-[4px]",
        "icon-sm": "h-6 w-6 rounded-[5px]",
        icon: "h-7 w-7 rounded-[5px]",
      },
    },
    defaultVariants: {
      variant: "ghost",
      size: "sm",
    },
  },
);

export interface ButtonProps
  extends ComponentPropsWithoutRef<"button">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = "button",
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      {...(asChild ? {} : { type })}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
