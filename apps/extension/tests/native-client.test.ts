import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { BrowserAdapter } from "../src/browser/adapter";
import { NativeClient } from "../src/core/native-client";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  isValidLoopbackDashboardUrl,
  redactUrlForDisplay,
} from "../src/protocol/messages";

function createMinimalAdapter(
  sendNativeMessage: (hostName: string, message: unknown) => Promise<unknown>,
): BrowserAdapter {
  const noop = () => undefined;
  return {
    runtime: {
      id: "test-extension-id",
      version: "0.1.0",
      getURL: (p) => `chrome-extension://test-extension-id/${p}`,
      sendNativeMessage,
      connectNative: () => {
        throw new Error("unused");
      },
      sendMessage: async () => undefined as never,
      onMessage: noop,
      onInstalled: noop,
      onStartup: noop,
      openOptionsPage: async () => undefined,
    },
    downloads: {
      onCreated: noop,
      onDeterminingFilename: noop,
      cancel: async () => undefined,
      erase: async () => [],
      pause: async () => undefined,
      resume: async () => undefined,
      search: async () => [],
    },
    notifications: {
      create: async (id) => id,
      clear: async () => true,
      onButtonClicked: noop,
      onClicked: noop,
      onClosed: noop,
    },
    contextMenus: {
      removeAll: async () => undefined,
      create: async () => undefined,
      onClicked: noop,
    },
    storage: {
      local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
    },
    tabs: { create: async () => ({ id: 1 }) },
    permissions: {
      contains: async () => false,
      request: async () => false,
      remove: async () => false,
      onAdded: noop,
      onRemoved: noop,
    },
    webRequest: {
      isAvailable: () => false,
      addHeadersReceivedListener: () => false,
      removeHeadersReceivedListener: noop,
    },
  };
}

