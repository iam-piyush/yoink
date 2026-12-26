const TOKEN_STORAGE_KEY = "yoink.auth.token";

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    return value && value.trim().length > 0 ? value.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredToken(token: string): void {
  if (typeof window === "undefined") return;
  const trimmed = token.trim();
  if (!trimmed) return;
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function clearStoredToken(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage failures
  }
}

/**
 * Strips `#token=...` from browser history immediately.
 * Stores the fragment token ONLY when no token is already persisted in localStorage,
 * preventing external links from silently overwriting an active pairing.
 */
export function consumeHashToken(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash || !hash.includes("token=")) return null;

  const params = new URLSearchParams(hash.slice(1));
  const token = params.get("token")?.trim();
  params.delete("token");

  const remaining = params.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${remaining ? `#${remaining}` : ""}`;
  window.history.replaceState(null, "", nextUrl);

  const existing = getStoredToken();
  if (existing) {
    return null;
  }

  if (token && token.length > 0) {
    setStoredToken(token);
    return token;
  }
  return null;
}

export interface BootstrapResult {
  ok: boolean;
  token?: string;
  status: number;
  message?: string;
}

/**
 * Requests the local agent token via the guarded same-origin Next.js route handler.
 * Succeeds only when YOINK_AUTO_PAIR=true on the dashboard server.
 */
export async function tryBootstrapToken(): Promise<BootstrapResult> {
  try {
    const response = await fetch("/api/bootstrap-token", {
      method: "POST",
      headers: {
        "X-Yoink-Bootstrap": "1",
        "Content-Type": "application/json",
      },
      cache: "no-store",
      credentials: "same-origin",
    });

    const data = (await response.json().catch(() => null)) as
      | { token?: string; message?: string }
      | null;

    if (response.ok && data?.token && data.token.trim().length > 0) {
      const token = data.token.trim();
      setStoredToken(token);
      return { ok: true, token, status: response.status };
    }

    return {
      ok: false,
      status: response.status,
      message: data?.message ?? `Auto-pairing unavailable (HTTP ${response.status}).`,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      message: "Unable to reach dashboard bootstrap endpoint.",
    };
  }
}
