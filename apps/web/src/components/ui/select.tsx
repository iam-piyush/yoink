"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { EASE_OUT_EXPO } from "@/lib/motion";
import { cn } from "@/lib/utils";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  id?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  options?: SelectOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  searchable?: boolean;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  onValueChange?: (value: string) => void;
  onChange?: (event: { target: { value: string; name?: string } }) => void;
  children?: React.ReactNode;
}

function parseOptionsFromChildren(children: React.ReactNode): SelectOption[] {
  const result: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      const fragProps = child.props as { children?: React.ReactNode };
      result.push(...parseOptionsFromChildren(fragProps.children));
      return;
    }
    if (child.type === "option") {
      const props = child.props as {
        value?: string | number;
        disabled?: boolean;
        children?: React.ReactNode;
      };
      const label =
        typeof props.children === "string"
          ? props.children
          : Array.isArray(props.children)
            ? props.children.map((c) => String(c ?? "")).join("")
            : String(props.children ?? props.value ?? "");
      result.push({
        value: props.value !== undefined ? String(props.value) : label,
        label,
        disabled: Boolean(props.disabled),
      });
    }
  });
  return result;
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      id,
      name,
      value,
      defaultValue = "",
      options: optionsProp,
      placeholder = "Select...",
      searchPlaceholder = "search...",
      searchable = true,
      compact = false,
      disabled = false,
      className,
      "aria-label": ariaLabel,
      onValueChange,
      onChange,
      children,
    },
    forwardedRef
  ) => {
    const options = React.useMemo(
      () => optionsProp ?? parseOptionsFromChildren(children),
      [optionsProp, children]
    );

    const isControlled = value !== undefined;
    const [internalValue, setInternalValue] = React.useState(defaultValue);
    const currentValue = isControlled ? value : internalValue;

    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState("");
    const [activeIndex, setActiveIndex] = React.useState(0);
    const [mounted, setMounted] = React.useState(false);
    const [position, setPosition] = React.useState<{
      top: number;
      left: number;
      width: number;
      placement: "bottom" | "top";
      maxHeight: number;
    }>({ top: 0, left: 0, width: 180, placement: "bottom", maxHeight: 220 });

    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const menuRef = React.useRef<HTMLDivElement | null>(null);
    const searchRef = React.useRef<HTMLInputElement | null>(null);
    const activeIndexRef = React.useRef(0);
    const filteredRef = React.useRef<SelectOption[]>([]);
    const listId = React.useId();

    activeIndexRef.current = activeIndex;

    const setTriggerRef = (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (typeof forwardedRef === "function") {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    };

    React.useEffect(() => {
      setMounted(true);
    }, []);

    const filtered = React.useMemo(() => {
      const q = query.trim().toLowerCase();
      if (!q) return options;
      return options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(q) ||
          opt.value.toLowerCase().includes(q)
      );
    }, [options, query]);
    filteredRef.current = filtered;

    const selectedOption = React.useMemo(
      () => options.find((opt) => opt.value === currentValue),
      [options, currentValue]
    );

    const updatePosition = React.useCallback(() => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const gap = 4;
      const estimatedMenuHeight = 250;
      const spaceBelow = window.innerHeight - rect.bottom - gap - 12;
      const spaceAbove = rect.top - gap - 12;
      const placement =
        spaceBelow < 180 && spaceAbove > spaceBelow ? "top" : "bottom";
      const avail = Math.max(
        120,
        Math.min(
          estimatedMenuHeight,
          placement === "bottom" ? spaceBelow : spaceAbove
        )
      );
      const width = Math.max(rect.width, 160);
      const maxLeft = Math.max(8, window.innerWidth - width - 8);
      setPosition({
        left: Math.min(Math.max(8, rect.left), maxLeft),
        top: placement === "bottom" ? rect.bottom + gap : rect.top - gap,
        width,
        placement,
        maxHeight: Math.max(84, avail - (searchable ? 42 : 8)),
      });
    }, [searchable]);

    const closeMenu = React.useCallback((returnFocus = false) => {
      setOpen(false);
      setQuery("");
      if (returnFocus) {
        window.requestAnimationFrame(() => triggerRef.current?.focus());
      }
    }, []);

    const commitValue = React.useCallback(
      (nextVal: string) => {
        if (!isControlled) setInternalValue(nextVal);
        onValueChange?.(nextVal);
        onChange?.({ target: { value: nextVal, name } });
        closeMenu(true);
      },
      [closeMenu, isControlled, name, onChange, onValueChange]
    );

    // Initialize selection index and focus search input only on open transition
    React.useEffect(() => {
      if (!open) return;
      updatePosition();
      const opts = filteredRef.current;
      const selIdx = opts.findIndex(
        (opt) => opt.value === currentValue && !opt.disabled
      );
      setActiveIndex(selIdx >= 0 ? selIdx : opts.findIndex((o) => !o.disabled));

      const raf = window.requestAnimationFrame(() => {
        if (searchable) {
          searchRef.current?.focus({ preventScroll: true });
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }, [open, currentValue, searchable, updatePosition]);

    // Global click-outside, keyboard navigation, and viewport repositioning
    React.useEffect(() => {
      if (!open) return;

      const handlePointerDown = (event: MouseEvent) => {
        const target = event.target as Node;
        if (
          triggerRef.current?.contains(target) ||
          menuRef.current?.contains(target)
        ) {
          return;
        }
        closeMenu(false);
      };

      const handleKeyDown = (event: KeyboardEvent) => {
        const list = filteredRef.current;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
          return;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setActiveIndex((prev) => {
            if (list.length === 0) return -1;
            let next = prev;
            for (let i = 0; i < list.length; i++) {
              next = (next + 1 + list.length) % list.length;
              if (!list[next]?.disabled) return next;
            }
            return prev;
          });
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setActiveIndex((prev) => {
            if (list.length === 0) return -1;
            let next = prev;
            for (let i = 0; i < list.length; i++) {
              next = (next - 1 + list.length) % list.length;
              if (!list[next]?.disabled) return next;
            }
            return prev;
          });
          return;
        }
        if (event.key === "Enter") {
          const opt = list[activeIndexRef.current];
          if (opt && !opt.disabled) {
            event.preventDefault();
            event.stopPropagation();
            commitValue(opt.value);
          }
          return;
        }
        if (event.key === "Tab") {
          closeMenu(false);
        }
      };

      const handleReposition = () => updatePosition();

      document.addEventListener("mousedown", handlePointerDown);
      window.addEventListener("keydown", handleKeyDown, true);
      window.addEventListener("resize", handleReposition);
      window.addEventListener("scroll", handleReposition, true);

      return () => {
        document.removeEventListener("mousedown", handlePointerDown);
        window.removeEventListener("keydown", handleKeyDown, true);
        window.removeEventListener("resize", handleReposition);
        window.removeEventListener("scroll", handleReposition, true);
      };
    }, [closeMenu, commitValue, open, updatePosition]);

    React.useEffect(() => {
      if (!open) return;
      const firstEnabled = filtered.findIndex((opt) => !opt.disabled);
      setActiveIndex(firstEnabled);
    }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

    return (
      <div className="relative inline-flex w-full">
        <button
          ref={setTriggerRef}
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listId : undefined}
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            if (open) {
              closeMenu(false);
            } else {
              updatePosition();
              setOpen(true);
            }
          }}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-[4px] border border-border bg-input text-left text-fg transition-[border-color,background-color] duration-150 hover:border-border-strong/60 focus-visible:border-border-strong focus-visible:bg-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
            open && "border-border-strong bg-surface",
            compact ? "h-8 px-2.5 text-xs" : "h-9 px-3 text-[13px]",
            className
          )}
        >
          <span
            className={cn(
              "truncate",
              !selectedOption && "text-fg-muted"
            )}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 shrink-0 text-fg-muted transition-transform duration-150",
              open && "rotate-180 text-fg"
            )}
            aria-hidden="true"
          />
        </button>

        {mounted &&
          createPortal(
            <AnimatePresence>
              {open && (
                <motion.div
                  ref={menuRef}
                  initial={{
                    opacity: 0,
                    y: position.placement === "bottom" ? -4 : 4,
                  }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{
                    opacity: 0,
                    y: position.placement === "bottom" ? -3 : 3,
                  }}
                  transition={{ duration: 0.13, ease: EASE_OUT_EXPO }}
                  style={{
                    position: "fixed",
                    left: position.left,
                    width: position.width,
                    top: position.placement === "bottom" ? position.top : undefined,
                    bottom:
                      position.placement === "top"
                        ? window.innerHeight - position.top
                        : undefined,
                    zIndex: 80,
                  }}
                  className="overflow-hidden rounded-[4px] border border-border-strong bg-surface shadow-modal"
                >
                  {searchable && (
                    <div className="relative flex items-center border-b border-border bg-input px-2.5">
                      <Search
                        className="h-3 w-3 shrink-0 text-fg-muted"
                        aria-hidden="true"
                      />
                      <input
                        ref={searchRef}
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={searchPlaceholder}
                        aria-label="Filter options"
                        className="h-8 w-full bg-transparent px-2 font-mono text-[11px] text-fg placeholder:text-fg-muted focus:outline-none"
                      />
                      {query && (
                        <button
                          type="button"
                          onClick={() => {
                            setQuery("");
                            searchRef.current?.focus();
                          }}
                          aria-label="Clear search"
                          className="rounded-[2px] p-0.5 text-fg-muted hover:text-fg"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}

                  <ul
                    id={listId}
                    role="listbox"
                    style={{ maxHeight: position.maxHeight }}
                    className="overflow-y-auto py-1"
                  >
                    {filtered.length === 0 ? (
                      <li className="px-3 py-2.5 text-center font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
                        No matches
                      </li>
                    ) : (
                      filtered.map((opt, idx) => {
                        const isSelected = opt.value === currentValue;
                        const isActive = idx === activeIndex;
                        return (
                          <li
                            key={`${opt.value}-${idx}`}
                            role="option"
                            aria-selected={isSelected}
                            aria-disabled={opt.disabled || undefined}
                            onMouseEnter={() => {
                              if (!opt.disabled) setActiveIndex(idx);
                            }}
                            onClick={() => {
                              if (!opt.disabled) commitValue(opt.value);
                            }}
                            className={cn(
                              "flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors",
                              opt.disabled && "cursor-not-allowed opacity-40",
                              isSelected
                                ? "bg-accent text-accent-fg font-medium"
                                : isActive
                                  ? "bg-hover text-fg"
                                  : "text-fg-secondary hover:bg-hover hover:text-fg"
                            )}
                          >
                            <span className="truncate">{opt.label}</span>
                            {isSelected && (
                              <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                            )}
                          </li>
                        );
                      })
                    )}
                  </ul>
                </motion.div>
              )}
            </AnimatePresence>,
            document.body
          )}
      </div>
    );
  }
);
Select.displayName = "Select";
