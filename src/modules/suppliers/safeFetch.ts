import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";

// Downloads a link typed in by an admin or found in a supplier's feed. Only
// public https addresses: such a link must never reach the host's own network.

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  // Global unicast only. This leaves out loopback, private, link-local and IPv4-mapped addresses.
  return isIP(ip) === 6 && /^[23]/.test(ip) && !/^2002:/i.test(ip);
}

async function assertPublic(url: URL) {
  if (url.protocol !== "https:") throw new Error("The link must start with https://");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) throw new Error(`Couldn't find ${host}`);
  if (!addresses.every((a) => isPublicAddress(a.address))) throw new Error("That address isn't on the public internet");
}

export async function safeDownload(link: string, maxBytes: number, timeoutMs: number) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error("That isn't a valid link");
  }
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(url);
    const res = await fetch(url, { signal, redirect: "manual" });
    const next = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel();
      url = new URL(next, url);
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`The supplier's site answered with an error (${res.status})`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw new Error(`The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
      chunks.push(chunk);
    }
    return { body: Buffer.concat(chunks), contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim() };
  }
  throw new Error("The link redirects too many times");
}
