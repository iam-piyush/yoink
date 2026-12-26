import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
};

function parseLoopbackHost(rawHost: string | null): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@") || /\s/.test(trimmed)) {
    return null;
  }

  let hostname = "";
  let port = "";

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return null;
      port = rest.slice(1);
    }
  } else {
    const parts = trimmed.split(":");
    if (parts.length > 2) return null;
    hostname = parts[0] ?? "";
    port = parts[1] ?? "";
  }

  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]") {
    return null;
  }

  if (port.length > 0) {
    if (!/^\d+$/.test(port)) return null;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }

  return trimmed;
}

export async function POST(request: NextRequest) {
  if (process.env.YOINK_AUTO_PAIR !== "true") {
    return NextResponse.json(
      {
        error: "AUTO_PAIR_DISABLED",
        message:
          "Automatic local token pairing is disabled. Pair manually using ~/.yoink/auth.token or set YOINK_AUTO_PAIR=true on a personal loopback machine.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const normalizedHost = parseLoopbackHost(request.headers.get("host"));
  if (!normalizedHost) {
    return NextResponse.json(
      {
        error: "INVALID_HOST",
        message: "Token bootstrap is only permitted from loopback Host headers.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  // Strictly require Sec-Fetch-Site: same-origin (reject if absent or different)
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== "same-origin") {
    return NextResponse.json(
      {
        error: "CROSS_SITE_BLOCKED",
        message: "Token bootstrap requires Sec-Fetch-Site: same-origin.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  // Strictly require Origin matching exact http://<loopback-host>
  const origin = request.headers.get("origin");
  if (!origin) {
    return NextResponse.json(
      {
        error: "MISSING_ORIGIN",
        message: "Token bootstrap requires an Origin header matching the local dashboard.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const expectedOrigin = `http://${normalizedHost}`;
  if (origin.trim().toLowerCase() !== expectedOrigin) {
    return NextResponse.json(
      {
        error: "ORIGIN_MISMATCH",
        message: "Request Origin must strictly match the loopback HTTP dashboard origin.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const bootstrapHeader = request.headers.get("x-yoink-bootstrap");
  if (bootstrapHeader !== "1") {
    return NextResponse.json(
      {
        error: "MISSING_BOOTSTRAP_HEADER",
        message: "Missing required X-Yoink-Bootstrap header.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const tokenFilePath = process.env.YOINK_TOKEN_FILE?.trim()
    ? path.resolve(process.env.YOINK_TOKEN_FILE.trim())
    : path.join(os.homedir(), ".yoink", "auth.token");

  const hasNoFollow = typeof constants.O_NOFOLLOW === "number";
  let handle: FileHandle | null = null;

  try {
    if (!hasNoFollow) {
      const linkStat = await lstat(tokenFilePath);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
        return NextResponse.json(
          {
            error: "TOKEN_UNSAFE_FILE",
            message: "Token path must be a regular file and not a symbolic link.",
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
    }

    const flags = hasNoFollow
      ? constants.O_RDONLY | constants.O_NOFOLLOW
      : constants.O_RDONLY;
    handle = await open(tokenFilePath, flags);
    const fileStat = await handle.stat();

    if (!fileStat.isFile()) {
      return NextResponse.json(
        {
          error: "TOKEN_UNSAFE_FILE",
          message: "Token path must be a regular file.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (process.platform !== "win32") {
      const mode = fileStat.mode & 0o777;
      if (mode !== 0o600) {
        return NextResponse.json(
          {
            error: "TOKEN_PERMISSIONS_INVALID",
            message: `Token file permissions are 0o${mode.toString(8)}; expected 0o600.`,
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
    }

    if (fileStat.size > 4096) {
      return NextResponse.json(
        {
          error: "TOKEN_INVALID_SIZE",
          message: "Token file exceeds expected size.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const raw = await handle.readFile({ encoding: "utf8" });
    const token = raw.trim();
    if (!token) {
      return NextResponse.json(
        {
          error: "TOKEN_EMPTY",
          message: "Local agent token file is empty. Restart the Yoink agent.",
        },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json({ token }, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return NextResponse.json(
        {
          error: "TOKEN_SYMLINK_REJECTED",
          message: "Refusing to read token file through a symbolic link.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    if (code === "ENOENT") {
      return NextResponse.json(
        {
          error: "TOKEN_NOT_FOUND",
          message: "Local agent token file was not found. Start the Yoink backend first.",
        },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      {
        error: "TOKEN_READ_FAILED",
        message: "Unable to read local agent token file.",
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}
