import { describe, expect, it } from "vitest";
import {
  buildPolicy,
  checkAddress,
  parseAdbServerAddress,
  parseNetworks,
  parsePorts,
  resolveDirectTarget,
  TargetRefusedError,
} from "../../src/backend/target-policy.js";

const defaults = buildPolicy({});
const withPublic = buildPolicy({ allowPublicTargets: true });

/** A fake dns.lookup answering with fixed addresses. */
function fakeLookup(addresses: string[]) {
  return ((_host: string, _opts: unknown, cb: (e: null, r: unknown) => void) =>
    cb(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    )) as never;
}

describe("checkAddress", () => {
  it.each([
    ["192.168.1.50", defaults, null],
    ["10.1.2.3", defaults, null],
    ["172.20.0.5", defaults, null],
    ["fd00::5", defaults, null],
    ["8.8.8.8", defaults, "Public"],
    ["8.8.8.8", withPublic, null],
    ["127.0.0.1", withPublic, "never"],
    ["169.254.169.254", withPublic, "never"],
    ["0.0.0.0", withPublic, "never"],
    ["::1", withPublic, "never"],
    ["::ffff:127.0.0.1", withPublic, "never"],
    ["fe80::1", withPublic, "never"],
    ["224.0.0.1", withPublic, "never"],
    ["100.64.0.1", withPublic, "private network"],
  ])("%s", (address, policy, expected) => {
    const reason = checkAddress(address, policy);
    if (expected === null) {
      expect(reason).toBeNull();
    } else {
      expect(reason).toContain(expected);
    }
  });

  it("refuses a private range the admin did not list", () => {
    const policy = buildPolicy({ allowedNetworks: "192.168.10.0/24" });
    expect(checkAddress("192.168.10.7", policy)).toBeNull();
    expect(checkAddress("192.168.11.7", policy)).not.toBeNull();
    expect(checkAddress("10.0.0.1", policy)).not.toBeNull();
  });

  it("never allows loopback even when the admin lists it", () => {
    const policy = buildPolicy({ allowedNetworks: "127.0.0.0/8" });
    expect(checkAddress("127.0.0.1", policy)).not.toBeNull();
  });
});

describe("resolveDirectTarget", () => {
  it("returns the checked address to connect to", async () => {
    await expect(
      resolveDirectTarget("phone.lan", 5555, defaults, fakeLookup(["192.168.1.9"])),
    ).resolves.toEqual({ address: "192.168.1.9", port: 5555 });
  });

  it("refuses when any DNS answer is blocked", async () => {
    await expect(
      resolveDirectTarget(
        "evil.example",
        5555,
        withPublic,
        fakeLookup(["192.168.1.9", "127.0.0.1"]),
      ),
    ).rejects.toBeInstanceOf(TargetRefusedError);
  });

  it("refuses ports outside the allowlist", async () => {
    await expect(resolveDirectTarget("192.168.1.9", 22, defaults)).rejects.toThrow(/Port 22/);
    await expect(resolveDirectTarget("192.168.1.9", 37099, defaults)).resolves.toBeTruthy();
  });

  it("accepts bracketed IPv6 literals", async () => {
    await expect(resolveDirectTarget("[fd00::5]", 5555, defaults)).resolves.toEqual({
      address: "fd00::5",
      port: 5555,
    });
  });
});

describe("setting parsers", () => {
  it("rejects invalid networks and ports", () => {
    expect(() => parseNetworks("10.0.0.0/33")).toThrow();
    expect(() => parseNetworks("not-a-net")).toThrow();
    expect(() => parsePorts("70000")).toThrow();
    expect(() => parsePorts("6000-5000")).toThrow();
  });

  it("parses the ADB server address", () => {
    expect(parseAdbServerAddress(undefined)).toEqual({ address: "127.0.0.1", port: 5037 });
    expect(parseAdbServerAddress("[::1]:5037")).toEqual({ address: "::1", port: 5037 });
    expect(() => parseAdbServerAddress("localhost:5037")).toThrow();
  });
});
