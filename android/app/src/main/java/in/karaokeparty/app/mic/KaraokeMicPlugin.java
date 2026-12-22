package in.karaokeparty.app.mic;

import android.Manifest;
import android.media.AudioDeviceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.util.Log;
import android.os.SystemClock;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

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
// Native Android has no such limitation. AudioRecord lets the source be named
// outright, and UNPROCESSED is documented as "tuned for unprocessed (raw) sound
// if available" — no echo canceller, no automatic gain, and crucially no
// request for the voice path. Audio mode is a separate, explicit concern:
// MODE_IN_COMMUNICATION is something an app has to ASK for, and this plugin
// never does. So media playback stays on A2DP while this records.
//
// WHAT THIS PLUGIN IS AND IS NOT
// ------------------------------
// It is the microphone, and only the microphone. Playback stays exactly where
// it is — the <audio> element in the WebView — because that is already a plain
// media stream that Android routes to A2DP correctly. Moving playback in here
// would mean reimplementing seeking, the vocals crossfade and the lyrics clock
// in Java for no gain.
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
    private volatile boolean running;
    /** True only when Activity pause interrupted an active scoring capture. */
    private volatile boolean resumeCaptureAfterPause;
    /** Which AudioRecord source actually opened, for the web side to report. */
    private String activeSource = "none";
    private int captureRate;

    // Live PA is an optional branch from the SAME AudioRecord samples used by
    // scoring. The bounded queue and dedicated writer thread ensure a slow
    // Bluetooth route can drop PA audio without ever blocking microphone reads.
    private static final int LIVE_PA_QUEUE_CAPACITY = 4;
    private final ArrayBlockingQueue<short[]> livePaQueue =
        new ArrayBlockingQueue<>(LIVE_PA_QUEUE_CAPACITY);
    private volatile boolean livePaRunning;
    private volatile float livePaVolume = 1.0f;
    private AudioTrack livePaTrack;
    private Thread livePaThread;
    // Volatile counters bridge capture/writer threads into read-only status.
    private volatile long livePaEnqueuedSamples;
    private volatile long livePaWrittenSamples;
    private volatile long livePaDroppedChunks;
    private volatile int livePaLastWriteResult;
    private volatile String livePaWriteError = "";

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

        readerThread = new Thread(this::readLoop, "KaraokeMicReader");
        // Audio capture that misses its deadline drops frames the scorer needs,
        // and this thread does nothing but read, filter and hand off.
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
            if (livePaRunning && livePaTrack != null) {
                call.resolve(livePAStatus(true));
                return;
            }

            AudioTrack track = null;
            try {
                final int minBuffer = AudioTrack.getMinBufferSize(
                    captureRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
                if (minBuffer <= 0) {
                    call.reject("This device cannot initialise Live PA audio output");
                    return;
                }

                // Android treats this as ordinary media/speech output. Do not
                // set MODE_IN_COMMUNICATION or request Bluetooth SCO: the
                // existing instrumental player must remain on the media route.
                final AudioFormat format = new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(captureRate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build();
                final AudioAttributes attributes = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    // Match the working instrumental ExoPlayer path exactly.
                    // Speech content can trigger OEM voice-oriented routing;
                    // Live PA must remain ordinary media on Bluetooth A2DP.
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build();
                final int bufferBytes = Math.max(minBuffer, captureRate * 2 / 10);
                track = new AudioTrack.Builder()
                    .setAudioAttributes(attributes)
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(bufferBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();

                if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                    track.release();
                    call.reject("Live PA audio output could not be initialised");
                    return;
                }

                track.setVolume(livePaVolume);
                livePaEnqueuedSamples = 0;
                livePaWrittenSamples = 0;
                livePaDroppedChunks = 0;
                livePaLastWriteResult = 0;
                livePaWriteError = "";
                track.play();
                livePaTrack = track;
                livePaQueue.clear();
                livePaRunning = true;
                livePaThread = new Thread(this::livePAWriteLoop, "KaraokeLivePAWriter");
                livePaThread.setPriority(Thread.NORM_PRIORITY);
                livePaThread.start();

                Log.i(TAG, "Live PA started: media route, sampleRate=" + captureRate);
                call.resolve(livePAStatus(true));
            } catch (Exception e) {
                if (track != null) {
                    try { track.release(); } catch (Exception ignored) {}
                }
                livePaTrack = null;
                livePaRunning = false;
                Log.e(TAG, "Could not start Live PA", e);
                call.reject("Could not start Live PA: " + e.getMessage());
            }
        }
    }

    @PluginMethod
    public void stopLivePA(PluginCall call) {
        stopLivePAInternal();
        call.resolve(livePAStatus(false));
    }

    @PluginMethod
    public void setLivePAVolume(PluginCall call) {
        final double requested = call.getDouble("volume", 1.0);
        livePaVolume = (float) Math.max(0.0, Math.min(1.0, requested));
        synchronized (this) {
            if (livePaTrack != null) {
                try { livePaTrack.setVolume(livePaVolume); }
                catch (Exception e) { Log.w(TAG, "Could not update Live PA volume", e); }
            }
        }
        final JSObject result = new JSObject();
        result.put("volume", livePaVolume);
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
        final AudioTrack track = livePaTrack;
        result.put("enabled", enabled && livePaRunning && track != null);
        result.put("sampleRate", captureRate);
        result.put("queueDepth", livePaQueue.size());
        result.put("enqueuedSamples", livePaEnqueuedSamples);
        result.put("writtenSamples", livePaWrittenSamples);
        result.put("droppedChunks", livePaDroppedChunks);
        result.put("lastWriteResult", livePaLastWriteResult);
        result.put("writeError", livePaWriteError);
        AudioDeviceInfo routed = null;
        if (track != null && android.os.Build.VERSION.SDK_INT >= 23) {
            try { routed = track.getRoutedDevice(); }
            catch (Exception error) { Log.w(TAG, "Could not read Live PA routed device", error); }
        }
        result.put("routedDeviceType", routed == null ? -1 : routed.getType());
        result.put("routedDeviceName", routed == null ? "unavailable" : routed.getProductName().toString());
        return result;
    }

    /** Called only by the capture thread; never waits for speaker I/O. */
    private void enqueueLivePA(short[] samples, int count) {
        if (!livePaRunning || count <= 0) return;
        final short[] copy = new short[count];
        System.arraycopy(samples, 0, copy, 0, count);
        if (!livePaQueue.offer(copy)) {
            // Keep the newest speech rather than building an ever-growing
            // delayed queue behind a congested Bluetooth speaker.
            livePaQueue.poll();
            livePaDroppedChunks++;
            livePaQueue.offer(copy);
        }
        livePaEnqueuedSamples += count;
    }

    private void livePAWriteLoop() {
        // This is a real-time audio sink. Give it Android's audio scheduling
        // priority so the instrumental decoder/UI thread cannot starve PA writes.
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO);
        try {
            while (livePaRunning && running) {
                final short[] chunk;
                try {
                    chunk = livePaQueue.poll(100, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {
                    if (!livePaRunning) break;
                    continue;
                }
                if (chunk == null) continue;
                final AudioTrack track = livePaTrack;
                if (track == null) break;
                int offset = 0;
                while (offset < chunk.length && livePaRunning && running) {
                    final int written = track.write(
                        chunk, offset, chunk.length - offset, AudioTrack.WRITE_BLOCKING);
                    livePaLastWriteResult = written;
                    if (written < 0) {
                        livePaWriteError = "AudioTrack.write returned " + written;
                        throw new IllegalStateException(livePaWriteError);
                    }
                    if (written == 0) {
                        Thread.yield();
                        continue;
                    }
                    offset += written;
                    livePaWrittenSamples += written;
                }
            }
        } catch (Exception e) {
            livePaWriteError = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage());
            Log.e(TAG, "Live PA output failed; microphone scoring will continue", e);
        } finally {
            if (livePaRunning) {
                // A route loss or output error disables only PA. AudioRecord
                // and its scoring-frame delivery remain untouched.
                livePaRunning = false;
                livePaQueue.clear();
                synchronized (this) {
                    final AudioTrack failed = livePaTrack;
                    livePaTrack = null;
                    if (failed != null) {
                        try { failed.pause(); } catch (Exception ignored) {}
                        try { failed.flush(); } catch (Exception ignored) {}
                        try { failed.release(); } catch (Exception ignored) {}
                    }
                }
                Log.w(TAG, "Live PA stopped after an output error; capture remains active");
            }
        }
    }

    private void stopLivePAInternal() {
        livePaRunning = false;
        livePaQueue.clear();
        final Thread thread = livePaThread;
        livePaThread = null;
        if (thread != null && thread != Thread.currentThread()) {
            thread.interrupt();
            try { thread.join(300); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }

        final AudioTrack track;
        synchronized (this) {
            track = livePaTrack;
            livePaTrack = null;
        }
        if (track != null) {
            try { track.pause(); } catch (Exception e) { Log.w(TAG, "Live PA pause failed", e); }
            try { track.flush(); } catch (Exception e) { Log.w(TAG, "Live PA flush failed", e); }
            try { track.release(); } catch (Exception e) { Log.w(TAG, "Live PA release failed", e); }
        }
        Log.i(TAG, "Live PA stopped");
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
     * Opens the recorder, preferring 16 kHz so no resampling is needed.
     *
     * Most devices support 16 kHz directly. Those that do not get 48 kHz —
     * universally supported — and MicFrames.Decimator brings it down, filtering
     * first so nothing above 8 kHz folds into the voice band.
     */
    private AudioRecord openRecorder() {
        for (int rate : new int[]{ MicFrames.TARGET_SAMPLE_RATE, MicFrames.FALLBACK_CAPTURE_RATE }) {
            final int minBuffer = AudioRecord.getMinBufferSize(
                rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuffer == AudioRecord.ERROR || minBuffer == AudioRecord.ERROR_BAD_VALUE) continue;

            // Four times the minimum: enough that a scheduling hiccup does not
            // overrun the buffer, small enough not to add audible latency.
            final int bufferBytes = minBuffer * 4;

            for (int source : new int[]{ MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.MIC }) {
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
                        captureRate = rate;
                        activeSource = source == MediaRecorder.AudioSource.UNPROCESSED ? "unprocessed" : "mic";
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
        // Keep capture delivery on Android's real-time audio scheduling class;
        // this same reader feeds both the scorer and the independent PA writer.
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO);
        final int decimateBy = captureRate / MicFrames.TARGET_SAMPLE_RATE;
        final MicFrames.Decimator decimator = decimateBy > 1
            ? new MicFrames.Decimator(decimateBy, 31)
            : null;

        // One hop's worth of input, so a block maps to roughly one event.
        final short[] input = new short[HOP_SAMPLES * Math.max(1, decimateBy)];
        final short[] decimated = new short[
            decimator != null ? decimator.maxOutput(input.length) : input.length];
        final short[] hop = new short[HOP_SAMPLES];

        int hopFill = 0;
        long sequence = 0;
        boolean firstReadLogged = false;

        while (running) {
            final int read = recorder.read(input, 0, input.length);
            if (read <= 0) {
                if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_DEAD_OBJECT) {
                    Log.w(TAG, "Read failed (" + read + "); ending capture");
                    notifyProbeTrace("audio-read-failed", SystemClock.elapsedRealtime(), "AudioRecord.read returned " + read);
                    break;
                }
                continue;
            }
            if (!firstReadLogged) {
                firstReadLogged = true;
                notifyProbeTrace("first-audio-read", SystemClock.elapsedRealtime(), "AudioRecord delivered first " + read + " samples.");
            }

            // PA receives the unfiltered microphone block before scoring's
            // decimation. This is a copy/queue operation only; no speaker
            // write or Bluetooth wait is allowed on the capture thread.
            enqueueLivePA(input, read);

            // Level comes from the FULL-RATE block, before any filtering, so
            // it reflects what the microphone actually heard rather than what
            // survived the low-pass.
            final double blockRms = MicFrames.rms(input, read);

            final int count = decimator != null
                ? decimator.process(input, read, decimated)
                : copyInto(input, read, decimated);

            for (int i = 0; i < count; i++) {
                hop[hopFill++] = decimated[i];
                if (hopFill == HOP_SAMPLES) {
                    emitFrame(hop, HOP_SAMPLES, blockRms, sequence++);
                    hopFill = 0;
                }
            }
        }

        Log.i(TAG, "Reader thread finished after " + sequence + " frames");
        notifyProbeTrace("reader-thread-finished", SystemClock.elapsedRealtime(), "Reader thread exited after " + sequence + " frames.");
    }

    private static int copyInto(short[] src, int count, short[] dest) {
        System.arraycopy(src, 0, dest, 0, count);
        return count;
    }

    private void emitFrame(short[] samples, int count, double rms, long sequence) {
        final JSObject event = new JSObject();
        event.put("pcm", MicFrames.encodeBase64LE(samples, count));
        event.put("rms", rms);
        event.put("seq", sequence);
        event.put("sampleRate", MicFrames.TARGET_SAMPLE_RATE);
        // notifyListeners marshals onto the bridge itself, so calling it from
        // the reader thread is safe and keeps the audio path off the main
        // thread, where a dropped frame would be a dropped score.
        if (sequence == 0) notifyProbeTrace("first-pcm-frame-emitted", SystemClock.elapsedRealtime(), "First PCM frame emitted to Capacitor listeners.");
        notifyListeners("frame", event);
    }
}
