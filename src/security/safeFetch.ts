import axios, { AxiosResponse } from "axios";
import * as dns from "dns";
import * as http from "http";
import * as https from "https";
import { BlockList, isIP } from "net";
import { networkInterfaces } from "os";

/**
 * Outbound fetch for caller-supplied URLs.
 *
 * - http/https only, no credentials in the URL, only allowed ports.
 * - Every address the hostname resolves to must be public: loopback, private,
 *   link-local (cloud metadata), CGNAT, multicast, reserved, documentation and
 *   this host's own interface addresses are refused, for IPv4 and IPv6
 *   (including IPv4-mapped / NAT64 / 6to4 forms).
 * - The check runs inside the socket's DNS lookup, so the address that is
 *   validated is the address that is connected to (no DNS-rebinding window).
 * - Redirects are followed by hand and every hop is validated again.
 * - Body size and time are capped; environment proxies are ignored.
 */

export class BlockedDestinationError extends Error {
  readonly code = "EBLOCKED_DESTINATION";
  constructor(message = "Destination not allowed") {
    super(message);
    this.name = "BlockedDestinationError";
  }
}

const IPV4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT (also Tailscale)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

const IPV6_BLOCKED: Array<[string, number]> = [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped (also checked as IPv4 below)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo, ORCHID…)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (can embed any IPv4)
  ["fc00::", 7], // unique local (includes fd00:ec2::254 metadata)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

// One list per family: a single BlockList matches IPv4 addresses against IPv6
// rules through their IPv4-mapped form, which would make ::ffff:0:0/96 block
// every IPv4 address.
function buildBlockList(rules: Array<[string, number]>, family: "ipv4" | "ipv6"): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of rules) list.addSubnet(net, prefix, family);
  return list;
}

const BLOCKED_V4 = buildBlockList(IPV4_BLOCKED, "ipv4");
const BLOCKED_V6 = buildBlockList(IPV6_BLOCKED, "ipv6");

/** This host's own addresses (public ones included): reaching them is reaching ourselves. */
function localAddresses(): Set<string> {
  const out = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) out.add(normalizeIp(entry.address));
  }
  return out;
}

function normalizeIp(address: string): string {
  return address.replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
}

/** Extracts the IPv4 address from an IPv4-mapped IPv6 address, in either notation. */
function mappedIpv4(address: string): string | null {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
  }
  return null;
}

export function isBlockedAddress(rawAddress: string): boolean {
  const address = normalizeIp(rawAddress);
  const family = isIP(address);
  if (family === 0) return true; // not an IP: refuse rather than guess

  if (family === 6) {
    const v4 = mappedIpv4(address);
    if (v4 && isBlockedAddress(v4)) return true;
  }

  if (family === 4 ? BLOCKED_V4.check(address, "ipv4") : BLOCKED_V6.check(address, "ipv6")) return true;
  if (localAddresses().has(address)) return true;
  return false;
}

function allowedPorts(): Set<number> {
  const raw = process.env.OCR_FETCH_ALLOWED_PORTS || "80,443";
  return new Set(
    raw
      .split(",")
      .map((value) => parseInt(value.trim(), 10))
      .filter((value) => Number.isInteger(value) && value > 0 && value < 65536)
  );
}

/** Synchronous checks on the URL itself (scheme, credentials, port, IP literal). */
export function assertAllowedUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedDestinationError("Invalid URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedDestinationError("Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new BlockedDestinationError("Credentials in the URL are not allowed");
  }

  const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
  if (!allowedPorts().has(port)) {
    throw new BlockedDestinationError("Port not allowed");
  }

  // The WHATWG parser already normalizes 0x7f.1, 2130706433, 127.1… to dotted form.
  const host = normalizeIp(url.hostname);
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedDestinationError();
  } else if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new BlockedDestinationError();
  }

  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

/**
 * dns.lookup replacement used by the HTTP agents: resolves every address and
 * refuses the connection if any of them is blocked.
 */
export function guardedLookup(hostname: string, options: dns.LookupOptions | number | LookupCallback, callback?: LookupCallback): void {
  let opts: dns.LookupOptions = {};
  let cb = callback as LookupCallback;
  if (typeof options === "function") {
    cb = options;
  } else if (typeof options === "number") {
    opts = { family: options };
  } else if (options) {
    opts = options;
  }

  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = (addresses as dns.LookupAddress[]) || [];
    if (list.length === 0 || list.some((entry) => isBlockedAddress(entry.address))) {
      return cb(new BlockedDestinationError());
    }
    if (opts.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

const httpAgent = new http.Agent({ lookup: guardedLookup as any, keepAlive: false });
const httpsAgent = new https.Agent({ lookup: guardedLookup as any, keepAlive: false });

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export async function safeFetchBuffer(rawUrl: string, options: SafeFetchOptions = {}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? 3;
  const deadline = Date.now() + timeoutMs;

  let current = assertAllowedUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Image download timed out");

    const response: AxiosResponse<ArrayBuffer> = await axios.get(current.toString(), {
      responseType: "arraybuffer",
      timeout: remaining,
      signal: AbortSignal.timeout(remaining),
      maxRedirects: 0,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      proxy: false,
      httpAgent,
      httpsAgent,
      headers: options.headers,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    if (response.status >= 300) {
      const location = response.headers["location"];
      if (!location) throw new Error(`Redirect without location (status ${response.status})`);
      current = assertAllowedUrl(new URL(String(location), current).toString());
      continue;
    }

    const body = Buffer.from(response.data);
    if (body.length > maxBytes) throw new Error("Image too large");
    return body;
  }

  throw new Error("Too many redirects");
}
