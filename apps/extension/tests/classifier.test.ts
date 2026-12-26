import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ENABLED_CATEGORIES,
  classifyDownload,
  extractSafeHeaderHints,
  isDomainExcluded,
  isInterestingHeaderHint,
  parseContentDisposition,
  type BypassSnapshot,
  type ClassificationConfig,
} from "../src/core/classifier";

const baseConfig: ClassificationConfig = {
  mode: "always",
  minFileSizeBytes: 0,
  excludedDomains: [],
  enabledCategories: { ...DEFAULT_ENABLED_CATEGORIES },
};

const emptyBypass: BypassSnapshot = {
  bypassIds: {},
  bypassUrls: {},
  handedOffIds: {},
};

describe("classifyDownload — schemes and modes", () => {
  it("skips browser and paused modes", () => {
    const browserRes = classifyDownload(
      { downloadId: 1, url: "https://example.com/archive.zip", mimeType: "application/zip" },
      { ...baseConfig, mode: "browser" },
      emptyBypass,
    );
    assert.deepEqual(browserRes, { shouldIntercept: false, reason: "mode_browser" });

    const pausedRes = classifyDownload(
      { downloadId: 2, url: "https://example.com/archive.zip", mimeType: "application/zip" },
      { ...baseConfig, mode: "paused" },
      emptyBypass,
    );
    assert.deepEqual(pausedRes, { shouldIntercept: false, reason: "mode_paused" });
  });

  it("rejects non-HTTP(S) schemes cleanly", () => {
    const nonHttpUrls = [
      "blob:https://example.com/1234-5678",
      "data:application/pdf;base64,JVBERi0xLjQK",
      "chrome://downloads",
      "chrome-extension://abcdefghijklmnop/file.zip",
      "file:///Users/test/report.pdf",
      "javascript:alert(1)",
      "about:blank",
      "ftp://files.example.com/archive.tar.gz",
    ];
    for (const url of nonHttpUrls) {
      const res = classifyDownload(
        { downloadId: 1, url, mimeType: "application/octet-stream" },
        baseConfig,
        emptyBypass,
      );
      assert.equal(res.shouldIntercept, false, `Expected skip for ${url}`);
      if (!res.shouldIntercept) {
        assert.equal(res.reason, "unsupported_scheme");
      }
    }
  });

  it("rejects malformed URLs and self-initiated downloads", () => {
    const bad = classifyDownload({ downloadId: 1, url: "not a valid url" }, baseConfig, emptyBypass);
    assert.deepEqual(bad, { shouldIntercept: false, reason: "invalid_url" });

    const self = classifyDownload(
      {
        downloadId: 2,
        url: "https://example.com/file.zip",
        byExtensionId: "self-ext-id",
        selfExtensionId: "self-ext-id",
      },
      baseConfig,
      emptyBypass,
    );
    assert.deepEqual(self, { shouldIntercept: false, reason: "self_initiated" });
  });
});

