// @vitest-environment jsdom
import React from "react";
import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import { PartyLeaderboard } from "@/components/PartyLeaderboard";
import { AudioDebugOverlay } from "@/components/karaoke/AudioDebugOverlay";
import { VocalsIcon } from "@/components/icons/VocalsIcon";

describe("shared application components", () => {
  it("accounts for every non-library application component", () => {
    const discovered = Object.keys(import.meta.glob("../**/*.tsx"))
      .filter((path) => !path.includes("/ui/") && !path.includes("/__tests__/") && !path.endsWith(".test.tsx"))
      .map((path) => path.split("/").pop()!)
      .sort();
    expect(discovered).toEqual(["AndroidPushRegistration.tsx", "AuthCallbackGate.tsx", "AudioDebugOverlay.tsx", "CastControl.tsx", "PartyLeaderboard.tsx", "SeparationWaitScreen.tsx", "VocalsIcon.tsx"].sort());
  });
  it("PartyLeaderboard renders its loading state for a new stage", () => {
    const html = renderToString(<PartyLeaderboard stageId="stage-test" />);
    expect(html).toContain("animate-pulse");
    expect(html).not.toContain("No scores yet");
  });

  it("AudioDebugOverlay renders audio diagnostics without requiring a device", () => {
    const html = renderToString(<AudioDebugOverlay debug={{
      micActive: false, volume: 0, voiceDetected: false,
      audioCtxState: "suspended", outputDelayMs: 0,
    }} />);
    expect(html).toContain("Audio");
    expect(html).toContain("suspended");
  });

  it("VocalsIcon exposes active and muted visual states", () => {
    const active = renderToString(<VocalsIcon isActive />);
    const muted = renderToString(<VocalsIcon isActive={false} />);
    expect(active).toContain("M14 9");
    expect(muted).toContain("M16 8");
    expect(active).not.toContain("M16 8");
  });
});
