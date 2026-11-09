import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import {
  renderWithApp,
  type RenderedPluginApp,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import * as plugin from "../../src/frontend/index";
import manifestJson from "../../manifest.json";
import locales from "../../locales/en.json";

const manifest = manifestJson as unknown as PluginManifest;
let rendered: RenderedPluginApp | null = null;

afterEach(async () => {
  await rendered?.deactivate();
  rendered = null;
});

describe(`${manifest.id} activate`, () => {
  it("registers the rail item and scrcpy tab", async () => {
    rendered = await renderWithApp(plugin, { manifest, locales });
    expect(rendered.registered.tabs()).toEqual(["scrcpy"]);
    expect(rendered.registered.railItems()).toEqual([
      expect.objectContaining({
        id: "scrcpy",
        permission: "termix-scrcpy.use",
      }),
    ]);
  });

  it("renders the connection form inside the tab", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: {
        get: vi.fn(async () => ({ data: { devices: [] } })),
      } as never,
    });
    rendered.renderTab("scrcpy", { isVisible: true });
    expect(await screen.findByText("Scrcpy (Wi-Fi ADB POC)")).toBeTruthy();
    expect(screen.getByPlaceholderText("192.168.1.100")).toBeTruthy();
  });

  it("initiates connection on Connect click without form submission", async () => {
    const get = vi.fn(async (url: string) => {
      if (url === "/adb-key") {
        throw new Error("adb-key reached");
      }
      return { data: { devices: [] } };
    });
    const post = vi.fn(async () => ({ data: { token: "tok" } }));
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: { get, post } as never,
    });
    rendered.renderTab("scrcpy", { isVisible: true });
    const btn = await screen.findByRole("button", { name: /Connect/i });
    fireEvent.click(btn);
    expect(await screen.findByText("adb-key reached")).toBeTruthy();
  });

  it("shows Cancel while connecting and aborts when clicked", async () => {
    const get = vi.fn((url: string) => {
      if (url === "/adb-key") {
        return new Promise(() => {});
      }
      return Promise.resolve({ data: { devices: [] } });
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: { get, post: vi.fn() } as never,
    });
    rendered.renderTab("scrcpy", { isVisible: true });
    fireEvent.click(await screen.findByRole("button", { name: /Connect/i }));

    const cancelBtn = await screen.findByRole("button", { name: /Cancel/i });
    fireEvent.click(cancelBtn);
    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cancel/i })).toBeNull();
  });
});
