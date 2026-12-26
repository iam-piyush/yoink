import * as React from "react";
import { cn } from "@/lib/utils";

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type = "text", ...props }, ref) => (
  <input
    ref={ref}
    type={type}
    className={cn(
      "flex h-9 w-full rounded-[4px] border border-border bg-input px-3 py-1.5 text-[13px] text-fg placeholder:text-fg-muted transition-[border-color,background-color] duration-150 hover:border-border-strong/60 focus-visible:border-border-strong focus-visible:bg-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
      className
    )}
    {...props}
  />
));
Input.displayName = "Input";
