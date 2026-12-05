// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { useIsMobile } from "@/hooks/use-mobile";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { useWakeLock } from "@/hooks/useWakeLock";
import { useBackGuard, useBeforeUnloadGuard } from "@/hooks/useBackGuard";
import { getDeviceId, getGuestName, setGuestName } from "@/hooks/usePartyDevice";

let host: HTMLDivElement | undefined;
let root: Root | undefined;

async function render(element: React.ReactElement) {
  await act(async () => { root!.render(element); });
}
async function mount(element: React.ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await render(element);
  return host;
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  document.documentElement.classList.remove("dark");
  vi.restoreAllMocks();
  delete (window as any).matchMedia;
  delete (navigator as any).wakeLock;
});

describe("browser utility hooks", () => {
  it("useIsMobile follows the viewport breakpoint and removes its listener", async () => {
    let listener: (() => void) | undefined;
    const remove = vi.fn();
    const mediaQuery = {
      matches: true,
      media: "(max-width: 767px)",
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => { listener = cb as () => void; },
      removeEventListener: remove,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue(mediaQuery),
    });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });

    function Harness() { return <span>{useIsMobile() ? "mobile" : "desktop"}</span>; }
    const el = await mount(<Harness />);
    expect(el.textContent).toBe("mobile");

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    await act(async () => { listener?.(); });
    expect(el.textContent).toBe("desktop");

    act(() => root!.unmount());
    root = undefined;
    expect(remove).toHaveBeenCalled();
  });

  it("ThemeProvider persists an explicit choice and stops following OS changes", async () => {
    let systemChange: ((event: MediaQueryListEvent) => void) | undefined;
    const mediaQuery = {
      matches: false,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => { systemChange = cb as (event: MediaQueryListEvent) => void; },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue(mediaQuery),
    });
    localStorage.setItem("theme", "light");

    function Harness() {
      const { isDark, toggleTheme } = useTheme();
      return <button onClick={toggleTheme}>{isDark ? "dark" : "light"}</button>;
    }
    const el = await mount(<ThemeProvider><Harness /></ThemeProvider>);
    expect(el.textContent).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    await act(async () => { (el.querySelector("button") as HTMLButtonElement).click(); });
    expect(el.textContent).toBe("dark");
    expect(localStorage.getItem("theme")).toBe("dark");

    await act(async () => { systemChange?.({ matches: false } as MediaQueryListEvent); });
    expect(el.textContent).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("useWakeLock acquires while active and releases when singing stops", async () => {
    const release = vi.fn(async () => undefined);
    const request = vi.fn(async () => ({ release }));
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });

    function Harness({ active }: { active: boolean }) {
      useWakeLock(active);
      return null;
    }
    await mount(<Harness active />);
    await act(async () => { await Promise.resolve(); });
    expect(request).toHaveBeenCalledWith("screen");

    await render(<Harness active={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(release).toHaveBeenCalled();
  });

  it("useBackGuard intercepts back and only leaves after confirmation", async () => {
    const onBack = vi.fn();
    function Harness() { useBackGuard(onBack); return <span>guarded</span>; }
    await mount(<Harness />);
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});

    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(onBack).toHaveBeenCalledTimes(1);
    const confirmLeave = onBack.mock.calls[0][0] as () => void;
    expect(go).not.toHaveBeenCalled();

    act(() => confirmLeave());
    expect(go).toHaveBeenCalledWith(-2);
  });

  it("useBeforeUnloadGuard prompts only when its latest callback says so", async () => {
    let warn = false;
    function Harness() { useBeforeUnloadGuard(() => warn); return null; }
    await mount(<Harness />);

    const safe = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(safe);
    expect(safe.defaultPrevented).toBe(false);

    warn = true;
    const guarded = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(guarded);
    expect(guarded.defaultPrevented).toBe(true);
  });
});

describe("party device identity helpers", () => {
  it("creates a stable per-browser ID and scopes guest names to a party", () => {
    const uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    if (!crypto.randomUUID) {
      Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => uuid });
    }
    const first = getDeviceId();
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(getDeviceId()).toBe(first);
    expect(getGuestName("AB12")).toBeNull();

    setGuestName("AB12", "Singer One");
    setGuestName("CD34", "Singer Two");
    expect(getGuestName("AB12")).toBe("Singer One");
    expect(getGuestName("CD34")).toBe("Singer Two");
  });
});
