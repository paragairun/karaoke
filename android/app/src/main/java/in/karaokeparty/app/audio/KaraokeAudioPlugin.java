package in.karaokeparty.app.audio;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;

import java.util.concurrent.atomic.AtomicLong;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native Android playback engine for KaraokeParty.
 *
 * Owns one audible program output. Instrumental PCM, decoded guide PCM and
 * live microphone PCM are combined before the instrumental output sink writes
 * to Android media audio. The guide decoder emits silence only to retain its
 * playback clock; its samples never reach an independently audible stream.
 */
@CapacitorPlugin(name = "KaraokeAudio")
public final class KaraokeAudioPlugin extends Plugin {
    private static final String TAG = "KaraokeAudio";
    private static final long SYNC_INTERVAL_MS = 250;
    private static final long MAX_SYNC_DRIFT_MS = 1500;

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExoPlayer instrumental;
    private ExoPlayer guide;
    private String instrumentalUrl;
    private String guideUrl;
    private float instrumentalVolume = 0.45f;
    private float guideVolume = 0.30f;
    private boolean guideEnabled;
    private boolean released;

    private static final AtomicLong instrumentalAudioUnderruns = new AtomicLong();
    private static volatile int lastUnderrunBufferSize;
    private static volatile long lastUnderrunBufferSizeMs;
    private static volatile long lastUnderrunElapsedSinceFeedMs;

    public static long getInstrumentalAudioUnderruns() {
        return instrumentalAudioUnderruns.get();
    }
    public static int getLastUnderrunBufferSize() { return lastUnderrunBufferSize; }
    public static long getLastUnderrunBufferSizeMs() { return lastUnderrunBufferSizeMs; }
    public static long getLastUnderrunElapsedSinceFeedMs() { return lastUnderrunElapsedSinceFeedMs; }

    private final Runnable syncGuide = new Runnable() {
        @Override public void run() {
            if (released) return;
            // Do not seek a guide player while it is buffering. A seek during
            // BUFFERING restarts its load and can keep the vocal stem from ever
            // becoming playable on slower Bluetooth/network combinations.
            if (instrumental != null && guide != null && instrumental.isPlaying()
                    && guideEnabled && guide.getPlaybackState() == Player.STATE_READY
                    && guide.isPlaying()) {
                long master = instrumental.getCurrentPosition();
                long secondary = guide.getCurrentPosition();
                if (Math.abs(master - secondary) > MAX_SYNC_DRIFT_MS) {
                    Log.i(TAG, "Re-aligning guide decoder after large drift: " + (secondary - master) + " ms");
                    final boolean resume = instrumental.getPlayWhenReady();
                    instrumental.pause();
                    guide.pause();
                    GuidePcmMixer.reset();
                    guide.seekTo(master);
                    if (resume) {
                        guide.play();
                        instrumental.play();
                    }
                }
            }
            main.postDelayed(this, SYNC_INTERVAL_MS);
        }
    };

