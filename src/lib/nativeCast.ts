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
  if (!p) {
    throw new Error('The Android Google Cast plugin is not available in this app build.');
  }
  if (!mediaUrl.startsWith('https://')) {
    throw new Error('The backing-track URL is missing or is not HTTPS.');
  }

  try {
    const result = await p.openCastPicker({ mediaUrl, title, artist });
    console.info('[cast] Native picker request accepted:', result.opened);
    return true;
  } catch (error) {
    console.error('[cast] Native Google Cast plugin rejected the picker request:', error);
    const message = error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : JSON.stringify(error);
    throw new Error(message || 'The native Google Cast plugin failed without returning an error message.');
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
