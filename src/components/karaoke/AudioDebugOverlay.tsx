import { useState } from "react";
import { Card } from "@/components/ui/card";
import type { AudioRoutingInfo } from "@/lib/audioPermissions";
import type { NativeMicDiagnostics } from "@/lib/nativeMic";

type Debug = {
  micActive: boolean;
  micError?: string | null;
  volume: number;
  voiceDetected: boolean;
  referenceActive?: boolean;
  voiceThreshold?: number;
  noiseFloor?: number;
  audioCtxState?: string;
  userVolumeRmsFloat?: number;
  userFreqEnergyDb?: number;
  /**
   * Measured output latency in ms. 0 means uncalibrated, not zero delay —
   * through a Bluetooth speaker a real reading is 150–250 ms.
   */
  outputDelayMs?: number;
  routing?: AudioRoutingInfo | null;
  /**
   * What the native capture is doing on native-player sessions. This is how the
   * Bluetooth question gets answered from a phone in a car: `source` says
   * which AudioRecord source opened, and `frames` climbing says audio is
   * genuinely arriving rather than the plugin merely having started.
   */
  nativeStartup?: NativeMicDiagnostics;
  nativeMic?: {
    active: boolean;
    source?: string;
    captureRate?: number;
    sampleRate?: number;
    unprocessedSupported?: boolean;
    frames?: number;
  } | null;
};

