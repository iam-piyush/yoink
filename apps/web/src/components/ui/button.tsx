"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] text-xs font-medium tracking-[0.01em] transition-[background-color,border-color,color,transform,opacity] duration-150 ease-out active:scale-[0.98] focus-visible:outline-none focus-visible:border-border-strong disabled:pointer-events-none disabled:opacity-40",
  {
    variants: {
      variant: {
        primary:
          "bg-accent text-accent-fg border border-accent hover:bg-accent-hover",
        secondary:
          "bg-elevated text-fg border border-border hover:border-border-strong hover:bg-hover",
        outline:
          "border border-border bg-transparent text-fg-secondary hover:border-border-strong hover:text-fg hover:bg-hover/60",
        ghost:
          "border border-transparent bg-transparent text-fg-secondary hover:bg-hover hover:text-fg",
        danger:
          "bg-transparent text-rose-500 border border-rose-500/30 hover:bg-rose-500/10 hover:border-rose-500/50",
        dangerSolid:
          "bg-rose-600 text-white border border-rose-600 hover:bg-rose-500",
      },
      size: {
        sm: "h-8 px-2.5 text-xs",
        md: "h-9 px-3.5 text-[13px]",
        lg: "h-10 px-4 text-[13px]",
        icon: "h-8 w-8 p-0",
        iconSm: "h-7 w-7 p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = "button", ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
);
Button.displayName = "Button";

export { buttonVariants };