describe("classifyDownload — MIME, Content-Disposition, and extensions", () => {
  it("intercepts extensionless URL via MIME type", () => {
    const res = classifyDownload(
      {
        downloadId: 10,
        url: "https://files.example.com/download?id=42",
        mimeType: "application/pdf",
      },
      baseConfig,
      emptyBypass,
    );
    assert.equal(res.shouldIntercept, true);
    if (res.shouldIntercept) {
      assert.equal(res.category, "documents");
      assert.ok(res.signals.includes("mime_type"));
    }
  });

  it("intercepts extensionless URL via Content-Disposition attachment even with text/plain", () => {
    const res = classifyDownload(
      {
        downloadId: 11,
        url: "https://files.example.com/export?job=99",
        mimeType: "text/plain; charset=utf-8",
        contentDisposition: 'attachment; filename="export-data.csv"',
      },
      baseConfig,
      emptyBypass,
    );
    assert.equal(res.shouldIntercept, true);
    if (res.shouldIntercept) {
      assert.equal(res.category, "documents");
      assert.equal(res.resolvedFilename, "export-data.csv");
      assert.ok(res.signals.includes("content_disposition"));
    }
  });

  it("handles RFC 5987 filename* and strips path traversal sequences", () => {
    const parsed = parseContentDisposition(
      "attachment; filename*=UTF-8''..%2F..%2Fetc%2Fmy%20report%20%28final%29.pdf",
    );
    assert.equal(parsed.isAttachment, true);
    assert.equal(parsed.filename, "my report (final).pdf");
  });

  it("recognizes all required file extensions and generic application/octet-stream", () => {
    const cases: Array<[string, string]> = [
      ["doc.pdf", "documents"],
      ["sheet.xlsx", "documents"],
      ["table.csv", "documents"],
      ["paper.docx", "documents"],
      ["deck.pptx", "documents"],
      ["bundle.zip", "archives"],
      ["bundle.rar", "archives"],
      ["bundle.7z", "archives"],
      ["src.tar", "archives"],
      ["src.tar.gz", "archives"],
      ["setup.exe", "software"],
      ["setup.msi", "software"],
      ["ubuntu.iso", "software"],
      ["app.dmg", "software"],
      ["app.pkg", "software"],
      ["app.deb", "software"],
      ["app.rpm", "software"],
      ["clip.mp4", "videos"],
      ["movie.mkv", "videos"],
      ["demo.webm", "videos"],
      ["track.mp3", "music"],
      ["track.flac", "music"],
      ["sound.wav", "music"],
      ["pic.png", "images"],
      ["pic.jpg", "images"],
      ["pic.jpeg", "images"],
      ["pic.webp", "images"],
      ["icon.svg", "images"],
      ["anim.gif", "images"],
    ];
    for (const [filename, expectedCategory] of cases) {
      const res = classifyDownload(
        {
          downloadId: 20,
          url: `https://cdn.example.com/${filename}`,
          filename,
        },
        baseConfig,
        emptyBypass,
      );
      assert.equal(res.shouldIntercept, true, `Expected ${filename} to be eligible`);
      if (res.shouldIntercept) {
        assert.equal(res.category, expectedCategory, `Wrong category for ${filename}`);
      }
    }

    const octet = classifyDownload(
      {
        downloadId: 21,
        url: "https://cdn.example.com/blob-endpoint",
        mimeType: "application/octet-stream",
      },
      baseConfig,
      emptyBypass,
    );
    assert.equal(octet.shouldIntercept, true);
    if (octet.shouldIntercept) {
      assert.equal(octet.category, "genericBinary");
    }
  });

  it("skips plain HTML pages and HLS/DASH streaming manifests", () => {
    const html = classifyDownload(
      { downloadId: 30, url: "https://example.com/page", mimeType: "text/html; charset=utf-8" },
      baseConfig,
      emptyBypass,
    );
    assert.deepEqual(html, { shouldIntercept: false, reason: "not_eligible_type" });

    const hls = classifyDownload(
      {
        downloadId: 31,
        url: "https://stream.example.com/master.m3u8",
        mimeType: "application/vnd.apple.mpegurl",
      },
      baseConfig,
      emptyBypass,
    );
    assert.deepEqual(hls, { shouldIntercept: false, reason: "stream_manifest" });

    const dash = classifyDownload(
      {
        downloadId: 32,
        url: "https://stream.example.com/manifest.mpd",
        mimeType: "application/dash+xml",
      },
      baseConfig,
      emptyBypass,
    );
    assert.deepEqual(dash, { shouldIntercept: false, reason: "stream_manifest" });
  });

  it("respects disabled category toggles", () => {
    const res = classifyDownload(
      { downloadId: 40, url: "https://cdn.example.com/photo.png", mimeType: "image/png" },
      {
        ...baseConfig,
        enabledCategories: { ...DEFAULT_ENABLED_CATEGORIES, images: false },
      },
      emptyBypass,
    );
    assert.deepEqual(res, { shouldIntercept: false, reason: "category_disabled" });
  });
});