    private ExoPlayer createPlayer(boolean manageAudioFocus) {
        AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build();
        // Both decoders feed the same PCM program graph. The instrumental
        // processor is the only audible program output; the guide processor
        // contributes decoded PCM to its bounded queue and emits silence so
        // the guide decoder can retain its media clock without a second
        // audible stream.
        DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(getContext()) {
            @Override
            protected AudioSink buildAudioSink(
                    Context context, boolean enableFloatOutput, boolean enableAudioTrackPlaybackParams) {
                AudioProcessor processor = manageAudioFocus
                        ? new LiveMicAudioProcessor()
                        : new GuideAudioProcessor();
                return new DefaultAudioSink.Builder(context)
                        .setEnableFloatOutput(enableFloatOutput)
                        .setEnableAudioOutputPlaybackParameters(enableAudioTrackPlaybackParams)
                        .setAudioProcessors(new AudioProcessor[]{processor})
                        .build();
            }
        };
        ExoPlayer player = new ExoPlayer.Builder(getContext(), renderersFactory).build();
        player.setAudioAttributes(attributes, manageAudioFocus);
        player.setHandleAudioBecomingNoisy(true);
        if (manageAudioFocus) {
            // ExoPlayer reports actual AudioTrack starvation separately from
            // microphone-ring starvation. Keep this counter on the native side.
            player.addAnalyticsListener(new AnalyticsListener() {
                @Override
                public void onAudioUnderrun(
                        EventTime eventTime,
                        int bufferSize,
                        long bufferSizeMs,
                        long elapsedSinceLastFeedMs) {
                    instrumentalAudioUnderruns.incrementAndGet();
                    lastUnderrunBufferSize = bufferSize;
                    lastUnderrunBufferSizeMs = bufferSizeMs;
                    lastUnderrunElapsedSinceFeedMs = elapsedSinceLastFeedMs;
                }
            });
        }
        player.addListener(new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) { notifyPlaybackState(); }
            @Override public void onIsPlayingChanged(boolean isPlaying) { notifyPlaybackState(); }
            @Override public void onPlayerError(PlaybackException error) {
                Log.e(TAG, "Native playback error", error);
                JSObject event = new JSObject();
                event.put("message", error.getMessage() == null ? "Playback failed" : error.getMessage());
                notifyListeners("playbackError", event);
            }
        });
        return player;
    }

    private void ensurePlayers() {
        if (instrumental == null) instrumental = createPlayer(true);
        if (guide == null) guide = createPlayer(false);
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", true);
        result.put("engineVersion", 1);
        call.resolve(result);
    }

    @PluginMethod
    public void load(PluginCall call) {
        String backing = call.getString("instrumentalUrl");
        String vocals = call.getString("guideUrl");
        if (backing == null || backing.trim().isEmpty()) {
            call.reject("An instrumental URL is required");
            return;
        }
        main.post(() -> {
            try {
                ensurePlayers();
                instrumentalAudioUnderruns.set(0);
                lastUnderrunBufferSize = 0;
                lastUnderrunBufferSizeMs = 0;
                lastUnderrunElapsedSinceFeedMs = 0;
                LiveMicAudioMixer.resetPerformanceStats();
                instrumental.pause();
                guide.pause();
                GuidePcmMixer.setEnabled(false);
                GuidePcmMixer.reset();
                instrumentalUrl = backing;
                guideUrl = vocals;
                instrumental.setMediaItem(MediaItem.fromUri(backing));
                LiveMicAudioMixer.setMusicVolume(instrumentalVolume);
                // Keep the player-level gain at unity: music gain is applied
                // before mic mixing so the two sources remain independent.
                instrumental.setVolume(1.0f);
                instrumental.prepare();
                if (vocals != null && !vocals.trim().isEmpty()) {
                    GuidePcmMixer.setVolume(guideVolume);
                    GuidePcmMixer.setEnabled(guideEnabled);
                    guide.setMediaItem(MediaItem.fromUri(vocals));
                    guide.setVolume(1.0f);
                    guide.prepare();
                } else {
                    GuidePcmMixer.setEnabled(false);
                    guide.clearMediaItems();
                }
                JSObject result = new JSObject();
                result.put("loaded", true);
                result.put("hasGuide", vocals != null && !vocals.trim().isEmpty());
                call.resolve(result);
            } catch (Exception e) {
                Log.e(TAG, "Could not load stems", e);
                call.reject("Could not load audio: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        main.post(() -> {
            if (instrumental == null || instrumentalUrl == null) {
                call.reject("Load the instrumental before playing");
                return;
            }
            long position = instrumental.getCurrentPosition();
            instrumental.pause();
            if (guide != null) guide.pause();
            GuidePcmMixer.reset();
            if (guide != null && guideUrl != null && guideEnabled) {
                guide.seekTo(position);
                guide.play();
            }
            instrumental.play();
            main.removeCallbacks(syncGuide);
            main.post(syncGuide);
            call.resolve(status());
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        main.post(() -> {
            if (instrumental != null) instrumental.pause();
            if (guide != null) guide.pause();
            main.removeCallbacks(syncGuide);
            call.resolve(status());
        });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        long position = Math.max(0L, call.getLong("positionMs", 0L));
        main.post(() -> {
            final boolean resume = instrumental != null && instrumental.getPlayWhenReady();
            if (instrumental != null) instrumental.pause();
            if (guide != null) guide.pause();
            GuidePcmMixer.reset();
            if (instrumental != null) instrumental.seekTo(position);
            if (guide != null && guideUrl != null) {
                guide.seekTo(position);
                if (resume && guideEnabled) guide.play();
            }
            if (resume && instrumental != null) instrumental.play();
            call.resolve(status());
        });
    }

    @PluginMethod
    public void setVolumes(PluginCall call) {
        double backing = call.getDouble("instrumental", (double) instrumentalVolume);
        double vocals = call.getDouble("guide", (double) guideVolume);
        instrumentalVolume = (float) Math.max(0d, Math.min(1d, backing));
        guideVolume = (float) Math.max(0d, Math.min(1d, vocals));
        main.post(() -> {
            LiveMicAudioMixer.setMusicVolume(instrumentalVolume);
            GuidePcmMixer.setVolume(guideVolume);
            if (instrumental != null) instrumental.setVolume(1.0f);
            if (guide != null) guide.setVolume(1.0f);
            call.resolve(status());
        });
    }

    @PluginMethod
    public void setGuideEnabled(PluginCall call) {
        guideEnabled = call.getBoolean("enabled", false);
        main.post(() -> {
            final boolean resume = instrumental != null && instrumental.getPlayWhenReady();
            final long position = instrumental == null ? 0L : instrumental.getCurrentPosition();
            if (instrumental != null) instrumental.pause();
            if (guide != null) guide.pause();
            GuidePcmMixer.setEnabled(guideEnabled && guideUrl != null);
            GuidePcmMixer.setVolume(guideVolume);
            GuidePcmMixer.reset();
            if (guide != null) {
                guide.setVolume(1.0f);
                if (guideEnabled && guideUrl != null) {
                    guide.seekTo(position);
                    if (resume) guide.play();
                }
            }
            if (resume && instrumental != null) instrumental.play();
            if (resume && guideEnabled) {
                main.removeCallbacks(syncGuide);
                main.post(syncGuide);
            }
            call.resolve(status());
        });
    }

    @PluginMethod
    public void unload(PluginCall call) {
        main.post(() -> {
            main.removeCallbacks(syncGuide);
            if (instrumental != null) {
                instrumental.stop();
                instrumental.clearMediaItems();
            }
            if (guide != null) {
                guide.stop();
                guide.clearMediaItems();
            }
            instrumentalUrl = null;
            guideUrl = null;
            guideEnabled = false;
            GuidePcmMixer.setEnabled(false);
            GuidePcmMixer.reset();
            call.resolve();
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        main.post(() -> call.resolve(status()));
    }

    private JSObject status() {
        JSObject result = new JSObject();
        result.put("loaded", instrumental != null && instrumentalUrl != null);
        result.put("ready", instrumental != null && instrumental.getPlaybackState() == Player.STATE_READY);
        result.put("ended", instrumental != null && instrumental.getPlaybackState() == Player.STATE_ENDED);
        result.put("playing", instrumental != null && instrumental.isPlaying());
        result.put("positionMs", instrumental == null ? 0 : instrumental.getCurrentPosition());
        result.put("durationMs", instrumental == null || instrumental.getDuration() == C.TIME_UNSET ? 0 : instrumental.getDuration());
        result.put("bufferedPositionMs", instrumental == null ? 0 : instrumental.getBufferedPosition());
        result.put("guideEnabled", guideEnabled);
        result.put("hasGuide", guideUrl != null);
        result.put("instrumentalVolume", instrumentalVolume);
        result.put("guideVolume", guideVolume);
        result.put("outputDevices", describeOutputs());
        result.put("instrumentalAudioUnderruns", instrumentalAudioUnderruns.get());
        result.put("lastUnderrunBufferSize", lastUnderrunBufferSize);
        result.put("lastUnderrunBufferSizeMs", lastUnderrunBufferSizeMs);
        result.put("lastUnderrunElapsedSinceFeedMs", lastUnderrunElapsedSinceFeedMs);
        result.put("guideBufferedFrames", GuidePcmMixer.bufferedFrames());
        result.put("guideDroppedFrames", GuidePcmMixer.droppedFrames());
        result.put("guideUnderrunFrames", GuidePcmMixer.underrunFrames());
        return result;
    }

    private void notifyPlaybackState() {
        JSObject event = status();
        notifyListeners("playbackState", event);
    }

    private String describeOutputs() {
        try {
            AudioManager manager = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            StringBuilder value = new StringBuilder();
            for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                if (value.length() > 0) value.append(',');
                value.append(device.getType()).append(':').append(device.getProductName());
            }
            return value.toString();
        } catch (Exception e) {
            return "unavailable";
        }
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        // The player pauses with the foreground activity. The native engine
        // never leaves a hidden stream running behind a suspended WebView.
        if (instrumental != null) instrumental.pause();
        if (guide != null) guide.pause();
        GuidePcmMixer.reset();
        main.removeCallbacks(syncGuide);
    }

    @Override
    protected void handleOnDestroy() {
        released = true;
        main.removeCallbacks(syncGuide);
        if (instrumental != null) { instrumental.release(); instrumental = null; }
        if (guide != null) { guide.release(); guide = null; }
        GuidePcmMixer.setEnabled(false);
        GuidePcmMixer.reset();
        super.handleOnDestroy();
    }
}
