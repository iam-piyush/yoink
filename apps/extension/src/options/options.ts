/**
 * Yoink Options Page Controller.
 *
 * Uses strict DOM creation (`textContent`), validates loopback dashboard URLs,
 * and requests optional `webRequest` + host permissions strictly inside a user
 * gesture when toggled on.
 */

import { createChromeAdapter } from "../browser/adapter";
import {
  CATEGORY_EXTENSIONS,
  type EnabledCategories,
  type ExtensionCategory,
} from "../core/classifier";
import type { AgentStatusSnapshot } from "../core/state";
import {
  isValidLoopbackDashboardUrl,
  type InterceptionMode,
} from "../protocol/messages";
import {
  OPTIONAL_PASSIVE_PERMISSIONS,
  type PingDiagnosticResult,
  type UiRequest,
  type UiResponse,
  type UiStateSnapshot,
} from "../protocol/ui-messages";

const adapter = createChromeAdapter();

const CATEGORY_META: Array<{ key: ExtensionCategory; label: string; desc: string }> = [
  { key: "documents", label: "Documents", desc: CATEGORY_EXTENSIONS.documents.join(", ") },
  { key: "archives", label: "Archives", desc: CATEGORY_EXTENSIONS.archives.join(", ") },
  { key: "software", label: "Software & Installers", desc: CATEGORY_EXTENSIONS.software.join(", ") },
  { key: "videos", label: "Videos", desc: CATEGORY_EXTENSIONS.videos.join(", ") },
  { key: "music", label: "Audio & Music", desc: CATEGORY_EXTENSIONS.music.join(", ") },
  { key: "images", label: "Images", desc: CATEGORY_EXTENSIONS.images.join(", ") },
  { key: "genericBinary", label: "Generic Binary", desc: "application/octet-stream & unknown binary downloads" },
];

const extVersionEl = document.getElementById("ext-version") as HTMLElement;
const statusBadgeEl = document.getElementById("status-badge") as HTMLElement;
const statusLabelEl = document.getElementById("status-label") as HTMLElement;
const minSizeKbInput = document.getElementById("min-size-kb") as HTMLInputElement;
const timeoutSecInput = document.getElementById("timeout-seconds") as HTMLInputElement;
const categoryGridEl = document.getElementById("category-grid") as HTMLElement;
const excludedDomainsInput = document.getElementById("excluded-domains") as HTMLTextAreaElement;
const passiveToggle = document.getElementById("passive-toggle") as HTMLInputElement;
const passivePermStatusEl = document.getElementById("passive-perm-status") as HTMLElement;
const extIdInput = document.getElementById("ext-id") as HTMLInputElement;
const copyIdBtn = document.getElementById("copy-id-btn") as HTMLButtonElement;
const dashboardUrlInput = document.getElementById("dashboard-url") as HTMLInputElement;
const saveBtn = document.getElementById("save-btn") as HTMLButtonElement;
const pingBtn = document.getElementById("ping-btn") as HTMLButtonElement;
const saveStatusEl = document.getElementById("save-status") as HTMLElement;
const diagOutputEl = document.getElementById("diag-output") as HTMLElement;
const installCommandsEl = document.getElementById("install-commands") as HTMLElement;
const setupSectionEl = document.getElementById("setup-section") as HTMLElement;
const modeRadios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="mode"]'));
const sizeChips = Array.from(document.querySelectorAll<HTMLButtonElement>(".chip[data-size-kb]"));

type ClientOs = "macos" | "linux" | "windows";
let hasPlayedTypewriter = false;

const categoryCheckboxes = new Map<ExtensionCategory, HTMLInputElement>();

async function sendUiRequest<T>(request: UiRequest): Promise<T> {
  const response = await adapter.runtime.sendMessage<UiResponse<T>>(request);
  if (!response || !response.ok) {
    throw new Error(response?.error ?? "Background service worker unavailable");
  }
  return response.data;
}

