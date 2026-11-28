// Native Google Cast bridge for the Android app.
// The web app runs independently of the APK, so the native plugin is optional.
interface CastEvent {
  connected?: boolean;
  message?: string;
}
interface CastListenerHandle {
  remove(): Promise<void>;
}
interface KaraokeCastPlugin {
  openCastPicker(options: { mediaUrl: string; title: string; artist: string }): Promise<{ opened: string }>;
  addListener(
    eventName: 'castSessionStarted' | 'castError',
    listener: (event: CastEvent) => void,
  ): Promise<CastListenerHandle>;
}

let plugin: KaraokeCastPlugin | null = null;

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

/** Opens Google's Cast device chooser and queues the backing MP3 for the selected TV. */
export async function openCastPicker(mediaUrl: string, title: string, artist: string): Promise<boolean> {
  const p = await loadPlugin();
  if (!p || !mediaUrl.startsWith('https://')) return false;
  try {
    await p.openCastPicker({ mediaUrl, title, artist });
    return true;
  } catch (e) {
    console.info('[cast] Could not open Google Cast picker:', e);
    return false;
  }
}

/** Notify the page when the TV session starts so local playback does not double up. */
export async function addCastSessionListener(
  listener: (event: CastEvent) => void,
): Promise<CastListenerHandle | null> {
  const p = await loadPlugin();
  if (!p) return null;
  try {
    return await p.addListener('castSessionStarted', listener);
  } catch {
    return null;
  }
}

export async function addCastErrorListener(
  listener: (event: CastEvent) => void,
): Promise<CastListenerHandle | null> {
  const p = await loadPlugin();
  if (!p) return null;
  try {
    return await p.addListener('castError', listener);
  } catch {
    return null;
  }
}