describe("classifyDownload — thresholds, domains, and anti-loop bypass TTL", () => {
  it("enforces minFileSizeBytes only when positive size is known", () => {
    const cfg = { ...baseConfig, minFileSizeBytes: 1024 * 1024 };

    const small = classifyDownload(
      { downloadId: 50, url: "https://cdn.example.com/small.zip", totalBytes: 2048 },
      cfg,
      emptyBypass,
    );
    assert.deepEqual(small, { shouldIntercept: false, reason: "below_min_size" });

    const unknown = classifyDownload(
      { downloadId: 51, url: "https://cdn.example.com/stream.zip", totalBytes: -1 },
      cfg,
      emptyBypass,
    );
    assert.equal(unknown.shouldIntercept, true);

    const zeroUnknown = classifyDownload(
      { downloadId: 52, url: "https://cdn.example.com/chunked.zip", totalBytes: 0 },
      cfg,
      emptyBypass,
    );
    assert.equal(zeroUnknown.shouldIntercept, true);

    const large = classifyDownload(
      { downloadId: 53, url: "https://cdn.example.com/big.zip", totalBytes: 2 * 1024 * 1024 },
      cfg,
      emptyBypass,
    );
    assert.equal(large.shouldIntercept, true);
  });

  it("matches exact and subdomain excludedDomains without suffix collisions", () => {
    assert.equal(isDomainExcluded("example.com", ["example.com"]), true);
    assert.equal(isDomainExcluded("cdn.example.com", ["example.com"]), true);
    assert.equal(isDomainExcluded("a.b.example.com", ["*.example.com"]), true);
    assert.equal(isDomainExcluded("sub.corp.local", ["https://corp.local/path"]), true);
    assert.equal(isDomainExcluded("notexample.com", ["example.com"]), false);

    const skipped = classifyDownload(
      { downloadId: 60, url: "https://cdn.example.com/file.iso" },
      { ...baseConfig, excludedDomains: ["example.com"] },
      emptyBypass,
    );
    assert.deepEqual(skipped, { shouldIntercept: false, reason: "excluded_domain" });
  });

  it("honors active bypass IDs/URLs/handedOffIds and ignores expired TTL entries", () => {
    const now = 1_000_000;
    const url = "https://cdn.example.com/archive.zip?sig=abc";

    const skippedHandedOff = classifyDownload(
      { downloadId: 70, url },
      baseConfig,
      { ...emptyBypass, handedOffIds: { "70": now + 5000 } },
      now,
    );
    assert.deepEqual(skippedHandedOff, { shouldIntercept: false, reason: "already_handed_off" });

    const skippedId = classifyDownload(
      { downloadId: 71, url },
      baseConfig,
      { ...emptyBypass, bypassIds: { "71": now + 5000 } },
      now,
    );
    assert.deepEqual(skippedId, { shouldIntercept: false, reason: "bypassed_id" });

    const skippedUrl = classifyDownload(
      { downloadId: 72, url: `${url}#frag` },
      baseConfig,
      { ...emptyBypass, bypassUrls: { [url]: now + 5000 } },
      now,
    );
    assert.deepEqual(skippedUrl, { shouldIntercept: false, reason: "bypassed_url" });

    // Expired entries no longer suppress interception.
    const allowedAgain = classifyDownload(
      { downloadId: 71, url },
      baseConfig,
      {
        handedOffIds: { "71": now - 1 },
        bypassIds: { "71": now - 1 },
        bypassUrls: { [url]: now - 1 },
      },
      now,
    );
    assert.equal(allowedAgain.shouldIntercept, true);
  });
});

describe("extractSafeHeaderHints", () => {
  it("keeps only allowlisted headers and strictly discards cookies/Authorization", () => {
    const hint = extractSafeHeaderHints([
      { name: "Authorization", value: "Bearer super-secret" },
      { name: "Cookie", value: "session=abc123" },
      { name: "Set-Cookie", value: "session=xyz; HttpOnly" },
      { name: "Proxy-Authorization", value: "Basic abc" },
      { name: "X-Custom-Token", value: "secret" },
      { name: "Content-Disposition", value: 'attachment; filename="installer.dmg"' },
      { name: "Content-Type", value: "application/x-apple-diskimage" },
      { name: "Content-Length", value: "42000000" },
    ]);

    assert.deepEqual(hint, {
      contentDisposition: 'attachment; filename="installer.dmg"',
      contentType: "application/x-apple-diskimage",
      contentLength: 42000000,
    });
    assert.equal(isInterestingHeaderHint(hint), true);
  });

  it("ignores non-downloadable HTML responses", () => {
    const hint = extractSafeHeaderHints([
      { name: "Content-Type", value: "text/html; charset=utf-8" },
      { name: "Content-Length", value: "1024" },
    ]);
    assert.ok(hint);
    assert.equal(isInterestingHeaderHint(hint), false);
  });
});
