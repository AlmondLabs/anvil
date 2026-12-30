import { Toaster as SonnerToaster, toast, type ToasterProps } from "sonner";

export { toast };

export function Toaster(props: ToasterProps) {
  return (
    <SonnerToaster
      position="bottom-right"
      toastOptions={{
        unstyled: true,
        classNames: {
          toast:
            "notion-popover flex items-center gap-2 rounded-[8px] px-3 py-2 text-[12px] font-medium text-ink shadow-lg",
          title: "text-[12px] font-medium",
          description: "text-[11px] font-normal text-ink-secondary",
          success: "text-ink [&_[data-icon]]:text-success-dot",
          error: "text-danger [&_[data-icon]]:text-danger-solid",
          warning: "text-warning [&_[data-icon]]:text-warning-dot",
          info: "text-ink [&_[data-icon]]:text-accent",
          actionButton:
            "ml-2 rounded-[5px] bg-accent px-2 py-1 text-[11px] font-medium text-white hover:bg-accent-hover",
          cancelButton:
            "ml-1 rounded-[5px] px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover",
        },
      }}
      {...props}
    />
  );
}