function setSaveStatus(text: string, kind: "ok" | "err" | "info" = "info"): void {
  saveStatusEl.textContent = text;
  saveStatusEl.dataset.kind = kind;
}

function renderStatus(status: AgentStatusSnapshot | null): void {
  if (!status) {
    statusBadgeEl.dataset.state = "checking";
    statusLabelEl.textContent = "SYNC";
    return;
  }
  statusBadgeEl.dataset.state = status.connection;
  if (status.connection === "online") {
    statusLabelEl.textContent = "ONLINE";
  } else if (status.connection === "host_only") {
    statusLabelEl.textContent = "HOST ONLY";
  } else {
    statusLabelEl.textContent = "OFFLINE";
  }
}

function renderCategoryGrid(enabled: EnabledCategories): void {
  categoryGridEl.textContent = "";
  categoryCheckboxes.clear();

  for (const meta of CATEGORY_META) {
    const label = document.createElement("label");
    label.className = "cat-item";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = enabled[meta.key];
    categoryCheckboxes.set(meta.key, checkbox);

    const textWrap = document.createElement("div");
    const title = document.createElement("span");
    title.className = "cat-title";
    title.textContent = meta.label;
    const exts = document.createElement("span");
    exts.className = "cat-exts";
    exts.textContent = meta.desc;
    textWrap.append(title, exts);

    label.append(checkbox, textWrap);
    categoryGridEl.append(label);
  }
}

function renderPassiveStatus(granted: boolean, enabled: boolean): void {
  if (granted && enabled) {
    passivePermStatusEl.textContent = "GRANTED · ACTIVE";
  } else if (granted && !enabled) {
    passivePermStatusEl.textContent = "GRANTED · DISABLED";
  } else {
    passivePermStatusEl.textContent = "NOT GRANTED";
  }
}