export function AudioDebugOverlay({ debug }: { debug: Debug }) {
  const fmt = (n: number | undefined) =>
    typeof n === "number" && Number.isFinite(n) ? n.toFixed(4) : "-";

  const [copied, setCopied] = useState(false);

  // Reading these numbers off a phone screenshot is unreliable — the panel is
  // deliberately small so it does not cover the lyrics. One tap puts them on
  // the clipboard as text instead, ready to paste into a message.
  const asText = () => [
    `micActive      ${debug.micActive}`,
    `ctxState       ${debug.audioCtxState ?? "-"}`,
    `volume         ${fmt(debug.volume)}`,
    `voiceDetected  ${debug.voiceDetected}`,
    `voiceThreshold ${fmt(debug.voiceThreshold)}`,
    `noiseFloor     ${fmt(debug.noiseFloor)}`,
    `rmsFloat       ${fmt(debug.userVolumeRmsFloat)}`,
    `freqDb         ${fmt(debug.userFreqEnergyDb)}`,
    `refActive      ${!!debug.referenceActive}`,
    `outputDelay    ${typeof debug.outputDelayMs === "number" ? debug.outputDelayMs.toFixed(0) + "ms" : "-"}`,
    debug.micError ? `micError       ${debug.micError}` : null,
    debug.nativeStartup ? [
      `--- web runtime ---`,
      ...Object.entries(debug.nativeStartup.runtime).map(([key, value]) => key.padEnd(24) + value),
      `--- native runtime ---`,
      ...Object.entries(debug.nativeStartup.nativeRuntime).map(([key, value]) => key.padEnd(24) + String(value)),
      `--- diagnostic timeline ---`,
      ...debug.nativeStartup.events,
      `--- native startup ---`,
      `stage          ${debug.nativeStartup.stage}`,
      `probeId        ${debug.nativeStartup.probeId ?? "-"}`,
      `elapsed        ${debug.nativeStartup.elapsedMs == null ? "-" : debug.nativeStartup.elapsedMs + "ms"}`,
      `nativeTrace    ${debug.nativeStartup.nativeTrace ?? "-"}`,
      `available      ${debug.nativeStartup.available ?? "-"}`,
      `detail         ${debug.nativeStartup.detail}`,
      `frames         ${debug.nativeStartup.frames}`,
      `lastFrameLevel ${fmt(debug.nativeStartup.lastFrameLevel ?? undefined)}`,
      `lastFrameAt    ${debug.nativeStartup.lastFrameAt ? new Date(debug.nativeStartup.lastFrameAt).toISOString() : "-"}`,
      `permission     ${debug.nativeStartup.info?.hasPermission ?? "-"}`,
      `usableInput    ${debug.nativeStartup.info?.hasUsableMic ?? "-"}`,
      `inputs         ${debug.nativeStartup.info?.inputs ?? "-"}`,
      debug.nativeStartup.error ? `startupError   ${debug.nativeStartup.error}` : null,
    ].filter(Boolean).join("\\n") : null,
    debug.nativeMic ? [
      `--- native mic ---`,
      `active         ${debug.nativeMic.active}`,
      `source         ${debug.nativeMic.source ?? "-"}`,
      `captureRate    ${debug.nativeMic.captureRate ?? "-"}`,
      `analysisRate   ${debug.nativeMic.sampleRate ?? "-"}`,
      `unprocessed    ${debug.nativeMic.unprocessedSupported ?? "-"}`,
      `frames         ${debug.nativeMic.frames ?? 0}`,
    ].join("\n") : null,
    debug.routing ? [
      `--- routing ---`,
      `mic            ${debug.routing.trackLabel ?? "-"}`,
      `micIsBluetooth ${debug.routing.micLooksBluetooth}`,
      `aec/ns/agc     ${debug.routing.applied
        ? `${debug.routing.applied.echoCancellation}/${debug.routing.applied.noiseSuppression}/${debug.routing.applied.autoGainControl}`
        : "-"}`,
      `inputs         ${debug.routing.inputs.join(", ") || "-"}`,
      `outputs        ${debug.routing.outputs.join(", ") || "-"}`,
    ].join("\n") : null,
    `ua             ${navigator.userAgent}`,
  ].filter(Boolean).join("\n");

  const copy = async () => {
    const text = asText();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard refused (older WebView, denied permission). Fall back to a
      // selectable prompt-free textarea so the values can still be long-pressed.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;bottom:0;left:0;width:100%;height:40%;z-index:9999";
      document.body.appendChild(ta);
      ta.select();
      setTimeout(() => { try { document.body.removeChild(ta); } catch { /* gone */ } }, 15000);
    }
  };

  return (
    <div className="fixed bottom-3 right-3 z-50 w-[320px] max-w-[90vw]">
      <Card className="bg-card/90 backdrop-blur border-border p-3 text-foreground">
        <div className="flex items-center justify-between">
          <p className="text-sm font-medium">Audio Debug</p>
          <button
            onClick={copy}
            className="text-xs px-2 py-1 rounded border border-border hover:bg-muted transition-colors"
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <div className="mt-2 space-y-1 text-xs">
          <div className="flex justify-between"><span className="text-muted-foreground">micActive</span><span>{String(debug.micActive)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">ctxState</span><span>{debug.audioCtxState ?? "-"}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">volume</span><span>{fmt(debug.volume)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">voiceDetected</span><span>{String(debug.voiceDetected)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">voiceThreshold</span><span>{fmt(debug.voiceThreshold)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">noiseFloor</span><span>{fmt(debug.noiseFloor)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">rmsFloat</span><span>{fmt(debug.userVolumeRmsFloat)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">freqDb</span><span>{fmt(debug.userFreqEnergyDb)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">refActive</span><span>{String(!!debug.referenceActive)}</span></div>
          {/* Measured, not assumed. 0 means no confident measurement yet —
              through a Bluetooth speaker a real reading is 150-250ms. */}
          <div className="flex justify-between">
            <span className="text-muted-foreground">outputDelay</span>
            <span>{typeof debug.outputDelayMs === "number" && debug.outputDelayMs > 0
              ? `${debug.outputDelayMs.toFixed(0)}ms` : "uncalibrated"}</span>
          </div>
          {debug.nativeStartup && (
            <div className="mt-2 pt-2 border-t border-border space-y-1">
              <p className="text-muted-foreground font-medium">Native microphone diagnostics</p>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">stage</span>
                <span className="text-right break-words font-medium">{debug.nativeStartup.stage}</span>
              </div>
              <div className="flex justify-between"><span className="text-muted-foreground">probe elapsed</span><span>{debug.nativeStartup.elapsedMs == null ? "-" : debug.nativeStartup.elapsedMs + "ms"}</span></div>
              <p className="text-muted-foreground break-words">Probe: {debug.nativeStartup.probeId ?? "-"}</p>
              <p className="text-muted-foreground break-words">Build: {debug.nativeStartup.runtime.diagnosticBuild ?? "-"}</p>
              <p className="text-muted-foreground break-words">Capacitor: {debug.nativeStartup.runtime.capacitorPlatform ?? "-"} / native={debug.nativeStartup.runtime.capacitorNative ?? "-"}</p>
              <p className="text-muted-foreground break-words">Native trace: {debug.nativeStartup.nativeTrace ?? "-"}</p>
              <p className="text-muted-foreground break-words">Trace events: {debug.nativeStartup.events.length}</p>
              <div className="flex justify-between"><span className="text-muted-foreground">plugin available</span><span>{String(debug.nativeStartup.available ?? "-")}</span></div>
              <p className="text-muted-foreground break-words">{debug.nativeStartup.detail}</p>
              <div className="flex justify-between"><span className="text-muted-foreground">PCM frames</span><span>{debug.nativeStartup.frames}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">last native RMS</span><span>{fmt(debug.nativeStartup.lastFrameLevel ?? undefined)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">permission</span><span>{debug.nativeStartup.info?.hasPermission ?? "-"}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">usable input</span><span>{String(debug.nativeStartup.info?.hasUsableMic ?? "-")}</span></div>
              <p className="text-muted-foreground break-words">Inputs: {debug.nativeStartup.info?.inputs ?? "-"}</p>
              {debug.nativeStartup.error && <p className="text-destructive break-words">{debug.nativeStartup.error}</p>}
            </div>
          )}
          {/* Native capture — the Android plugin on native-player sessions.
              `source` naming "unprocessed" means Android was never asked for
              the voice path, which is the whole reason a car head unit can
              stay on its media player. `frames` climbing is the proof audio
              is actually arriving, not just that the plugin started. */}
          {debug.nativeMic && (
            <div className="mt-2 pt-2 border-t border-border space-y-1">
              <p className="text-muted-foreground">native mic</p>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">source</span>
                <span className={debug.nativeMic.active ? "font-medium" : "text-destructive font-medium"}>
                  {debug.nativeMic.active ? (debug.nativeMic.source ?? "?") : "not active"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">rate</span>
                <span>
                  {debug.nativeMic.captureRate ?? "-"} → {debug.nativeMic.sampleRate ?? "-"} Hz
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">frames</span>
                <span>{debug.nativeMic.frames ?? 0}</span>
              </div>
            </div>
          )}
          {/* Routing — which mic was opened and which constraints stuck.
              A Bluetooth-looking mic label means the headset has left A2DP
              for the call profile, and the music cannot be on it. */}
          {debug.routing && (
            <div className="mt-2 pt-2 border-t border-border space-y-1">
              <p className="text-muted-foreground">routing</p>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">mic</span>
                <span className={`text-right break-all ${debug.routing.micLooksBluetooth ? "text-destructive font-medium" : ""}`}>
                  {debug.routing.trackLabel || "-"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">aec/ns/agc</span>
                <span>
                  {debug.routing.applied
                    ? `${String(debug.routing.applied.echoCancellation)}/${String(debug.routing.applied.noiseSuppression)}/${String(debug.routing.applied.autoGainControl)}`
                    : "-"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">inputs</span>
                <span className="text-right break-all">{debug.routing.inputs.join(", ") || "-"}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">outputs</span>
                <span className="text-right break-all">{debug.routing.outputs.join(", ") || "-"}</span>
              </div>
            </div>
          )}

          {debug.micError ? (
            <p className="mt-2 text-destructive">{debug.micError}</p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
