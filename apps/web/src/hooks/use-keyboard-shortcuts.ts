"use client";

import * as React from "react";

interface ShortcutOptions {
  onNewDownload: () => void;
  onFocusSearch?: () => void;
}

export function useKeyboardShortcuts({ onNewDownload, onFocusSearch }: ShortcutOptions) {
  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onNewDownload();
        return;
      }

      if (!isEditable && event.key === "/" && onFocusSearch) {
        event.preventDefault();
        onFocusSearch();
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onNewDownload, onFocusSearch]);
}
