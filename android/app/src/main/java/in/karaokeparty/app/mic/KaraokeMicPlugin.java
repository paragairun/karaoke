package in.karaokeparty.app.mic;

import android.Manifest;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import android.os.SystemClock;
import in.karaokeparty.app.audio.LiveMicAudioMixer;
import in.karaokeparty.app.audio.KaraokeAudioPlugin;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

// =============================================================================
// KaraokeMicPlugin.java — a microphone that does not hijack media routing
// =============================================================================
// THE PROBLEM THIS SOLVES
// -----------------------
// Chrome's getUserMedia on Android captures through the voice path. Android
// then treats input and output as a single "communication device", and the only
// Bluetooth profile that carries stereo music — A2DP — has no microphone
// channel, so it cannot be that device. The result, with a car head unit
// connected: the car switches to its hands-free CALL profile, shows a phone-call
// interface, and because no call is actually in progress, nothing plays from
// either the car or the phone. A streaming site plays fine on the same car,
// because it never opens a microphone.
//
// No web API avoids this. getUserMedia offers no way to pick the capture
// source, and the constraints that do exist (echoCancellation and friends) are
// what request the voice path in the first place. It is a real platform
// boundary, not something to out-clever from JavaScript.
//
// Native Android lets the capture source be selected explicitly. Live PA
// prefers MIC, which asks Android for its normal device-tuned microphone path
// (including OEM gain processing where available) without this plugin asking
// for communication mode or Bluetooth SCO. UNPROCESSED is retained only as a
// fallback. So media playback can stay on A2DP while this records.
//
// WHAT THIS PLUGIN IS AND IS NOT
// ------------------------------
// It owns microphone capture and scoring-frame delivery. On Android, audible
// Live PA is mixed into the instrumental ExoPlayer PCM output by
// LiveMicAudioProcessor; this avoids a second AudioTrack and playback clock.

//
// Scoring also stays in TypeScript. There is one pitch detector and one scoring
// model in this project (src/lib/vocalScoring.ts), and there will go on being
// one: a Java copy would drift from it within a month and nobody would know
// which was right. So this ships audio frames to the web layer and nothing more.
//
// THE APK IS NOT THE WEB BUNDLE
// -----------------------------
// capacitor.config.ts points server.url at the live site, so the JavaScript
// calling this plugin updates independently of the APK and is frequently NEWER
// than the native code it is talking to. The web side therefore treats this
// plugin as optional and falls back to getUserMedia when it is absent — see
// src/lib/nativeMic.ts. Nothing here may assume the two halves were shipped
// together.
// =============================================================================

@CapacitorPlugin(
    name = "KaraokeMic",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = KaraokeMicPlugin.MIC_ALIAS)
    }
)
public class KaraokeMicPlugin extends Plugin {

    public static final String MIC_ALIAS = "microphone";
    private static final String TAG = "KaraokeMic";

    /**
     * Samples per event. 512 at 16 kHz is a 32 ms hop, so about 31 events a
     * second — fine enough for pitch tracking, and roughly 42 KB/s of base64
     * over the bridge. The web side keeps a longer window of its own, so this
     * sends each sample exactly once rather than overlapping frames.
     */
    private static final int HOP_SAMPLES = 512;

    private AudioRecord recorder;
    private Thread readerThread;
    private Thread scoringProcessingThread;
    private Thread scoringDispatchThread;
    private volatile boolean scoringProcessingRunning;
    private volatile boolean scoringDispatchRunning;
    private static final int SCORING_BLOCK_POOL_SIZE = 8;
    private static final int MAX_CAPTURE_BLOCK_SAMPLES = 768; // 16 ms at 48 kHz
    // Both queues are SPSC and lock-free: capture must never wait on a queue lock.
    private final SpscQueue<ScoringBlock> scoringInputQueue =
        new SpscQueue<>(SCORING_BLOCK_POOL_SIZE);
    private final SpscQueue<ScoringBlock> freeScoringBlocks =
        new SpscQueue<>(SCORING_BLOCK_POOL_SIZE);
    private final ArrayBlockingQueue<ScoreFrame> scoringQueue = new ArrayBlockingQueue<>(8);
    private final AtomicLong droppedScoringBlocks = new AtomicLong();
    private final AtomicLong droppedScoringFrames = new AtomicLong();
    private volatile boolean running;
    /** True only when Activity pause interrupted an active scoring capture. */
    private volatile boolean resumeCaptureAfterPause;
    /** Which AudioRecord source actually opened, for the web side to report. */
    private String activeSource = "none";
    private int captureRate;

    // Live PA is mixed into the instrumental ExoPlayer output. AudioRecord
    // remains the single capture source for both scoring and audible monitoring.
    private volatile boolean livePaRunning;
    private static final float LIVE_PA_MIC_GAIN = 1.0f;

    // ─── Capability ──────────────────────────────────────────────────────────

