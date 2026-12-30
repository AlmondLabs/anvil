import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { cn } from "../../lib/utils.ts";

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export interface TooltipContentProps
  extends ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> {
  shortcut?: string;
}

export function TooltipContent({
  className,
  sideOffset = 6,
  collisionPadding = 10,
  shortcut,
  children,
  ...props
}: TooltipContentProps) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-[60] max-w-[260px] rounded-[6px] bg-ink px-2 py-1 text-[11px] font-medium leading-snug text-white shadow-md outline-none",
          className,
        )}
        {...props}
      >
        <span className="inline-flex items-center gap-1.5">
          <span>{children}</span>
          {shortcut && (
            <kbd className="rounded bg-white/15 px-1 py-0.5 font-mono text-[9.5px] leading-none text-white/80">
              {shortcut}
            </kbd>
          )}
        </span>
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export function SimpleTooltip({
  label,
  shortcut,
  side = "bottom",
  children,
}: {
  label: ReactNode;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} shortcut={shortcut}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
