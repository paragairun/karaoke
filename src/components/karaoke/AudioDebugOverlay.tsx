import { useState } from "react";
import { Card } from "@/components/ui/card";
import type { AudioRoutingInfo } from "@/lib/audioPermissions";
import { describeVerdict, type MicVerdict } from "@/lib/micProbe";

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
  routing?: AudioRoutingInfo | null;
  /**
   * What the intro probe made of this capture — the thing that now decides
   * whether the Bluetooth speaker keeps the music, in place of the pill the
   * singer used to have to find. 'ok' means it did.
   */
  micVerdict?: MicVerdict;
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
    debug.micError ? `micError       ${debug.micError}` : null,
    debug.routing ? [
      `--- routing ---`,
      `probe          ${debug.micVerdict ?? "-"} (${describeVerdict(debug.micVerdict ?? "pending")})`,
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
          {/* Routing — which mic was opened and which constraints stuck.
              A Bluetooth-looking mic label means the headset has left A2DP
              for the call profile, and the music cannot be on it. */}
          {debug.routing && (
            <div className="mt-2 pt-2 border-t border-border space-y-1">
              <p className="text-muted-foreground">routing</p>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground shrink-0">probe</span>
                <span className={debug.micVerdict && debug.micVerdict !== "ok" && debug.micVerdict !== "pending"
                  ? "text-destructive font-medium" : ""}>
                  {debug.micVerdict ?? "-"}
                </span>
              </div>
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
