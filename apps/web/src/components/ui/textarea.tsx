import * as React from "react";
import { cn } from "@/lib/utils";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "flex min-h-[84px] w-full rounded-[4px] border border-border bg-input px-3 py-2 text-[13px] text-fg placeholder:text-fg-muted transition-[border-color,background-color] duration-150 hover:border-border-strong/60 focus-visible:border-border-strong focus-visible:bg-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
      className
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";
