package in.karaokeparty.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

import in.karaokeparty.app.audio.KaraokeAudioPlugin;
import in.karaokeparty.app.cast.KaraokeCastPlugin;
import in.karaokeparty.app.mic.KaraokeMicPlugin;
import in.karaokeparty.app.push.KaraokePushPlugin;

// =============================================================================
// MainActivity.java — KaraokeParty
// =============================================================================
// Destination: android/app/src/main/java/in/karaokeparty/app/MainActivity.java
// (Capacitor generates this file with an empty body when you run
// `npx cap add android` — replace its entire contents with this file.)
//
// WHY THIS EXISTS:
// Capacitor's default WebView never surfaces a microphone permission
// prompt. When the web app calls getUserMedia() (in useVocalsComparison.ts,
// via requestMicrophone() in audioPermissions.ts), the browser-side promise
// just rejects silently inside the WebView -- there's no equivalent of the
// "Allow karaokeparty.in to use your microphone?" prompt you'd see on
// desktop Chrome or mobile Chrome browser.
//
// Two permission layers have to both say yes before the mic works:
//   1. Android OS-level permission (RECORD_AUDIO) -- the same permission
//      dialog every native app shows ("Allow KaraokeParty to record
//      audio?"). Requested once, on app start, below.
//   2. WebView-level permission (PermissionRequest.RESOURCE_AUDIO_CAPTURE)
//      -- this is what getUserMedia() is actually waiting on. The WebView
//      fires onPermissionRequest() when JS calls getUserMedia(); we must
//      explicitly grant() it here, and we only do so if the OS-level
//      permission above was already accepted.
// =============================================================================

public class MainActivity extends BridgeActivity {

    private static final int MIC_PERMISSION_REQUEST_CODE = 1001;

    // Read-only lifecycle breadcrumbs consumed by KaraokeMic.diagnostics().
    public static volatile String micPluginRegistration = "not attempted";
    public static volatile String bridgeLifecycle = "not created";
    public static volatile String osMicPermission = "unknown";
    public static volatile int webMicPermissionRequests = 0;
    public static volatile String lastWebMicPermissionResources = "-";
    public static volatile String lastWebMicPermissionDecision = "-";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Layer 0: the native microphone, registered BEFORE super.onCreate.
        //
        // Capacitor discovers plugins that arrive as npm packages by itself;
        // one living in this app's own source has to be named here, and the
        // bridge is built during super.onCreate, so registering afterwards is
        // too late — the plugin would simply not exist to JavaScript.
        //
        // Why it exists: Chrome's getUserMedia captures through Android's
        // voice path, which forces a connected Bluetooth device onto the
        // hands-free CALL profile. A car head unit then shows a phone-call
        // interface and plays nothing at all. KaraokeMicPlugin uses
        // AudioRecord with MIC (UNPROCESSED is only a fallback) without
        // requesting communication mode or Bluetooth SCO, so media playback
        // can stay on A2DP while recording.
        //
        // The web bundle is loaded live from karaokeparty.in and can be newer
        // than this APK. Android native-player mode requires this plugin and
        // reports an unavailable/mismatched native implementation instead of
        // silently falling back to WebView microphone capture. See
        // src/lib/nativeMic.ts.
        micPluginRegistration = "registering KaraokeMicPlugin";
        registerPlugin(KaraokeMicPlugin.class);
        micPluginRegistration = "KaraokeMicPlugin registered before super.onCreate";
        registerPlugin(KaraokeAudioPlugin.class);

        // The React Cast control calls this native plugin to open the
        // official Google Cast device chooser and manage remote playback.
        registerPlugin(KaraokeCastPlugin.class);
        registerPlugin(KaraokePushPlugin.class);

        super.onCreate(savedInstanceState);
        bridgeLifecycle = "BridgeActivity.onCreate completed";
        osMicPermission = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED ? "GRANTED" : "DENIED";

        // Layer 1: request the OS-level microphone permission up front,
        // on app launch, rather than waiting for the user to tap Sing and
        // then confusingly nothing happening. If they deny it here, the
        // WebView-level grant below will correctly refuse mic access too,
        // and Sing.tsx's existing mic-error UI handles that gracefully.
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            osMicPermission = "REQUESTED";
            ActivityCompat.requestPermissions(
                    this,
                    new String[]{Manifest.permission.RECORD_AUDIO},
                    MIC_PERMISSION_REQUEST_CODE
            );
        }

        // Layer 2: whenever the WebView's JS calls getUserMedia() for audio,
        // grant it -- but only if the OS-level permission is actually held.
        // Without this override, every getUserMedia() call in the app
        // (i.e. every time someone taps the mic toggle or presses Play)
        // fails immediately with no native prompt at all.
        this.bridge.getWebView().setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    for (String resource : request.getResources()) {
                        if (resource.equals(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                            boolean granted = ContextCompat.checkSelfPermission(
                                    MainActivity.this, Manifest.permission.RECORD_AUDIO
                            ) == PackageManager.PERMISSION_GRANTED;

                            webMicPermissionRequests++;
                            lastWebMicPermissionResources = java.util.Arrays.toString(request.getResources());
                            if (granted) {
                                lastWebMicPermissionDecision = "GRANTED";
                                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                            } else {
                                lastWebMicPermissionDecision = "DENIED_OS_PERMISSION";
                                request.deny();
                            }
                            return;
                        }
                    }
                    // Not an audio request (e.g. camera, which this app never
                    // uses) -- deny by default, principle of least privilege.
                    webMicPermissionRequests++;
                    lastWebMicPermissionResources = java.util.Arrays.toString(request.getResources());
                    lastWebMicPermissionDecision = "DENIED_UNSUPPORTED_RESOURCE";
                    request.deny();
                });
            }
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == MIC_PERMISSION_REQUEST_CODE) {
            osMicPermission = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED
                ? "GRANTED" : "DENIED";
        }
        // No extra action needed here -- if the user grants RECORD_AUDIO
        // after this callback, the next getUserMedia() call (e.g. tapping
        // the mic toggle again) will re-check the permission in
        // onPermissionRequest() above and succeed. If they deny it, the
        // web app's existing mic-error handling in useVocalsComparison.ts
        // takes over (shows the AudioDebugOverlay error state / mic-off icon).
    }
}
