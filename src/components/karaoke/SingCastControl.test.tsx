// @vitest-environment jsdom
import React from "react";
import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SingCastControl } from "./SingCastControl";

const mocks = vi.hoisted(() => ({ openCastPicker: vi.fn() }));
vi.mock("@/lib/nativeCast", () => ({ openCastPicker: mocks.openCastPicker }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("SingCastControl integration", () => {
  let host: HTMLDivElement;
  let root: Root;
  let toast: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    toast = vi.fn();
    mocks.openCastPicker.mockReset();
    mocks.openCastPicker.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  async function renderAndClick(props: {
    visible?: boolean;
    mediaUrl?: string | null;
    title?: string;
    artist?: string;
  }) {
    await act(async () => {
      root.render(<SingCastControl {...props} toast={toast} />);
    });
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Cast to TV"]');
    if (button) {
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
    }
    return button;
  }

  it("renders no control when the Sing screen is not in the native app", async () => {
    await act(async () => {
      root.render(<SingCastControl visible={false} mediaUrl="https://cdn.example/track.mp3" toast={toast} />);
    });
    expect(host.querySelector('button[aria-label="Cast to TV"]')).toBeNull();
    expect(mocks.openCastPicker).not.toHaveBeenCalled();
  });

  it("shows preparation feedback and does not call native code until the backing track exists", async () => {
    const button = await renderAndClick({ visible: true, mediaUrl: null });
    expect(button).not.toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Backing track is still preparing",
    }));
    expect(mocks.openCastPicker).not.toHaveBeenCalled();
  });

  it("connects the visible Sing-screen button to the native picker with the selected track metadata", async () => {
    const button = await renderAndClick({
      visible: true,
      mediaUrl: "https://cdn.example/instrumental.mp3",
      title: "Example Song",
      artist: "Example Artist",
    });
    expect(button).not.toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Opening Cast devices",
    }));
    expect(mocks.openCastPicker).toHaveBeenCalledTimes(1);
    expect(mocks.openCastPicker).toHaveBeenCalledWith(
      "https://cdn.example/instrumental.mp3",
      "Example Song",
      "Example Artist",
    );
  });

  it("surfaces native picker failures to the user", async () => {
    mocks.openCastPicker.mockRejectedValueOnce(new Error("Native chooser unavailable"));
    await renderAndClick({
      visible: true,
      mediaUrl: "https://cdn.example/instrumental.mp3",
      title: "Example Song",
    });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Cast could not open",
      description: "Native chooser unavailable",
      variant: "destructive",
    }));
  });
});
