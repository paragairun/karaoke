import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeAudioStatus {
  loaded: boolean;
  ready: boolean;
  ended: boolean;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  bufferedPositionMs: number;
  guideEnabled: boolean;
  hasGuide: boolean;
  instrumentalVolume: number;
  guideVolume: number;
  outputDevices: string;
  instrumentalAudioUnderruns?: number;
  lastUnderrunBufferSize?: number;
  lastUnderrunBufferSizeMs?: number;
  lastUnderrunElapsedSinceFeedMs?: number;
  guideBufferedFrames?: number;
  guideDroppedFrames?: number;
  guideUnderrunFrames?: number;
}

interface KaraokeAudioPlugin {
  isAvailable(): Promise<{ available: boolean; engineVersion: number }>;
  load(options: { instrumentalUrl: string; guideUrl?: string | null }): Promise<{ loaded: boolean; hasGuide: boolean }>;
  play(): Promise<NativeAudioStatus>;
  pause(): Promise<NativeAudioStatus>;
  seek(options: { positionMs: number }): Promise<NativeAudioStatus>;
  setVolumes(options: { instrumental: number; guide: number }): Promise<NativeAudioStatus>;
  setGuideEnabled(options: { enabled: boolean }): Promise<NativeAudioStatus>;
  getStatus(): Promise<NativeAudioStatus>;
  unload(): Promise<void>;
  addListener(eventName: 'playbackState', listener: (status: NativeAudioStatus) => void): Promise<{ remove: () => Promise<void> }>;
  addListener(eventName: 'playbackError', listener: (error: { message: string }) => void): Promise<{ remove: () => Promise<void> }>;
}

let nativePlugin: KaraokeAudioPlugin | null = null;

function getPlugin(): KaraokeAudioPlugin {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('Native audio playback is available only in the Android app');
  }
  if (!nativePlugin) nativePlugin = registerPlugin<KaraokeAudioPlugin>('KaraokeAudio');
  return nativePlugin;
}

/** Native playback is mandatory for the Android app; never silently fall back to WebView audio. */
export function isNativeAudioPlatform(): boolean {
  return Capacitor.getPlatform() === 'android';
}

export async function loadNativeAudio(instrumentalUrl: string, guideUrl?: string | null) {
  if (!instrumentalUrl) throw new Error('The instrumental audio URL is missing');
  const plugin = getPlugin();
  let capability: { available: boolean; engineVersion: number };
  try {
    capability = await plugin.isAvailable();
  } catch {
    throw new Error('This KaraokeParty Android app is outdated. Install the latest test APK to use native audio playback.');
  }
  if (!capability.available || capability.engineVersion !== 1) {
    throw new Error('The installed KaraokeParty Android app does not support this audio engine. Please update the app.');
  }
  return plugin.load({ instrumentalUrl, guideUrl });
}

export async function playNativeAudio() {
  return getPlugin().play();
}

export async function pauseNativeAudio() {
  return getPlugin().pause();
}

export async function unloadNativeAudio() {
  return getPlugin().unload();
}

export async function seekNativeAudio(positionSeconds: number) {
  return getPlugin().seek({ positionMs: Math.max(0, Math.round(positionSeconds * 1000)) });
}

export async function setNativeAudioVolumes(instrumental: number, guide: number) {
  return getPlugin().setVolumes({
    instrumental: Math.max(0, Math.min(1, instrumental)),
    guide: Math.max(0, Math.min(1, guide)),
  });
}

export async function setNativeGuideEnabled(enabled: boolean) {
  return getPlugin().setGuideEnabled({ enabled });
}

export async function addNativeAudioStateListener(listener: (status: NativeAudioStatus) => void) {
  return getPlugin().addListener('playbackState', listener);
}

export async function addNativeAudioErrorListener(listener: (error: { message: string }) => void) {
  return getPlugin().addListener('playbackError', listener);
}

export async function getNativeAudioStatus() {
  return getPlugin().getStatus();
}