function detectClientOs(): ClientOs | null {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = `${nav.userAgentData?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (raw.includes("mac") || raw.includes("darwin")) return "macos";
  if (raw.includes("win")) return "windows";
  if (raw.includes("linux") || raw.includes("x11") || raw.includes("cros")) return "linux";
  return null;
}

function playOneTimeTypewriter(targetEl: HTMLElement, fullText: string): void {
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (hasPlayedTypewriter || reducedMotion) {
    targetEl.textContent = fullText;
    return;
  }
  hasPlayedTypewriter = true;
  targetEl.textContent = "";
  const textNode = document.createTextNode("");
  const caret = document.createElement("span");
  caret.className = "type-caret";
  caret.setAttribute("aria-hidden", "true");
  targetEl.append(textNode, caret);

  let idx = 0;
  const tick = () => {
    idx += 1;
    textNode.nodeValue = fullText.slice(0, idx);
    if (idx < fullText.length) {
      window.setTimeout(tick, 22);
    } else {
      caret.remove();
    }
  };
  window.setTimeout(tick, 180);
}

function renderInstallCommands(extensionId: string): void {
  const detectedOs = detectClientOs();
  const entries: Array<{ os: ClientOs; label: string; command: string }> = [
    {
      os: "macos",
      label: "# macOS",
      command: `./scripts/macos/install-native-host.sh ${extensionId}`,
    },
    {
      os: "linux",
      label: "# Linux",
      command: `./scripts/linux/install-native-host.sh ${extensionId}`,
    },
    {
      os: "windows",
      label: "# Windows (PowerShell)",
      command: `.\\scripts\\windows\\install-native-host.ps1 -ExtensionId ${extensionId}`,
    },
  ];

  installCommandsEl.textContent = "";

  for (const entry of entries) {
    const isDetected = detectedOs === entry.os;
    const block = document.createElement("div");
    block.className = isDetected ? "install-block is-detected" : "install-block";
    block.dataset.os = entry.os;

    const head = document.createElement("div");
    head.className = "install-head";

    const comment = document.createElement("span");
    comment.className = "install-comment";
    comment.textContent = entry.label;

    const meta = document.createElement("div");
    meta.className = "install-meta";
    if (isDetected) {
      const badge = document.createElement("span");
      badge.className = "os-badge";
      badge.textContent = "DETECTED";
      meta.append(badge);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "install-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(entry.command).then(() => {
        copyBtn.textContent = "Copied";
        window.setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1400);
      });
    });
    meta.append(copyBtn);

    head.append(comment, meta);

    const cmd = document.createElement("code");
    cmd.className = "install-cmd";
    cmd.setAttribute("aria-label", entry.command);

    if (isDetected) {
      playOneTimeTypewriter(cmd, entry.command);
    } else {
      cmd.textContent = entry.command;
    }

    block.append(head, cmd);
    installCommandsEl.append(block);
  }
}

function maybeAutoScrollToSetup(): void {
  const params = new URLSearchParams(window.location.search);
  if (params.get("onboarding") === "1" || window.location.hash === "#setup") {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        setupSectionEl.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "start",
        });
      }, 120);
    });
  }
}

function collectEnabledCategories(): EnabledCategories {
  const out: EnabledCategories = {
    documents: true,
    archives: true,
    software: true,
    videos: true,
    music: true,
    images: true,
    genericBinary: true,
  };
  for (const [key, checkbox] of categoryCheckboxes.entries()) {
    out[key] = checkbox.checked;
  }
  return out;
}

function getSelectedMode(): InterceptionMode {
  const checked = modeRadios.find((r) => r.checked)?.value;
  if (checked === "always" || checked === "ask" || checked === "browser" || checked === "paused") {
    return checked;
  }
  return "ask";
}

async function loadOptions(): Promise<void> {
  const snapshot = await sendUiRequest<UiStateSnapshot>({ type: "GET_UI_STATE" });
  extVersionEl.textContent = snapshot.extensionVersion;
  extIdInput.value = snapshot.extensionId;
  renderInstallCommands(snapshot.extensionId);
  renderStatus(snapshot.status);

  for (const radio of modeRadios) {
    radio.checked = radio.value === snapshot.settings.mode;
  }

  minSizeKbInput.value = String(Math.round(snapshot.settings.minFileSizeBytes / 1024));
  timeoutSecInput.value = String(snapshot.settings.notificationTimeoutSeconds);
  excludedDomainsInput.value = snapshot.settings.excludedDomains.join("\n");
  dashboardUrlInput.value = snapshot.settings.dashboardUrl;
  passiveToggle.checked = snapshot.settings.passiveHeaderDetection && snapshot.passivePermissionGranted;
  renderPassiveStatus(snapshot.passivePermissionGranted, snapshot.settings.passiveHeaderDetection);
  renderCategoryGrid(snapshot.settings.enabledCategories);
  maybeAutoScrollToSetup();
}

async function saveOptions(): Promise<void> {
  const rawDashboard = dashboardUrlInput.value.trim();
  if (!isValidLoopbackDashboardUrl(rawDashboard)) {
    setSaveStatus("Dashboard URL must be a valid loopback URL (127.0.0.1, localhost, or [::1]).", "err");
    return;
  }

  const sizeKb = Math.max(0, Number(minSizeKbInput.value) || 0);
  const timeoutSec = Math.max(5, Math.min(300, Math.round(Number(timeoutSecInput.value) || 30)));
  const excludedDomains = excludedDomainsInput.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  saveBtn.disabled = true;
  try {
    const saved = await sendUiRequest<UiStateSnapshot["settings"]>({
      type: "UPDATE_SETTINGS",
      patch: {
        mode: getSelectedMode(),
        minFileSizeBytes: Math.round(sizeKb * 1024),
        notificationTimeoutSeconds: timeoutSec,
        excludedDomains,
        enabledCategories: collectEnabledCategories(),
        dashboardUrl: rawDashboard,
        passiveHeaderDetection: passiveToggle.checked,
      },
    });
    minSizeKbInput.value = String(Math.round(saved.minFileSizeBytes / 1024));
    timeoutSecInput.value = String(saved.notificationTimeoutSeconds);
    excludedDomainsInput.value = saved.excludedDomains.join("\n");
    dashboardUrlInput.value = saved.dashboardUrl;
    setSaveStatus("Settings saved.", "ok");
  } catch (err) {
    setSaveStatus(err instanceof Error ? err.message : "Failed to save settings.", "err");
  } finally {
    saveBtn.disabled = false;
  }
}

// Request/revoke optional webRequest permission synchronously inside the user gesture.
passiveToggle.addEventListener("change", () => {
  const wantEnabled = passiveToggle.checked;
  const descriptor = {
    permissions: [...OPTIONAL_PASSIVE_PERMISSIONS.permissions],
    origins: [...OPTIONAL_PASSIVE_PERMISSIONS.origins],
  };

  if (wantEnabled) {
    void adapter.permissions.request(descriptor).then(async (granted) => {
      if (!granted) {
        passiveToggle.checked = false;
        renderPassiveStatus(false, false);
        setSaveStatus("Optional webRequest permission was declined.", "info");
        return;
      }
      await sendUiRequest({ type: "UPDATE_SETTINGS", patch: { passiveHeaderDetection: true } });
      renderPassiveStatus(true, true);
      setSaveStatus("Passive header correlation enabled.", "ok");
    });
  } else {
    void adapter.permissions.remove(descriptor).then(async () => {
      await sendUiRequest({ type: "UPDATE_SETTINGS", patch: { passiveHeaderDetection: false } });
      const stillGranted = await adapter.permissions.contains(descriptor);
      renderPassiveStatus(stillGranted, false);
      setSaveStatus("Passive header correlation disabled.", "ok");
    });
  }
});

for (const chip of sizeChips) {
  chip.addEventListener("click", () => {
    const kb = chip.dataset.sizeKb;
    if (kb !== undefined) {
      minSizeKbInput.value = kb;
    }
  });
}

copyIdBtn.addEventListener("click", () => {
  const id = extIdInput.value;
  if (!id) {
    return;
  }
  void navigator.clipboard.writeText(id).then(
    () => {
      copyIdBtn.textContent = "Copied";
      window.setTimeout(() => {
        copyIdBtn.textContent = "Copy ID";
      }, 1500);
    },
    () => {
      extIdInput.select();
      setSaveStatus("Select and copy the Extension ID manually.", "info");
    },
  );
});

saveBtn.addEventListener("click", () => {
  void saveOptions();
});

pingBtn.addEventListener("click", () => {
  pingBtn.disabled = true;
  diagOutputEl.classList.remove("hidden");
  diagOutputEl.textContent = "Pinging com.yoink.native_host…";
  void (async () => {
    try {
      const diag = await sendUiRequest<PingDiagnosticResult>({ type: "PING_HOST" });
      if (diag.ok) {
        diagOutputEl.textContent = [
          `Status: OK (${diag.latencyMs} ms)`,
          `Protocol version: ${diag.protocolVersion ?? "1.0"}`,
          `Native host version: ${diag.hostVersion ?? "unknown"}`,
          `Local agent reachable: ${diag.backendReachable ? "yes" : "no"}`,
          `Local agent version: ${diag.backendVersion ?? "unknown"}`,
        ].join("\n");
      } else {
        diagOutputEl.textContent = [
          `Status: FAILED (${diag.latencyMs} ms)`,
          `Error code: ${diag.error?.code ?? "UNKNOWN"}`,
          `Message: ${diag.error?.message ?? "No response"}`,
        ].join("\n");
      }
      const status = await sendUiRequest<AgentStatusSnapshot>({ type: "REFRESH_STATUS" });
      renderStatus(status);
    } catch (err) {
      diagOutputEl.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      pingBtn.disabled = false;
    }
  })();
});

void loadOptions()
  .then(() => sendUiRequest<AgentStatusSnapshot>({ type: "REFRESH_STATUS" }))
  .then((status) => renderStatus(status))
  .catch((err) => {
    setSaveStatus(err instanceof Error ? err.message : "Failed to load options.", "err");
  });
