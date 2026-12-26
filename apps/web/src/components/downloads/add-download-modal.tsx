"use client";

import * as React from "react";
import { ChevronDown, ChevronUp, Trash2 } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { useYoink } from "@/components/providers/yoink-provider";
import { useDownloadActions } from "@/hooks/use-downloads";
import { CATEGORIES } from "@/lib/categories";
import type { ConflictPolicy, DownloadCategory } from "@/types/contracts";

interface HeaderPair {
  name: string;
  value: string;
}

export function AddDownloadModal() {
  const { addModalOpen, setAddModalOpen, hasToken, setPairModalOpen } = useYoink();
  const { create } = useDownloadActions();

  const [url, setUrl] = React.useState("");
  const [filename, setFilename] = React.useState("");
  const [category, setCategory] = React.useState<DownloadCategory | "">("");
  const [priority, setPriority] = React.useState("5");
  const [maxConnections, setMaxConnections] = React.useState("8");
  const [conflictPolicy, setConflictPolicy] = React.useState<ConflictPolicy>("rename");
  const [expectedSha256, setExpectedSha256] = React.useState("");
  const [scheduledAt, setScheduledAt] = React.useState("");
  const [speedLimitKbps, setSpeedLimitKbps] = React.useState("");
  const [allowDuplicate, setAllowDuplicate] = React.useState(false);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [headers, setHeaders] = React.useState<HeaderPair[]>([]);
  const [formError, setFormError] = React.useState<string | null>(null);

  const reset = () => {
    setUrl("");
    setFilename("");
    setCategory("");
    setPriority("5");
    setMaxConnections("8");
    setConflictPolicy("rename");
    setExpectedSha256("");
    setScheduledAt("");
    setSpeedLimitKbps("");
    setAllowDuplicate(false);
    setShowAdvanced(false);
    setHeaders([]);
    setFormError(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);

    if (!hasToken) {
      setAddModalOpen(false);
      setPairModalOpen(true);
      return;
    }

    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFormError("Enter an HTTP/HTTPS URL.");
      return;
    }

    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setFormError("Only http:// and https:// URLs are supported.");
        return;
      }
    } catch {
      setFormError("Invalid URL.");
      return;
    }

    const sha = expectedSha256.trim().toLowerCase();
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) {
      setFormError("SHA-256 must be 64 hex characters.");
      return;
    }

    const headerMap: Record<string, string> = {};
    for (const pair of headers) {
      const name = pair.name.trim();
      const value = pair.value.trim();
      if (name && value) {
        headerMap[name] = value;
      }
    }

    const speedNum = speedLimitKbps.trim() ? Number(speedLimitKbps) : 0;
    const speedLimitBps =
      Number.isFinite(speedNum) && speedNum > 0 ? Math.round(speedNum * 1024) : null;

    let scheduledIso: string | null = null;
    if (scheduledAt.trim()) {
      const dt = new Date(scheduledAt);
      if (Number.isNaN(dt.getTime())) {
        setFormError("Invalid schedule time.");
        return;
      }
      scheduledIso = dt.toISOString();
    }

    try {
      await create.mutateAsync({
        url: trimmedUrl,
        filename: filename.trim() || null,
        category: category || null,
        priority: Math.max(1, Math.min(10, Number(priority) || 5)),
        max_connections: Math.max(1, Math.min(64, Number(maxConnections) || 8)),
        conflict_policy: conflictPolicy,
        expected_sha256: sha || null,
        scheduled_at: scheduledIso,
        speed_limit_bps: speedLimitBps,
        headers: Object.keys(headerMap).length > 0 ? headerMap : undefined,
        source: "web",
        allow_duplicate: allowDuplicate,
      });
      reset();
      setAddModalOpen(false);
    } catch (err) {
      if (err instanceof Error) {
        setFormError(err.message);
      }
    }
  };

  return (
    <Dialog
      open={addModalOpen}
      onOpenChange={setAddModalOpen}
      title="New Download"
      maxWidthClass="max-w-xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="ff-new-url">URL</Label>
          <Input
            id="ff-new-url"
            type="url"
            placeholder="https://..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
            autoComplete="off"
            className="font-mono text-xs"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="ff-new-filename">Filename</Label>
            <Input
              id="ff-new-filename"
              placeholder="auto"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ff-new-category">Category</Label>
            <Select
              id="ff-new-category"
              value={category}
              onChange={(e) => setCategory(e.target.value as DownloadCategory | "")}
            >
              <option value="">Auto</option>
              {CATEGORIES.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="ff-new-priority">Priority</Label>
            <Input
              id="ff-new-priority"
              type="number"
              min={1}
              max={10}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              className="font-mono tabular-nums"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ff-new-conns">Connections</Label>
            <Input
              id="ff-new-conns"
              type="number"
              min={1}
              max={64}
              value={maxConnections}
              onChange={(e) => setMaxConnections(e.target.value)}
              className="font-mono tabular-nums"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ff-new-conflict">Conflict</Label>
            <Select
              id="ff-new-conflict"
              value={conflictPolicy}
              onChange={(e) => setConflictPolicy(e.target.value as ConflictPolicy)}
            >
              <option value="rename">Rename</option>
              <option value="skip">Skip</option>
              <option value="overwrite">Overwrite</option>
            </Select>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted transition-colors hover:text-fg"
        >
          {showAdvanced ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>Advanced</span>
        </button>

        {showAdvanced && (
          <div className="space-y-3 rounded-[4px] border border-border bg-elevated/40 p-3">
            <div className="space-y-1.5">
              <Label htmlFor="ff-new-sha">SHA-256</Label>
              <Input
                id="ff-new-sha"
                placeholder="64 hex chars"
                value={expectedSha256}
                onChange={(e) => setExpectedSha256(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ff-new-schedule">Schedule</Label>
                <Input
                  id="ff-new-schedule"
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ff-new-speed">Speed Limit (KB/s)</Label>
                <Input
                  id="ff-new-speed"
                  type="number"
                  min={0}
                  placeholder="0"
                  value={speedLimitKbps}
                  onChange={(e) => setSpeedLimitKbps(e.target.value)}
                  className="font-mono tabular-nums"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Headers</Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setHeaders((prev) => [...prev, { name: "", value: "" }])
                  }
                >
                  <span>Add</span>
                </Button>
              </div>
              {headers.map((pair, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <Input
                    placeholder="Name"
                    value={pair.name}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, name: e.target.value } : item
                        )
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                  <Input
                    type="password"
                    placeholder="Value"
                    autoComplete="new-password"
                    value={pair.value}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, value: e.target.value } : item
                        )
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="iconSm"
                    aria-label="Remove header"
                    onClick={() =>
                      setHeaders((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-secondary">
              <input
                type="checkbox"
                checked={allowDuplicate}
                onChange={(e) => setAllowDuplicate(e.target.checked)}
              />
              <span>Allow duplicate URL</span>
            </label>
          </div>
        )}

        {formError && (
          <div className="rounded-[4px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-500">
            {formError}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAddModalOpen(false)}
          >
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={create.isPending}>
            {create.isPending ? "Adding..." : "Start Download"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
