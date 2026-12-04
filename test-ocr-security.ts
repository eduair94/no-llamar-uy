// Security checks for the OCR API: API key gate and outbound URL guard.
// Run with: npm run test:security
import assert = require("assert");
import axios from "axios";
import express = require("express");
import * as http from "http";
import { AddressInfo } from "net";
import { isAcceptedKey, requireApiKey } from "./src/security/apiKeyAuth";
import { assertAllowedUrl, BlockedDestinationError, guardedLookup, isBlockedAddress, safeFetchBuffer } from "./src/security/safeFetch";

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}:`, error instanceof Error ? error.message : error);
  }
}

async function rejectsBlocked(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => error instanceof BlockedDestinationError || /not allowed/i.test(String((error as Error)?.message)));
}

function listen(app: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

async function main() {
  const blocked = [
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.100.100.100",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "fd00:ec2::254",
    "fc00::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "not-an-ip",
  ];
  for (const address of blocked) {
    await check(`blocks ${address}`, () => assert.strictEqual(isBlockedAddress(address), true));
  }

  const allowed = ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"];
  for (const address of allowed) {
    await check(`allows ${address}`, () => assert.strictEqual(isBlockedAddress(address), false));
  }

  const badUrls = [
    "file:///etc/passwd",
    "gopher://example.com/",
    "ftp://example.com/x.png",
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/",
    "http://foo.localhost/",
    "http://metadata.google.internal/",
    "http://user:pass@example.com/",
    "http://example.com:8080/",
    "https://example.com:6379/",
    "not a url",
  ];
  for (const url of badUrls) {
    await check(`rejects URL ${url}`, () => assert.throws(() => assertAllowedUrl(url), BlockedDestinationError));
  }

  for (const url of ["https://example.com/captcha.png", "http://example.com/a.png", "https://example.com:443/x"]) {
    await check(`accepts URL ${url}`, () => assert.ok(assertAllowedUrl(url)));
  }

  await check("lookup refuses names that resolve to loopback", async () => {
    await new Promise<void>((resolve, reject) => {
      guardedLookup("localhost", { all: true }, (err) => {
        if (err instanceof BlockedDestinationError) resolve();
        else reject(new Error("localhost was not refused"));
      });
    });
  });

  // A local server is never reachable, even when its port is allowed.
  const target = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end("png");
  });
  process.env.OCR_FETCH_ALLOWED_PORTS = `80,443,${target.port}`;
  await check("safeFetch refuses a loopback server", () => rejectsBlocked(safeFetchBuffer(`http://127.0.0.1:${target.port}/x.png`)));
  await check("safeFetch refuses a name resolving to loopback", () => rejectsBlocked(safeFetchBuffer(`http://localhost:${target.port}/x.png`)));
  delete process.env.OCR_FETCH_ALLOWED_PORTS;
  target.server.close();

  // API key gate.
  await check("key comparison", () => {
    assert.strictEqual(isAcceptedKey("alpha-secret", ["alpha-secret"]), true);
    assert.strictEqual(isAcceptedKey("alpha-secre", ["alpha-secret"]), false);
    assert.strictEqual(isAcceptedKey("beta-secret", ["alpha-secret", "beta-secret"]), true);
    assert.strictEqual(isAcceptedKey("", ["alpha-secret"]), false);
  });

  const app = express();
  app.use("/ocr", requireApiKey);
  app.post("/ocr", (_req, res) => res.json({ success: true }));
  const api = await listen(app as unknown as http.RequestListener);
  const base = `http://127.0.0.1:${api.port}/ocr`;
  const post = (headers: Record<string, string> = {}) => axios.post(base, {}, { headers, validateStatus: () => true, proxy: false });

  delete process.env.OCR_API_KEY;
  await check("503 when no key is configured", async () => assert.strictEqual((await post({ "x-api-key": "anything" })).status, 503));

  process.env.OCR_API_KEY = "correct-horse-battery-staple, second-rotation-value";
  await check("401 without a key", async () => assert.strictEqual((await post()).status, 401));
  await check("401 with a wrong key", async () => assert.strictEqual((await post({ "x-api-key": "wrong" })).status, 401));
  await check("200 with x-api-key", async () => assert.strictEqual((await post({ "x-api-key": "correct-horse-battery-staple" })).status, 200));
  await check("200 with the second rotated key", async () => assert.strictEqual((await post({ "x-api-key": "second-rotation-value" })).status, 200));
  await check("200 with a bearer token", async () => assert.strictEqual((await post({ authorization: "Bearer correct-horse-battery-staple" })).status, 200));
  api.server.close();

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall security checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
