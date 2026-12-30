import type { ComponentPropsWithoutRef } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.ts";

export const inputVariants = cva(
  "w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] text-ink placeholder:text-ink-muted transition-colors outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "bg-white",
        subtle: "border-[rgba(55,53,47,0.12)] bg-surface-sidebar focus-visible:bg-white",
      },
      inputSize: {
        sm: "px-2 py-1 text-[12px]",
        md: "px-2.5 py-1.5 text-[12.5px]",
        lg: "px-3 py-2 text-[13px]",
      },
    },
    defaultVariants: {
      variant: "default",
      inputSize: "md",
    },
  },
);

export interface InputProps
  extends Omit<ComponentPropsWithoutRef<"input">, "size">,
    VariantProps<typeof inputVariants> {}

export function Input({
  className,
  variant,
  inputSize,
  type = "text",
  ...props
}: InputProps) {
  return (
    <input
      type={type}
      className={cn(inputVariants({ variant, inputSize }), className)}
      {...props}
    />
  );
}

export interface TextareaProps
  extends ComponentPropsWithoutRef<"textarea">,
    VariantProps<typeof inputVariants> {}

export function Textarea({
  className,
  variant = "subtle",
  inputSize = "md",
  ...props
}: TextareaProps) {
  return (
    <textarea
      className={cn(
        inputVariants({ variant, inputSize }),
        "leading-relaxed",
        className,
      )}
      {...props}
    />
  );
}
