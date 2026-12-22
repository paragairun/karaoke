// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { NativeLaunchProvider, useNativeLaunchOptions } from "../App";

function RouteProbe() {
  const { livePAOptIn, nativeMicOptIn } = useNativeLaunchOptions();
  return <div>
    <output data-testid="flags">{String(livePAOptIn)}:{String(nativeMicOptIn)}</output>
    <Link to="/party/stage">Party stage</Link>
    <Link to="/sing/song-1">Choose song</Link>
  </div>;
}

describe("native launch options", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    window.history.replaceState({}, "", "/?livePA=1");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("keeps the launch opt-in through Home → Party Stage → Sing navigation", () => {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/"]}>
          <NativeLaunchProvider>
            <Routes><Route path="*" element={<RouteProbe />} /></Routes>
          </NativeLaunchProvider>
        </MemoryRouter>,
      );
    });

    expect(container.querySelector('[data-testid="flags"]')?.textContent).toBe("true:false");
    const stageLink = [...container.querySelectorAll("a")].find(a => a.textContent === "Party stage")!;
    act(() => { stageLink.click(); window.history.replaceState({}, "", "/party/AB12/stage"); });
    const singLink = [...container.querySelectorAll("a")].find(a => a.textContent === "Choose song")!;
    act(() => { singLink.click(); window.history.replaceState({}, "", "/sing/song-1"); });
    expect(container.querySelector('[data-testid="flags"]')?.textContent).toBe("true:false");
  });
});
