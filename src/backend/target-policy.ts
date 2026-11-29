import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import net from "node:net";
import { isPrivateAddress } from "@termix-ssh/plugin-sdk/net-guard";

/**
 * Decides which TCP targets a user may tunnel to. Every value here comes from
 * admin settings, never from the request asking for the connection.
 */
export interface TargetPolicy {
  /** CIDRs inside private ranges that direct connections may reach (the LAN). */
  privateNetworks: net.BlockList;
  /** Public (internet) addresses are refused unless this is on. */
  allowPublicTargets: boolean;
  /** Ports a direct connection may use. */
  isPortAllowed: (port: number) => boolean;
}

export interface PolicySettings {
  allowedNetworks?: unknown;
  allowPublicTargets?: unknown;
  allowedPorts?: unknown;
}

export const DEFAULT_ALLOWED_NETWORKS = "10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7";
export const DEFAULT_ALLOWED_PORTS = "5555, 30000-49999";

/**
 * Never reachable through a direct connection, whatever the admin lists:
 * loopback (the Termix host itself), link-local (cloud metadata), unspecified,
 * multicast and reserved ranges.
 */
const ALWAYS_BLOCKED = (() => {
  const list = new net.BlockList();
  for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const) {
    list.addSubnet(network, prefix, "ipv4");
    list.addSubnet(`::ffff:${network}`, prefix + 96, "ipv6");
  }
  for (const [network, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["fe80::", 10],
    ["ff00::", 8],
  ] as const) {
    list.addSubnet(network, prefix, "ipv6");
  }
  return list;
})();

export class TargetRefusedError extends Error {
  readonly code = "TARGET_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "TargetRefusedError";
  }
}

function splitList(value: unknown, fallback: string): string[] {
  const raw = typeof value === "string" && value.trim() ? value : fallback;
  return raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Parses "10.0.0.0/8, fc00::/7". Throws on the first invalid entry. */
export function parseNetworks(value: unknown): net.BlockList {
  const list = new net.BlockList();
  for (const entry of splitList(value, DEFAULT_ALLOWED_NETWORKS)) {
    const [address = "", prefixRaw] = entry.split("/");
    const family = net.isIP(address);
    const max = family === 4 ? 32 : 128;
    const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
    if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw new Error(`Invalid network "${entry}"`);
    }
    list.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
    if (family === 4) {
      list.addSubnet(`::ffff:${address}`, prefix + 96, "ipv6");
    }
  }
  return list;
}

/** Parses "5555, 30000-49999". Throws on the first invalid entry. */
export function parsePorts(value: unknown): (port: number) => boolean {
  const ranges: Array<[number, number]> = [];
  for (const entry of splitList(value, DEFAULT_ALLOWED_PORTS)) {
    const [fromRaw, toRaw = fromRaw] = entry.split("-");
    const from = Number(fromRaw);
    const to = Number(toRaw);
    const valid = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;
    if (!valid(from) || !valid(to) || from > to) {
      throw new Error(`Invalid port or range "${entry}"`);
    }
    ranges.push([from, to]);
  }
  return (port) => ranges.some(([from, to]) => port >= from && port <= to);
}

export function buildPolicy(settings: PolicySettings): TargetPolicy {
  return {
    privateNetworks: parseNetworks(settings.allowedNetworks),
    allowPublicTargets: settings.allowPublicTargets === true,
    isPortAllowed: parsePorts(settings.allowedPorts),
  };
}

function familyOf(address: string): "ipv4" | "ipv6" {
  return net.isIPv4(address) ? "ipv4" : "ipv6";
}

/** Whether one resolved address may be reached. Returns the refusal reason or null. */
export function checkAddress(address: string, policy: TargetPolicy): string | null {
  const family = familyOf(address);
  if (ALWAYS_BLOCKED.check(address, family)) {
    return "This address range is never allowed";
  }
  if (isPrivateAddress(address)) {
    return policy.privateNetworks.check(address, family)
      ? null
      : "This private network is not in the allowed networks";
  }
  return policy.allowPublicTargets ? null : "Public addresses are disabled by the administrator";
}

export interface ResolvedTarget {
  address: string;
  port: number;
}

/**
 * Resolves the host once, checks every answer and returns the address to
 * connect to. Connecting to this address (not the name) means a second DNS
 * lookup cannot point the tunnel somewhere else.
 */
export async function resolveDirectTarget(
  host: string,
  port: number,
  policy: TargetPolicy,
  lookup: typeof dnsLookup = dnsLookup,
): Promise<ResolvedTarget> {
  if (!policy.isPortAllowed(port)) {
    throw new TargetRefusedError(`Port ${port} is not in the allowed ports`);
  }
  const bare = host.replace(/^\[|\]$/g, "");
  const addresses: string[] = net.isIP(bare)
    ? [bare]
    : await new Promise<string[]>((resolve, reject) => {
        lookup(bare, { all: true, verbatim: true }, (err, result) => {
          if (err) {
            return reject(new TargetRefusedError(`Could not resolve ${host}`));
          }
          resolve((result as LookupAddress[]).map((r) => r.address));
        });
      });
  const [first] = addresses;
  if (first === undefined) {
    throw new TargetRefusedError(`Could not resolve ${host}`);
  }

  for (const address of addresses) {
    const reason = checkAddress(address, policy);
    if (reason) {
      throw new TargetRefusedError(`${host}: ${reason}`);
    }
  }

  return { address: first, port };
}

/**
 * Splits "ip:port" or "[ipv6]:port". Host names are refused on purpose:
 * whoever gets the address next would resolve them again.
 */
export function parseIpPort(value: string): ResolvedTarget | null {
  const match = /^\[?(?<address>[^\]]+?)\]?:(?<port>\d{1,5})$/.exec(value);
  const address = match?.groups?.address ?? "";
  const port = Number(match?.groups?.port);

  if (!net.isIP(address) || port < 1 || port > 65535) {
    return null;
  }

  return { address, port };
}

/** Parses the admin's "ip:port" for the ADB server. */
export function parseAdbServerAddress(value: unknown): ResolvedTarget {
  const raw = typeof value === "string" && value.trim() ? value.trim() : "127.0.0.1:5037";
  const target = parseIpPort(raw);

  if (!target) {
    throw new Error(`Invalid ADB server address "${raw}" (expected IP:port)`);
  }

  return target;
}
