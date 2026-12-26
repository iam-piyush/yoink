"use client";

import * as React from "react";
import { RefreshCw } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useYoink } from "@/components/providers/yoink-provider";
import { useToast } from "@/components/providers/toast-provider";
import { yoinkApi } from "@/lib/api";

export function TokenPairModal() {
  const { pairModalOpen, setPairModalOpen, saveToken, retryAutoPair } = useYoink();
  const { toast } = useToast();

  const [value, setValue] = React.useState("");
  const [testing, setTesting] = React.useState(false);
  const [autoPairing, setAutoPairing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    const trimmed = value.trim();
    if (!trimmed) {
      setError("Paste token from `yoink token`.");
      return;
    }

    setTesting(true);
    try {
      await yoinkApi.getDiagnostics(trimmed);
      saveToken(trimmed);
      setValue("");
      setPairModalOpen(false);
      toast({ title: "Paired", tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed.");
    } finally {
      setTesting(false);
    }
  };

  const handleAutoPair = async () => {
    setError(null);
    setAutoPairing(true);
    const result = await retryAutoPair();
    setAutoPairing(false);
    if (result.ok) {
      setPairModalOpen(false);
      toast({ title: "Paired", tone: "success" });
    } else {
      setError(result.message ?? "Auto-pair unavailable.");
    }
  };

  return (
    <Dialog
      open={pairModalOpen}
      onOpenChange={setPairModalOpen}
      title="Agent Token"
      maxWidthClass="max-w-md"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="ff-pair-token">Bearer Token</Label>
          <Input
            id="ff-pair-token"
            type="password"
            placeholder="yoink token"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoComplete="off"
            className="font-mono text-xs"
          />
          <code className="block font-mono text-[10px] text-fg-muted">
            ~/.yoink/auth.token
          </code>
        </div>

        {error && (
          <div className="rounded-[4px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-500">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleAutoPair()}
            disabled={autoPairing}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${autoPairing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Auto-Pair</span>
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPairModalOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={testing}>
              {testing ? "Checking..." : "Pair"}
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
