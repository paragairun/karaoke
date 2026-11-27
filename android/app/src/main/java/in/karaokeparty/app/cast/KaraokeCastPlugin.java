package in.karaokeparty.app.cast;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// =============================================================================
// KaraokeCastPlugin.java — opening the system's cast picker
// =============================================================================
// WHAT THIS CAN AND CANNOT DO
// ---------------------------
// It cannot start screen mirroring. No third-party app can: Android gives no
// API for one app to begin mirroring the whole screen, and that is a
// deliberate security boundary rather than an oversight — an app that could
// silently mirror the display could read every other app on the device.
//
// What an app CAN do is take the person to the system's own cast picker, where
// they choose a TV themselves. That is all this plugin is. The value is purely
// that the button is where someone is already looking, instead of buried in
// Quick Settings behind a tile they may not know exists.
//
// WHY A SEPARATE PLUGIN
// ---------------------
// Nothing here touches audio, and the microphone plugin has one job. Keeping
// them apart means a cast failure cannot take capture down with it.
//
// THE APK IS NOT THE WEB BUNDLE
// -----------------------------
// capacitor.config.ts points server.url at the live site, so the JavaScript
// calling this is usually newer than the native code. The web side treats this
// plugin as optional and hides the button when it is missing — see
// src/lib/nativeCast.ts.
// =============================================================================

@CapacitorPlugin(name = "KaraokeCast")
public class KaraokeCastPlugin extends Plugin {

    private static final String TAG = "KaraokeCast";

    /**
     * Opens the system cast picker.
     *
     * Falls back through progressively broader settings screens, because the
     * cast screen is not present on every build — Android TV boxes, some
     * manufacturer skins, and devices with casting disabled by policy all lack
     * it. Landing on Display settings is worse than landing on the cast
     * picker, and far better than a button that silently does nothing.
     */
    @PluginMethod
    public void openCastPicker(PluginCall call) {
        final String[] candidates = {
            // The cast picker proper. Not a constant in the SDK; the string is
            // the documented action name.
            "android.settings.CAST_SETTINGS",
            Settings.ACTION_WIRELESS_SETTINGS,
            Settings.ACTION_DISPLAY_SETTINGS,
        };

        for (String action : candidates) {
            try {
                final Intent intent = new Intent(action);
                // Launched from a plugin rather than an Activity context, so
                // it needs its own task.
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);

                final JSObject result = new JSObject();
                result.put("opened", action);
                call.resolve(result);
                return;
            } catch (ActivityNotFoundException e) {
                Log.i(TAG, "No activity for " + action + "; trying the next one");
            } catch (Exception e) {
                Log.w(TAG, "Could not open " + action, e);
            }
        }

        call.reject("This device has no screen casting settings");
    }

    /** Whether this build has the plugin at all. */
    @PluginMethod
    public void isAvailable(PluginCall call) {
        final JSObject result = new JSObject();
        result.put("available", true);
        call.resolve(result);
    }
}
