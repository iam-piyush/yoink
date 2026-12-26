"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { motion } from "framer-motion";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { ConnectionBanner } from "@/components/layout/connection-banner";
import { TokenPairModal } from "@/components/layout/token-pair-modal";
import { AddDownloadModal } from "@/components/downloads/add-download-modal";
import { useYoink } from "@/components/providers/yoink-provider";
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { PAGE_ENTER_VARIANTS } from "@/lib/motion";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [sidebarOpen, setSidebarOpen] = React.useState(false);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const { setAddModalOpen } = useYoink();

  useKeyboardShortcuts({
    onNewDownload: () => setAddModalOpen(true),
    onFocusSearch: () => searchInputRef.current?.focus(),
  });

  return (
    <div className="min-h-screen text-fg">
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      <div className="flex min-h-screen flex-col lg:pl-56">
        <Topbar
          onOpenMenu={() => setSidebarOpen(true)}
          searchInputRef={searchInputRef}
        />
        <ConnectionBanner />
        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 lg:px-8">
          <motion.div
            key={pathname}
            variants={PAGE_ENTER_VARIANTS}
            initial="hidden"
            animate="visible"
          >
            {children}
          </motion.div>
        </main>
      </div>

      <AddDownloadModal />
      <TokenPairModal />
    </div>
  );
}
