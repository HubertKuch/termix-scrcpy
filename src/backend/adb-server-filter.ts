import net from "node:net";
import { checkAddress, type TargetPolicy } from "./target-policy.js";

/**
 * The ADB server runs on the Termix host, so the services a client asks it
 * for act from the host. Each smart-socket connection starts with one request
 * in clear text: 4 hex digits of length, then the service name. Only that
 * first request can address the host server; after a transport switch the rest
 * of the stream goes to the chosen device.
 *
 * Refused: killing the shared server, port forwards (they open listeners on
 * the host), and connect/pair to an address the direct-mode policy would not
 * allow (otherwise the server becomes a way around it).
 */
export const MAX_REQUEST_LENGTH = 1024;

export type RequestParse =
  | { done: false }
  | { done: true; service: string; length: number }
  | { done: true; error: string };

/** Reads the first request from what the client sent so far. */
export function parseFirstRequest(buffer: Buffer): RequestParse {
  if (buffer.length < 4) return { done: false };
  const header = buffer.subarray(0, 4).toString("latin1");
  if (!/^[0-9a-fA-F]{4}$/.test(header)) return { done: true, error: "Malformed ADB request" };
  const size = parseInt(header, 16);
  if (size === 0 || size > MAX_REQUEST_LENGTH) {
    return { done: true, error: "ADB request too long" };
  }
  if (buffer.length < 4 + size) return { done: false };
  return { done: true, service: buffer.subarray(4, 4 + size).toString("utf8"), length: 4 + size };
}

/** Splits "ip:port" or "[ipv6]:port". Host names are refused: the server would resolve them again. */
function parseAddress(value: string): { address: string; port: number } | null {
  const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(value);
  if (!match || !net.isIP(match[1]!)) return null;
  const port = Number(match[2]);
  return port >= 1 && port <= 65535 ? { address: match[1]!, port } : null;
}

function checkRemote(value: string, policy: TargetPolicy): string | null {
  const target = parseAddress(value);
  if (!target) return "Use an IP:port address";
  if (!policy.isPortAllowed(target.port)) return `Port ${target.port} is not in the allowed ports`;
  return checkAddress(target.address, policy);
}

/** Returns why the service is refused, or null to let it through. */
export function checkAdbService(service: string, policy: TargetPolicy): string | null {
  const lower = service.toLowerCase();
  if (lower === "host:kill") return "Stopping the shared ADB server is not allowed";
  if (/(^|:)(forward|killforward|killforward-all|list-forward)(:|$)/.test(lower)) {
    return "Port forwarding through the host ADB server is not allowed";
  }
  if (lower.startsWith("host:connect:")) {
    return checkRemote(service.slice("host:connect:".length), policy);
  }
  if (lower.startsWith("host:pair:")) {
    // host:pair:<code>:<address>; the code has no colon.
    const rest = service.slice("host:pair:".length);
    const sep = rest.indexOf(":");
    return sep < 0 ? "Malformed pair request" : checkRemote(rest.slice(sep + 1), policy);
  }
  return null;
}
