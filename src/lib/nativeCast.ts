// =============================================================================
// nativeCast.ts — sending the screen to a TV
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHAT THIS IS, HONESTLY
// ----------------------
// A shortcut to the system cast picker. It does NOT start mirroring, because
// no third-party app can: Android exposes no API for one app to begin
// mirroring the display, and that is a deliberate security boundary — an app
// able to do it silently could read every other app on the device.
//
// So the button saves someone hunting through Quick Settings for a tile they
// may not know exists. That is a small thing, and worth not overstating in the
// UI: the label says where it takes you rather than promising to cast.
//
// WHAT MIRRORING MEANS FOR SCORING
// --------------------------------
// Mirroring sends audio to the TV along with the picture, which puts the TV's
// output delay between the player's clock and what the singer hears — the same
// problem a Bluetooth speaker causes, usually larger. lib/latencyCalibration.ts
// measures it and offsets the melody contour, so scoring survives it. The
// microphone stays on the phone, in the singer's hand, which is where it needs
// to be anyway.
// =============================================================================

interface KaraokeCastPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  openCastPicker(): Promise<{ opened: string }>;
}

let plugin: KaraokeCastPlugin | null = null;
let probed: boolean | undefined;

async function loadPlugin(): Promise<KaraokeCastPlugin | null> {
  if (plugin) return plugin;
  try {
    const { registerPlugin, Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return null;
    plugin = registerPlugin<KaraokeCastPlugin>('KaraokeCast');
    return plugin;
  } catch {
    return null;
  }
}

/**
 * Whether a cast button is worth showing.
 *
 * False on the web, and on an APK older than this plugin — the web bundle
 * ships independently of the APK and is usually ahead of it, so a missing
 * native implementation is an ordinary outcome, not an error.
 */
export async function canOpenCastPicker(): Promise<boolean> {
  if (probed !== undefined) return probed;

  const p = await loadPlugin();
  if (!p) { probed = false; return false; }

  try {
    const info = await p.isAvailable();
    probed = !!info?.available;
  } catch {
    probed = false;
  }
  return probed;
}

/**
 * Opens the system cast picker.
 *
 * Returns false when it could not be opened — the plugin is missing, or the
 * device genuinely has no casting settings. The caller should say so rather
 * than leaving a button that appears to do nothing.
 */
export async function openCastPicker(): Promise<boolean> {
  const p = await loadPlugin();
  if (!p) return false;

  try {
    await p.openCastPicker();
    return true;
  } catch (e) {
    console.info('[cast] Could not open the cast picker:', e);
    return false;
  }
}

/** Test seam: forgets the cached capability probe. */
export function __resetCastForTest(): void {
  plugin = null;
  probed = undefined;
}
