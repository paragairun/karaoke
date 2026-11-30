// @vitest-environment jsdom
import React from "react";
import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CastControl } from "./CastControl";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("CastControl", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root) act(() => root!.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
  });

  function render(visible: boolean, onCast = vi.fn()) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<CastControl visible={visible} onCast={onCast} />));
    return { onCast, host };
  }

  it("renders exactly one visible, accessible and enabled Cast button when native Cast is available", () => {
    const { host } = render(true);
    const buttons = host.querySelectorAll('button[aria-label="Cast to TV"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("title")).toBe("Cast to TV");
    expect(buttons[0].hasAttribute("disabled")).toBe(false);
    const hiddenClasses = ["opacity-0", "invisible", "hidden", "pointer-events-none"];
    expect(hiddenClasses.some((className) => buttons[0].classList.contains(className))).toBe(false);
    expect(buttons[0].getAttribute("aria-hidden")).not.toBe("true");
    const style = window.getComputedStyle(buttons[0]);
    expect(style.display).not.toBe("none");
    expect(style.visibility).not.toBe("hidden");
    expect(style.opacity).not.toBe("0");
    expect(style.pointerEvents).not.toBe("none");
    const style = window.getComputedStyle(buttons[0]);
    expect(style.display).not.toBe("none");
    expect(style.visibility).not.toBe("hidden");
    expect(style.opacity).not.toBe("0");
    expect(style.pointerEvents).not.toBe("none");
  });

  it("calls the supplied picker handler when the visible button is clicked", () => {
    const onCast = vi.fn();
    const { host } = render(true, onCast);
    const button = host.querySelector('button[aria-label="Cast to TV"]');
    expect(button).not.toBeNull();
    act(() => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onCast).toHaveBeenCalledTimes(1);
  });

  it("does not render a Cast button outside the native app", () => {
    const { host } = render(false);
    expect(host.querySelector('button[aria-label="Cast to TV"]')).toBeNull();
  });
});