describe("NativeClient", () => {
  it("sends valid v1.0 envelope with correlated request_id and parses ping response", async () => {
    let capturedHost = "";
    let capturedReq: Record<string, unknown> | null = null;

    const adapter = createMinimalAdapter(async (host, msg) => {
      capturedHost = host;
      capturedReq = msg as Record<string, unknown>;
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: capturedReq.request_id,
        ok: true,
        data: { pong: true, host_version: "0.1.0", backend_reachable: true },
        error: null,
      };
    });

    const client = new NativeClient(adapter, { generateRequestId: () => "req-fixed-1" });
    const res = await client.ping();

    assert.equal(capturedHost, NATIVE_HOST_NAME);
    assert.deepEqual(capturedReq, {
      protocol_version: "1.0",
      request_id: "req-fixed-1",
      type: "ping",
      payload: {},
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.pong, true);
      assert.equal(res.data.backend_reachable, true);
    }
  });

  it("validates enqueue_download payload and accepts only when accepted=true", async () => {
    let capturedPayload: Record<string, unknown> | null = null;
    const adapter = createMinimalAdapter(async (_host, msg) => {
      const req = msg as { request_id: string; payload: Record<string, unknown> };
      capturedPayload = req.payload;
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: { accepted: true, download_id: "dl-123" },
        error: null,
      };
    });

    const client = new NativeClient(adapter, { generateRequestId: () => "req-enq-1" });
    const res = await client.enqueueDownload({
      url: "https://example.com/archive.zip",
      filename: "archive.zip",
      mimeType: "application/zip",
      referrer: "chrome://invalid-referrer",
      totalBytes: 4096.8,
      contentDisposition: 'attachment; filename="archive.zip"',
    });

    assert.equal(res.accepted, true);
    if (res.accepted) {
      assert.equal(res.downloadId, "dl-123");
    }
    assert.deepEqual(capturedPayload, {
      url: "https://example.com/archive.zip",
      filename: "archive.zip",
      mime_type: "application/zip",
      referrer: null,
      total_bytes: 4096,
      content_disposition: 'attachment; filename="archive.zip"',
      source: "extension",
    });

    // Rejects non-HTTP(S) URLs without calling native host.
    const rejected = await client.enqueueDownload({ url: "blob:https://example.com/abc" });
    assert.equal(rejected.accepted, false);
    if (!rejected.accepted) {
      assert.equal(rejected.error.code, "INVALID_REQUEST");
    }
  });

  it("maps missing host error to HOST_UNAVAILABLE", async () => {
    const adapter = createMinimalAdapter(async () => {
      throw new Error("Specified native messaging host not found.");
    });
    const client = new NativeClient(adapter);
    const res = await client.getStatus();
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "HOST_UNAVAILABLE");
    }
  });

  it("rejects accepted=true when download_id is missing, null, or blank", async () => {
    const badDataCases: Array<Record<string, unknown>> = [
      { accepted: true },
      { accepted: true, download_id: null },
      { accepted: true, download_id: "   " },
      { accepted: true, download_id: 12345 },
    ];
    for (const data of badDataCases) {
      const adapter = createMinimalAdapter(async (_host, msg) => ({
        protocol_version: "1.0",
        request_id: (msg as { request_id: string }).request_id,
        ok: true,
        data,
        error: null,
      }));
      const client = new NativeClient(adapter);
      const res = await client.enqueueDownload({ url: "https://example.com/file.zip" });
      assert.equal(res.accepted, false, `Expected rejection for ${JSON.stringify(data)}`);
      if (!res.accepted) {
        assert.equal(res.error.code, "REJECTED");
      }
    }
  });

  it("generates CSPRNG UUID request_id by default", async () => {
    let capturedId = "";
    const adapter = createMinimalAdapter(async (_host, msg) => {
      capturedId = (msg as { request_id: string }).request_id;
      return {
        protocol_version: "1.0",
        request_id: capturedId,
        ok: true,
        data: { pong: true, protocol_version: "1.0", host_version: "0.1.0", backend_reachable: true },
        error: null,
      };
    });
    const client = new NativeClient(adapter);
    const res = await client.ping();
    assert.equal(res.ok, true);
    assert.match(
      capturedId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("maps backend offline and BACKEND_UNAVAILABLE envelope errors to BACKEND_OFFLINE", async () => {
    for (const code of ["BACKEND_OFFLINE", "BACKEND_UNAVAILABLE", "AGENT_OFFLINE"]) {
      const adapter = createMinimalAdapter(async (_host, msg) => ({
        protocol_version: "1.0",
        request_id: (msg as { request_id: string }).request_id,
        ok: false,
        data: null,
        error: { code, message: "Yoink local agent is unreachable" },
      }));
      const client = new NativeClient(adapter);
      const res = await client.enqueueDownload({ url: "https://example.com/file.pdf" });
      assert.equal(res.accepted, false);
      if (!res.accepted) {
        assert.equal(res.error.code, "BACKEND_OFFLINE", `Expected BACKEND_OFFLINE for ${code}`);
      }
    }
  });

  it("redacts userinfo, sensitive query params, fragment secrets, and never leaks invalid URLs", () => {
    const redacted = redactUrlForDisplay(
      "https://alice:hunter2@cdn.example.com/file.zip?id=42&password=pw&passwd=p2&secret=s&auth_token=at&X-Amz-Date=20261225T000000Z&X-Amz-Expires=300&X-Goog-Expires=600&sr=b&token=t#access_token=fragsecret&section=top",
    );
    assert.equal(redacted.includes("alice"), false);
    assert.equal(redacted.includes("hunter2"), false);
    assert.equal(redacted.includes("pw"), false);
    assert.equal(redacted.includes("p2"), false);
    assert.equal(redacted.includes("=s&"), false);
    assert.equal(redacted.includes("=at&"), false);
    assert.equal(redacted.includes("20261225T000000Z"), false);
    assert.equal(redacted.includes("300"), false);
    assert.equal(redacted.includes("600"), false);
    assert.equal(redacted.includes("sr=b"), false);
    assert.equal(redacted.includes("fragsecret"), false);
    assert.ok(redacted.includes("id=42"));
    assert.ok(redacted.includes("section=top"));
    assert.ok(redacted.includes("REDACTED"));

    const spaHash = redactUrlForDisplay(
      "https://app.example.com/dl#/callback?auth_token=mysecret&page=2",
    );
    assert.equal(spaHash.includes("mysecret"), false);
    assert.ok(spaHash.includes("auth_token=REDACTED"));
    assert.ok(spaHash.includes("page=2"));

    assert.equal(
      redactUrlForDisplay("https://example.com/doc.pdf#downloads"),
      "https://example.com/doc.pdf#downloads",
    );

    assert.equal(redactUrlForDisplay("not-a-url?secret=supersecret"), "[invalid-url]");
  });

  it("validates loopback dashboard URLs and rejects userinfo credentials", () => {
    assert.equal(isValidLoopbackDashboardUrl("http://127.0.0.1:3000"), true);
    assert.equal(isValidLoopbackDashboardUrl("http://localhost:3000/dashboard"), true);
    assert.equal(isValidLoopbackDashboardUrl("http://[::1]:3000"), true);
    assert.equal(isValidLoopbackDashboardUrl("http://user:pass@127.0.0.1:3000"), false);
    assert.equal(isValidLoopbackDashboardUrl("http://admin@localhost:3000"), false);
    assert.equal(isValidLoopbackDashboardUrl("http://:secret@127.0.0.1:3000"), false);
    assert.equal(isValidLoopbackDashboardUrl("https://evil.example.com"), false);
  });

  it("returns TIMEOUT when native host hangs", async () => {
    const adapter = createMinimalAdapter(
      () => new Promise(() => undefined), // never resolves
    );
    const client = new NativeClient(adapter, { timeoutMs: 40 });
    const res = await client.getStatus();
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "TIMEOUT");
    }
  });

  it("rejects invalid responses (mismatched request_id, wrong version, extra keys, non-object)", async () => {
    const badResponses: unknown[] = [
      "not-an-object",
      null,
      { protocol_version: "2.0", request_id: "r1", ok: true, data: {}, error: null },
      { protocol_version: "1.0", request_id: "wrong-id", ok: true, data: {}, error: null },
      { protocol_version: "1.0", request_id: "r1", ok: true, data: {}, error: null, extra: 1 },
      { protocol_version: "1.0", request_id: "r1", ok: false, data: null, error: null },
    ];

    for (const bad of badResponses) {
      const adapter = createMinimalAdapter(async () => bad);
      const client = new NativeClient(adapter, { generateRequestId: () => "r1" });
      const res = await client.getStatus();
      assert.equal(res.ok, false, `Expected INVALID_RESPONSE for ${JSON.stringify(bad)}`);
      if (!res.ok) {
        assert.equal(res.error.code, "INVALID_RESPONSE");
      }
    }
  });
});