    /**
     * Whether this build can capture natively, and how.
     *
     * The web layer calls this before anything else: an APK older than this
     * plugin simply has no implementation, in which case the call rejects and
     * the web side carries on with getUserMedia.
     */
    /** Minimal bridge diagnostic: proves this exact native plugin is installed and callable. */
    @PluginMethod
    public void ping(PluginCall call) {
        final long startedAt = SystemClock.elapsedRealtime();
        Log.i(TAG, "ping entered");
        notifyProbeTrace("ping-entered", startedAt, "Native KaraokeMic.ping() reached Java.");
        final JSObject result = new JSObject();
        result.put("pong", true);
        result.put("plugin", "KaraokeMic");
        result.put("version", 1);
        notifyProbeTrace("ping-completed", startedAt, "Native plugin ping completed.");
        call.resolve(result);
    }

    /**
     * Read-only environment snapshot. This deliberately does not open AudioRecord,
     * change audio routing, request permission, or start capture.
     */
    @PluginMethod
    public void diagnostics(PluginCall call) {
        final long startedAt = SystemClock.elapsedRealtime();
        try {
            final JSObject result = new JSObject();
            final android.content.Context context = getContext();
            final AudioManager am = (AudioManager) context.getSystemService(android.content.Context.AUDIO_SERVICE);
            final android.content.pm.PackageInfo packageInfo =
                context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            result.put("pluginClass", getClass().getName());
            result.put("activityPluginRegistration", in.karaokeparty.app.MainActivity.micPluginRegistration);
            result.put("activityBridgeLifecycle", in.karaokeparty.app.MainActivity.bridgeLifecycle);
            result.put("activityOsMicPermission", in.karaokeparty.app.MainActivity.osMicPermission);
            result.put("webMicPermissionRequests", in.karaokeparty.app.MainActivity.webMicPermissionRequests);
            result.put("lastWebMicPermissionResources", in.karaokeparty.app.MainActivity.lastWebMicPermissionResources);
            result.put("lastWebMicPermissionDecision", in.karaokeparty.app.MainActivity.lastWebMicPermissionDecision);
            result.put("packageName", context.getPackageName());
            result.put("versionName", packageInfo.versionName == null ? "unknown" : packageInfo.versionName);
            result.put("versionCode", packageInfo.versionCode);
            result.put("manufacturer", android.os.Build.MANUFACTURER);
            result.put("model", android.os.Build.MODEL);
            result.put("device", android.os.Build.DEVICE);
            result.put("androidRelease", android.os.Build.VERSION.RELEASE);
            result.put("sdkInt", android.os.Build.VERSION.SDK_INT);
            result.put("buildFingerprint", android.os.Build.FINGERPRINT);
            result.put("recordAudioGranted",
                androidx.core.content.ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED);
            result.put("pluginPermissionState", String.valueOf(getPermissionState(MIC_ALIAS)));
            result.put("captureRunning", running);
            result.put("activeAudioSource", activeSource);
            result.put("captureRate", captureRate);
            result.put("livePA", livePAStatus(livePaRunning));
            result.put("readerThreadAlive", readerThread != null && readerThread.isAlive());
            result.put("readerThreadName", readerThread == null ? "none" : readerThread.getName());
            result.put("audioRecordPresent", recorder != null);
            result.put("audioRecordState", recorder == null ? "none" : recorder.getState());
            result.put("audioRecordRecordingState", recorder == null ? "none" : recorder.getRecordingState());
            result.put("audioManagerPresent", am != null);
            if (am != null) {
                result.put("audioMode", am.getMode());
                result.put("microphoneMute", am.isMicrophoneMute());
                result.put("musicActive", am.isMusicActive());
                result.put("speakerphoneOn", am.isSpeakerphoneOn());
                result.put("bluetoothScoOn", am.isBluetoothScoOn());
                result.put("unprocessedSupported", unprocessedSupported());
                final StringBuilder inputs = new StringBuilder();
                for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                    if (inputs.length() > 0) inputs.append(" | ");
                    inputs.append("id=").append(device.getId())
                        .append(",type=").append(device.getType())
                        .append(",source=").append(device.isSource())
                        .append(",sink=").append(device.isSink())
                        .append(",name=").append(device.getProductName());
                }
                final StringBuilder outputs = new StringBuilder();
                for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    if (outputs.length() > 0) outputs.append(" | ");
                    outputs.append("id=").append(device.getId())
                        .append(",type=").append(device.getType())
                        .append(",source=").append(device.isSource())
                        .append(",sink=").append(device.isSink())
                        .append(",name=").append(device.getProductName());
                }
                result.put("inputDevices", inputs.length() == 0 ? "none" : inputs.toString());
                result.put("outputDevices", outputs.length() == 0 ? "none" : outputs.toString());
                result.put("audioManagerInputs", describeInputs());
            }
            result.put("minBuffer16k", AudioRecord.getMinBufferSize(
                MicFrames.TARGET_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT));
            result.put("minBuffer48k", AudioRecord.getMinBufferSize(
                MicFrames.FALLBACK_CAPTURE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT));
            // Plugin methods run on CapacitorPlugins, not Android's main thread.
            // WebView access here throws a Looper affinity exception; omit the
            // URL rather than touching the WebView from the plugin thread.
            result.put("webViewUrl", "not queried (WebView main-thread only)");
            result.put("elapsedMs", SystemClock.elapsedRealtime() - startedAt);
            notifyProbeTrace("diagnostics-completed", startedAt, "Read-only Android runtime inventory returned.");
            call.resolve(result);
        } catch (Exception error) {
            Log.e(TAG, "Native diagnostics failed", error);
            notifyProbeTrace("diagnostics-failed", startedAt, error.getClass().getSimpleName() + ": " + error.getMessage());
            call.reject("Native diagnostics failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        final long startedAt = SystemClock.elapsedRealtime();
        Log.i(TAG, "isAvailable entered");
        notifyProbeTrace("entered", startedAt, "Java KaraokeMic.isAvailable() entered.");
        try {
            final JSObject result = new JSObject();
            result.put("available", true);
            result.put("sampleRate", MicFrames.TARGET_SAMPLE_RATE);
            result.put("hopSamples", HOP_SAMPLES);
            result.put("unprocessedSupported", unprocessedSupported());
            result.put("hasPermission", getPermissionState(MIC_ALIAS).toString());
            result.put("hasUsableMic", hasUsableMic());
            result.put("inputs", describeInputs());
            final long elapsed = SystemClock.elapsedRealtime() - startedAt;
            Log.i(TAG, "isAvailable completed in " + elapsed + "ms");
            notifyProbeTrace("completed", startedAt, "Native capability checks completed in " + elapsed + "ms.");
            call.resolve(result);
        } catch (Exception error) {
            final long elapsed = SystemClock.elapsedRealtime() - startedAt;
            Log.e(TAG, "isAvailable failed after " + elapsed + "ms", error);
            notifyProbeTrace("failed", startedAt, error.getClass().getSimpleName() + ": " + error.getMessage());
            call.reject("Native microphone availability check failed: " + error.getMessage(), error);
        }
    }

    private void notifyProbeTrace(String phase, long startedAt, String detail) {
        final JSObject trace = new JSObject();
        trace.put("phase", phase);
        trace.put("elapsedMs", SystemClock.elapsedRealtime() - startedAt);
        trace.put("detail", detail);
        notifyListeners("probeTrace", trace);
    }

    /**
     * Whether any input device can actually hear the room.
     *
     * This exists because of Android TV. AudioRecord initialises perfectly
     * happily on a TV and then returns silence forever, because the only
     * input present is REMOTE_SUBMIX — a loopback of the TV's own output, not
     * a microphone. BUILTIN_MIC can even appear in the audio policy config
     * while being unavailable in practice, and remote-control microphones are
     * generally reserved for the Assistant rather than exposed to apps.
     *
     * A successful AudioRecord init does not establish that anything is being
     * heard, so the device list is checked instead, and the app can say "no
     * microphone here" rather than scoring zero for a song and leaving the
     * singer to guess why.
     *
     * Written as an exclusion list rather than an allow list: new microphone
     * types keep being added (BLE headsets, and so on), and the handful of
     * inputs that are definitely NOT a microphone is the stable half.
     */
    private boolean hasUsableMic() {
        try {
            final AudioManager am = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (am == null) return false;

            for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                switch (device.getType()) {
                    case AudioDeviceInfo.TYPE_REMOTE_SUBMIX:  // a loopback of our own output
                    case AudioDeviceInfo.TYPE_TELEPHONY:
                    case AudioDeviceInfo.TYPE_FM_TUNER:
                        continue;
                    default:
                        return true;
                }
            }
            return false;
        } catch (Exception e) {
            // Unknown rather than absent: let the capture attempt decide.
            Log.w(TAG, "Could not enumerate input devices", e);
            return true;
        }
    }

    /** Input device types present, for the debug panel. */
    private String describeInputs() {
        try {
            final AudioManager am = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (am == null) return "unknown";

            final StringBuilder sb = new StringBuilder();
            for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                if (sb.length() > 0) sb.append(",");
                sb.append(device.getType());
            }
            return sb.length() == 0 ? "none" : sb.toString();
        } catch (Exception e) {
            return "unknown";
        }
    }

    /**
     * Whether the device advertises a genuinely unprocessed capture path.
     *
     * Android documents UNPROCESSED as falling back to DEFAULT behaviour when
     * a device has no such tuning, so opening it always succeeds — this
     * property is the only way to know whether it means anything. Reported for
     * diagnostics; capture is attempted either way, since even the fallback
     * does not request the voice path.
     */
    private boolean unprocessedSupported() {
        try {
            final AudioManager am = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (am == null) return false;
            return "true".equalsIgnoreCase(am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED));
        } catch (Exception e) {
            Log.w(TAG, "Could not read UNPROCESSED support", e);
            return false;
        }
    }

    // ─── Start / stop ────────────────────────────────────────────────────────

    @PluginMethod
    public void start(PluginCall call) {
        final long startedAt = SystemClock.elapsedRealtime();
        Log.i(TAG, "start requested; permission=" + getPermissionState(MIC_ALIAS));
        notifyProbeTrace("start-requested", startedAt, "Native capture start() entered.");
        if (getPermissionState(MIC_ALIAS) != com.getcapacitor.PermissionState.GRANTED) {
            // MainActivity asks for RECORD_AUDIO at launch, so this is the
            // unusual path: permission revoked from Settings mid-session.
            bridge.saveCall(call);
            requestPermissionForAlias(MIC_ALIAS, call, "permissionCallback");
            return;
        }
        beginCapture(call);
    }

    @PermissionCallback
    private void permissionCallback(PluginCall call) {
        if (getPermissionState(MIC_ALIAS) == com.getcapacitor.PermissionState.GRANTED) {
            beginCapture(call);
        } else {
            call.reject("Microphone permission denied");
        }
    }

    private synchronized void beginCapture(PluginCall call) {
        final long startedAt = SystemClock.elapsedRealtime();
        notifyProbeTrace("begin-capture", startedAt, "beginCapture entered; checking input and recorder.");
        if (running) {
            // Idempotent: the page may start a second song without stopping
            // the first cleanly, and a second AudioRecord on the same device
            // is how you end up recording silence.
            if (call != null) call.resolve(describeCapture());
            return;
        }

        if (!hasUsableMic()) {
            // Android TV with no accessible microphone. Opening AudioRecord
            // anyway would succeed and deliver silence, which reads to the
            // singer as "scoring is broken".
            if (call != null) call.reject("This device has no microphone the app can use");
            else notifyProbeTrace("capture-resume-failed", startedAt, "No usable microphone was available after Activity resume.");
            return;
        }

        try {
            notifyProbeTrace("audio-record-opening", startedAt, "Trying AudioRecord sources and supported sample rates.");
            recorder = openRecorder();
            notifyProbeTrace("audio-record-opened", startedAt, "openRecorder returned " + (recorder == null ? "null" : "state=" + recorder.getState()) + "; source=" + activeSource + "; rate=" + captureRate);
        } catch (Exception e) {
            Log.e(TAG, "Could not open the microphone", e);
            if (call != null) call.reject("Could not open the microphone: " + e.getMessage());
            else notifyProbeTrace("capture-resume-failed", startedAt, "Could not reopen microphone after Activity resume: " + e.getMessage());
            return;
        }

        if (recorder == null || recorder.getState() != AudioRecord.STATE_INITIALIZED) {
            releaseRecorder();
            if (call != null) call.reject("The microphone could not be initialised");
            else notifyProbeTrace("capture-resume-failed", startedAt, "AudioRecord was not initialized after Activity resume.");
            return;
        }

        running = true;
        try {
            recorder.startRecording();
            notifyProbeTrace("recording-started", startedAt, "AudioRecord.startRecording() returned; recordingState=" + recorder.getRecordingState());
        } catch (Exception e) {
            running = false;
            releaseRecorder();
            Log.e(TAG, "startRecording failed", e);
            if (call != null) call.reject("The microphone could not be started: " + e.getMessage());
            else notifyProbeTrace("capture-resume-failed", startedAt, "AudioRecord could not restart after Activity resume: " + e.getMessage());
            return;
        }

        scoringQueue.clear();
        scoringInputQueue.clear();
        freeScoringBlocks.clear();
        for (int i = 0; i < SCORING_BLOCK_POOL_SIZE; i++) {
            freeScoringBlocks.offer(new ScoringBlock(MAX_CAPTURE_BLOCK_SAMPLES));
        }
        droppedScoringBlocks.set(0);
        droppedScoringFrames.set(0);

        // Scoring has its own lower-priority worker. Capture only copies each
        // bounded block into a preallocated pool and never runs the FIR or JS bridge.
        scoringProcessingRunning = true;
        scoringProcessingThread = new Thread(this::processScoringBlocks, "KaraokeScoreProcess");
        scoringProcessingThread.setPriority(Thread.NORM_PRIORITY);
        scoringProcessingThread.start();

        scoringDispatchRunning = true;
        scoringDispatchThread = new Thread(this::dispatchScoringFrames, "KaraokeScoreBridge");
        scoringDispatchThread.setPriority(Thread.NORM_PRIORITY);
        scoringDispatchThread.start();

        readerThread = new Thread(this::readLoop, "KaraokeMicReader");
        // This real-time thread only reads, feeds Live PA and copies raw blocks
        // into the lock-free scoring queue. Filtering, framing, Base64 encoding
        // and Capacitor bridge delivery happen on lower-priority workers.
        readerThread.setPriority(Thread.MAX_PRIORITY);
        readerThread.start();
        notifyProbeTrace("reader-thread-started", startedAt, "KaraokeMicReader thread started.");

        Log.i(TAG, "Capture started: source=" + activeSource + " rate=" + captureRate);
        if (call != null) call.resolve(describeCapture());
        notifyProbeTrace("capture-started", startedAt, "Native microphone capture is running.");
    }

    private JSObject describeCapture() {
        final JSObject result = new JSObject();
        result.put("source", activeSource);
        result.put("captureRate", captureRate);
        result.put("sampleRate", MicFrames.TARGET_SAMPLE_RATE);
        result.put("hopSamples", HOP_SAMPLES);
        return result;
    }

    @PluginMethod
    public void startLivePA(PluginCall call) {
        synchronized (this) {
            if (!running || recorder == null) {
                call.reject("Start microphone scoring before enabling Live PA");
                return;
            }
            livePaRunning = true;
            LiveMicAudioMixer.setVolume(LIVE_PA_MIC_GAIN);
            LiveMicAudioMixer.setEnabled(true);
            Log.i(TAG, "Live PA enabled in shared ExoPlayer output mixer; captureRate=" + captureRate);
            call.resolve(livePAStatus(true));
        }
    }

    @PluginMethod
    public void stopLivePA(PluginCall call) {
        stopLivePAInternal();
        call.resolve(livePAStatus(false));
    }

    @PluginMethod
    public void setLivePAVolume(PluginCall call) {
        // Kept for compatibility with older web bundles; Live PA mic gain is fixed at 100%.
        LiveMicAudioMixer.setVolume(LIVE_PA_MIC_GAIN);
        final JSObject result = new JSObject();
        result.put("volume", LIVE_PA_MIC_GAIN);
        call.resolve(result);
    }

    @PluginMethod
    public void getLivePAStatus(PluginCall call) {
        call.resolve(livePAStatus(livePaRunning));
    }

    /** True when Android currently exposes a Bluetooth media output device. */
    @PluginMethod
    public void isBluetoothSpeakerConnected(PluginCall call) {
        boolean connected = false;
        try {
            final AudioManager manager = (AudioManager) getContext()
                .getSystemService(android.content.Context.AUDIO_SERVICE);
            if (manager != null) {
                for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    final int type = device.getType();
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                            || (android.os.Build.VERSION.SDK_INT >= 31
                                && (type == AudioDeviceInfo.TYPE_BLE_SPEAKER
                                    || type == AudioDeviceInfo.TYPE_BLE_HEADSET))) {
                        connected = true;
                        break;
                    }
                }
            }
        } catch (Exception error) {
            Log.w(TAG, "Could not inspect Bluetooth media outputs", error);
        }
        final JSObject result = new JSObject();
        result.put("connected", connected);
        call.resolve(result);
    }

    private JSObject livePAStatus(boolean enabled) {
        final JSObject result = new JSObject();
        result.put("enabled", enabled && livePaRunning && LiveMicAudioMixer.isEnabled());
        result.put("sampleRate", captureRate);
        result.put("bufferedSamples", LiveMicAudioMixer.bufferedSamples());
        result.put("mixedFrames", LiveMicAudioMixer.mixedSamples());
        result.put("droppedSamples", LiveMicAudioMixer.droppedSamples());
        result.put("droppedScoringBlocks", droppedScoringBlocks.get());
        result.put("droppedScoringFrames", droppedScoringFrames.get());
        result.put("mixerUnderrunSamples", LiveMicAudioMixer.underrunSamples());
        result.put("bufferedMs", LiveMicAudioMixer.bufferedSamples() * 1000.0 / 48000.0);
        result.put("processorCallbacks", LiveMicAudioMixer.processorCallbacks());
        final long callbacks = LiveMicAudioMixer.processorCallbacks();
        result.put("processorAverageNanos", callbacks == 0 ? 0
            : LiveMicAudioMixer.processorTotalNanos() / callbacks);
        result.put("processorMaxNanos", LiveMicAudioMixer.processorMaxNanos());
        result.put("processorOverBudgetCallbacks", LiveMicAudioMixer.processorOverBudgetCallbacks());
        result.put("lastOutputRate", LiveMicAudioMixer.lastOutputRate());
        result.put("lastOutputFrames", LiveMicAudioMixer.lastOutputFrames());
        result.put("audioTrackUnderruns", KaraokeAudioPlugin.getInstrumentalAudioUnderruns());
        result.put("lastAudioTrackUnderrunBufferBytes", KaraokeAudioPlugin.getLastUnderrunBufferSize());
        result.put("lastAudioTrackUnderrunBufferMs", KaraokeAudioPlugin.getLastUnderrunBufferSizeMs());
        result.put("lastAudioTrackUnderrunElapsedSinceFeedMs",
            KaraokeAudioPlugin.getLastUnderrunElapsedSinceFeedMs());

        // ExoPlayer owns the actual AudioTrack route. AudioManager.getDevices()
        // only tells us which outputs are available, not which one is selected.
        AudioDeviceInfo availableBluetooth = null;
        try {
            AudioManager manager = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (manager != null) {
                for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    int type = device.getType();
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                            || (android.os.Build.VERSION.SDK_INT >= 31
                                && (type == AudioDeviceInfo.TYPE_BLE_SPEAKER
                                    || type == AudioDeviceInfo.TYPE_BLE_HEADSET))) {
                        availableBluetooth = device;
                        break;
                    }
                }
            }
        } catch (Exception error) {
            Log.w(TAG, "Could not inspect available Bluetooth outputs", error);
        }
        result.put("availableBluetoothDeviceType", availableBluetooth == null ? -1 : availableBluetooth.getType());
        result.put("availableBluetoothDeviceName", availableBluetooth == null ? "" : availableBluetooth.getProductName().toString());
        return result;
    }

    /** Called only by the capture thread; never waits for speaker I/O. */
    private void enqueueLivePA(short[] samples, int count) {
        if (!livePaRunning || count <= 0) return;
        LiveMicAudioMixer.offer(samples, count, captureRate);
    }

    /** Called only by the capture thread; never waits for speaker I/O. */
    private void stopLivePAInternal() {
        livePaRunning = false;
        LiveMicAudioMixer.setEnabled(false);
        Log.i(TAG, "Live PA disabled in shared ExoPlayer output mixer");
    }

    @PluginMethod
    public void stop(PluginCall call) {
        // An explicit user stop while backgrounded must cancel pending resume.
        resumeCaptureAfterPause = false;
        stopCapture();
        call.resolve();
    }

    private synchronized void stopCapture() {
        stopLivePAInternal();
        running = false;

        final Thread thread = readerThread;
        readerThread = null;
        if (thread != null) {
            try {
                // The read loop blocks in AudioRecord.read for at most one
                // buffer, so this returns promptly. Joining rather than
                // abandoning it is what guarantees the thread is not still
                // touching the recorder when it is released below.
                thread.join(500);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        // Drain the bounded scoring-input queue after capture stops, then
        // stop the bridge worker only after scoring has finished producing frames.
        scoringProcessingRunning = false;
        final Thread processingThread = scoringProcessingThread;
        scoringProcessingThread = null;
        if (processingThread != null) {
            processingThread.interrupt();
            try { processingThread.join(1500); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }

        scoringDispatchRunning = false;
        final Thread scoreThread = scoringDispatchThread;
        scoringDispatchThread = null;
        if (scoreThread != null) {
            scoreThread.interrupt();
            try { scoreThread.join(1000); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }

        if (recorder != null) {
            try {
                if (recorder.getState() == AudioRecord.STATE_INITIALIZED) recorder.stop();
            } catch (Exception e) {
                Log.w(TAG, "stop() threw; releasing anyway", e);
            }
            releaseRecorder();
        }
        activeSource = "none";
        Log.i(TAG, "Capture stopped");
    }

    private void releaseRecorder() {
        if (recorder == null) return;
        try {
            recorder.release();
        } catch (Exception e) {
            Log.w(TAG, "release() threw", e);
        }
        recorder = null;
    }

    /** Capture stops with the app; a mic left open is a privacy problem. */
    @Override
    protected void handleOnDestroy() {
        resumeCaptureAfterPause = false;
        stopCapture();
        super.handleOnDestroy();
    }

    @Override
    protected void handleOnPause() {
        // Remember intent before releasing AudioRecord. An explicit JS stop()
        // while backgrounded clears this flag, so resume never resurrects a
        // session the singer deliberately stopped.
        resumeCaptureAfterPause = resumeCaptureAfterPause || running;
        if (resumeCaptureAfterPause) {
            notifyProbeTrace("capture-paused", SystemClock.elapsedRealtime(),
                "Activity paused; releasing AudioRecord and will restore capture on resume.");
        }
        stopCapture();
        super.handleOnPause();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (!resumeCaptureAfterPause) return;

        resumeCaptureAfterPause = false;
        final long startedAt = SystemClock.elapsedRealtime();
        notifyProbeTrace("capture-resuming", startedAt,
            "Activity resumed; reopening AudioRecord for the interrupted capture.");
        // beginCapture is synchronized and handles an already-running recorder
        // idempotently. A null PluginCall means lifecycle recovery; failures are
        // reported as events rather than being silently discarded.
        try {
            beginCapture(null);
        } catch (Exception error) {
            Log.e(TAG, "Unexpected error while restoring microphone after Activity resume", error);
            notifyProbeTrace("capture-resume-failed", startedAt,
                "Unexpected microphone resume failure: " + error.getMessage());
        }
    }

    // ─── The capture itself ──────────────────────────────────────────────────

    /**
     * Opens at 48 kHz first to preserve full-bandwidth microphone audio for
     * Live PA. The independent scoring branch filters and decimates that signal
     * to 16 kHz. 16 kHz capture is retained only as a device compatibility
     * fallback; its PA branch necessarily has reduced bandwidth.
     */
    private AudioRecord openRecorder() {
        for (int rate : new int[]{ MicFrames.FALLBACK_CAPTURE_RATE, MicFrames.TARGET_SAMPLE_RATE }) {
            final int minBuffer = AudioRecord.getMinBufferSize(
                rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuffer == AudioRecord.ERROR || minBuffer == AudioRecord.ERROR_BAD_VALUE) continue;

            // Four times the minimum: enough that a scheduling hiccup does not
            // overrun the buffer, small enough not to add audible latency.
            final int bufferBytes = minBuffer * 4;

            // Prefer MIC so Android's device-default capture tuning (including
            // manufacturer gain processing where available) is used for live PA.
            // UNPROCESSED remains a fallback for devices where MIC cannot open.
            for (int source : new int[]{ MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.UNPROCESSED }) {
                try {
                    final AudioRecord candidate = new AudioRecord.Builder()
                        .setAudioSource(source)
                        .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(rate)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .build())
                        .setBufferSizeInBytes(bufferBytes)
                        .build();

                    if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                        captureRate = candidate.getSampleRate();
                        if (captureRate != MicFrames.FALLBACK_CAPTURE_RATE && captureRate != MicFrames.TARGET_SAMPLE_RATE) {
                            Log.w(TAG, "Device returned unsupported capture rate " + captureRate + " Hz");
                            candidate.release();
                            continue;
                        }
                        activeSource = source == MediaRecorder.AudioSource.UNPROCESSED ? "unprocessed-fallback" : "mic";
                        return candidate;
                    }
                    candidate.release();
                } catch (Exception e) {
                    Log.w(TAG, "Source " + source + " at " + rate + " Hz unavailable", e);
                }
            }
        }
        return null;
    }

    /**
     * Reads, decimates and emits. Runs on its own thread for the whole song.
     *
     * NOTE ON WHAT IS DELIBERATELY ABSENT: nothing in here touches
     * AudioManager.setMode, startBluetoothSco, setCommunicationDevice or
     * setSpeakerphoneOn. Those are what move a Bluetooth device onto the call
     * profile, and this plugin exists precisely so that nothing does.
     */
    private void readLoop() {
        // This is the only high-priority capture thread. It reads microphone
        // PCM, feeds Live PA, and copies raw blocks to a bounded scoring pool.
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO);
        final short[] input = new short[
            (HOP_SAMPLES / 2) * Math.max(1, captureRate / MicFrames.TARGET_SAMPLE_RATE)];
        boolean firstReadLogged = false;

        while (running) {
            final int read = recorder.read(input, 0, input.length);
            if (read <= 0) {
                if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_DEAD_OBJECT) {
                    Log.w(TAG, "Read failed (" + read + "); ending capture");
                    notifyProbeTrace("audio-read-failed", SystemClock.elapsedRealtime(),
                        "AudioRecord.read returned " + read);
                    break;
                }
                continue;
            }
            if (!firstReadLogged) {
                firstReadLogged = true;
                notifyProbeTrace("first-audio-read", SystemClock.elapsedRealtime(),
                    "AudioRecord delivered first " + read + " samples.");
            }

            // Full-rate PA delivery is the capture thread's primary consumer.
            enqueueLivePA(input, read);
            // Scoring receives a copy from a fixed pool. If scoring falls
            // behind, this block is dropped rather than delaying live audio.
            enqueueScoringBlock(input, read);
        }

        Log.i(TAG, "Reader thread finished");
        notifyProbeTrace("reader-thread-finished", SystemClock.elapsedRealtime(),
            "AudioRecord reader thread exited.");
    }

    private void enqueueScoringBlock(short[] samples, int count) {
        final ScoringBlock block = freeScoringBlocks.poll();
        if (block == null) {
            droppedScoringBlocks.incrementAndGet();
            return;
        }
        block.count = Math.min(count, block.samples.length);
        System.arraycopy(samples, 0, block.samples, 0, block.count);
        if (!scoringInputQueue.offer(block)) {
            // With an eight-block pool and an eight-slot input queue this is
            // unreachable unless queue ownership/invariants are broken. Do
            // not put the block into the reverse SPSC queue from a second producer.
            droppedScoringBlocks.incrementAndGet();
            Log.e(TAG, "Scoring SPSC queue invariant violated; block discarded");
        }
    }

    /** Lower-priority signal-processing worker; it never participates in Live PA. */
    private void processScoringBlocks() {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_DEFAULT);
        final int decimateBy = captureRate / MicFrames.TARGET_SAMPLE_RATE;
        final MicFrames.Decimator decimator = decimateBy > 1
            ? new MicFrames.Decimator(decimateBy, 31)
            : null;
        final short[] decimated = new short[
            decimator != null ? decimator.maxOutput(MAX_CAPTURE_BLOCK_SAMPLES)
                : MAX_CAPTURE_BLOCK_SAMPLES];
        final short[] hop = new short[HOP_SAMPLES];

        int hopFill = 0;
        long sequence = 0;
        while (scoringProcessingRunning || !scoringInputQueue.isEmpty()) {
            final ScoringBlock block;
            block = scoringInputQueue.poll();
            if (block == null) {
                try { Thread.sleep(1); }
                catch (InterruptedException interrupted) {
                    // Re-check queue and running state; capture never waits here.
                }
                continue;
            }

            try {
                final double blockRms = MicFrames.rms(block.samples, block.count);
                final int count = decimator != null
                    ? decimator.process(block.samples, block.count, decimated)
                    : copyInto(block.samples, block.count, decimated);

                for (int i = 0; i < count; i++) {
                    hop[hopFill++] = decimated[i];
                    if (hopFill == HOP_SAMPLES) {
                        emitFrame(hop, HOP_SAMPLES, blockRms, sequence++);
                        hopFill = 0;
                    }
                }
            } finally {
                freeScoringBlocks.offer(block);
            }
        }

        Log.i(TAG, "Scoring processor finished after " + sequence + " frames");
    }

    private static final class ScoringBlock {
        final short[] samples;
        int count;
        ScoringBlock(int capacity) { samples = new short[capacity]; }
    }

    /** Minimal bounded single-producer/single-consumer queue; offer/poll never lock. */
    private static final class SpscQueue<T> {
        private final Object[] items;
        private final int capacity;
        private final AtomicLong readSequence = new AtomicLong();
        private final AtomicLong writeSequence = new AtomicLong();

        SpscQueue(int capacity) {
            this.capacity = capacity;
            this.items = new Object[capacity];
        }

        boolean offer(T value) {
            final long write = writeSequence.get();
            final long read = readSequence.get();
            if (write - read >= capacity) return false;
            items[(int) (write % capacity)] = value;
            writeSequence.lazySet(write + 1);
            return true;
        }

        @SuppressWarnings("unchecked")
        T poll() {
            final long read = readSequence.get();
            if (read >= writeSequence.get()) return null;
            final int index = (int) (read % capacity);
            final T value = (T) items[index];
            items[index] = null;
            readSequence.lazySet(read + 1);
            return value;
        }

        boolean isEmpty() {
            return readSequence.get() >= writeSequence.get();
        }

        void clear() {
            while (poll() != null) { /* drain before the next session */ }
            readSequence.set(0);
            writeSequence.set(0);
        }
    }

    private static int copyInto(short[] src, int count, short[] dest) {
        System.arraycopy(src, 0, dest, 0, count);
        return count;
    }

    private static final class ScoreFrame {
        final short[] samples;
        final double rms;
        final long sequence;
        ScoreFrame(short[] samples, double rms, long sequence) {
            this.samples = samples;
            this.rms = rms;
            this.sequence = sequence;
        }
    }

    /** Scoring-worker handoff: bounded, non-blocking and independent of the capture thread. */
    private void emitFrame(short[] samples, int count, double rms, long sequence) {
        final short[] ownedSamples = new short[count];
        System.arraycopy(samples, 0, ownedSamples, 0, count);
        final ScoreFrame frame = new ScoreFrame(ownedSamples, rms, sequence);
        if (!scoringQueue.offer(frame)) {
            // Scoring may lose an old frame under sustained bridge overload, but
            // Live PA capture must never wait for score delivery.
            if (scoringQueue.poll() != null) droppedScoringFrames.incrementAndGet();
            if (!scoringQueue.offer(frame)) droppedScoringFrames.incrementAndGet();
        }
    }

    /** Lower-priority worker owns all encoding and Capacitor event delivery. */
    private void dispatchScoringFrames() {
        while (scoringDispatchRunning || !scoringQueue.isEmpty()) {
            try {
                final ScoreFrame frame = scoringQueue.poll(100, TimeUnit.MILLISECONDS);
                if (frame == null) continue;
                final JSObject event = new JSObject();
                event.put("pcm", MicFrames.encodeBase64LE(frame.samples, frame.samples.length));
                event.put("rms", frame.rms);
                event.put("seq", frame.sequence);
                event.put("sampleRate", MicFrames.TARGET_SAMPLE_RATE);
                if (frame.sequence == 0) notifyProbeTrace("first-pcm-frame-emitted", SystemClock.elapsedRealtime(), "First PCM frame emitted to Capacitor listeners.");
                notifyListeners("frame", event);
            } catch (InterruptedException interrupted) {
                // Re-check running/queue state without poisoning the worker interrupt flag.
            } catch (Exception error) {
                Log.w(TAG, "Scoring frame dispatch failed", error);
            }
        }
    }
}
