package in.karaokeparty.app.cast;
import android.app.Activity;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import androidx.mediarouter.app.MediaRouteButton;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.framework.CastButtonFactory;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.SessionManagerListener;

@CapacitorPlugin(name = "KaraokeCast")
public class KaraokeCastPlugin extends Plugin {
    private static final String TAG = "KaraokeCast";
    private CastContext castContext;
    private SessionManagerListener<CastSession> sessionListener;
    private MediaRouteButton routeButton;
    private String pendingMediaUrl;
    private String pendingTitle = "KaraokeParty";
    private String pendingArtist = "";

    @Override public void load() {
        super.load();
        try { initialiseCast(); }
        catch (Exception e) { Log.e(TAG, "Google Cast initialisation failed", e); }
    }

    private void initialiseCast() {
        if (castContext != null) return;
        castContext = CastContext.getSharedInstance(getContext());
        sessionListener = new SessionManagerListener<CastSession>() {
            @Override public void onSessionStarted(CastSession s, String id) { loadPendingMedia(s); }
            @Override public void onSessionResumed(CastSession s, boolean suspended) { loadPendingMedia(s); }
            @Override public void onSessionStarting(CastSession s) {}
            @Override public void onSessionStartFailed(CastSession s, int error) { notifyCastError("Could not connect to the selected Cast device."); }
            @Override public void onSessionEnding(CastSession s) {}
            @Override public void onSessionEnded(CastSession s, int error) {}
            @Override public void onSessionResuming(CastSession s, String id) {}
            @Override public void onSessionResumeFailed(CastSession s, int error) { notifyCastError("Could not resume the Cast session."); }
            @Override public void onSessionSuspended(CastSession s, int reason) {}
        };
        castContext.getSessionManager().addSessionManagerListener(sessionListener, CastSession.class);
    }

    // The visible Cast control is rendered by Sing.tsx. This native method
    // opens the official AndroidX chooser from that user-initiated tap.
    @PluginMethod public void openCastPicker(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("The app is not in the foreground."); return; }
        String url = call.getString("mediaUrl");
        if (url == null || !url.startsWith("https://")) {
            call.reject("The backing track is not ready to cast.");
            return;
        }
        pendingMediaUrl = url;
        pendingTitle = call.getString("title", "KaraokeParty");
        pendingArtist = call.getString("artist", "");

        activity.runOnUiThread(() -> {
            try {
                initialiseCast();
                View decorView = activity.getWindow().getDecorView();
                if (!(decorView instanceof ViewGroup)) {
                    call.reject("The Android window cannot host the Cast chooser.");
                    return;
                }
                if (routeButton == null) {
                    routeButton = new MediaRouteButton(activity);
                    routeButton.setContentDescription("Google Cast chooser anchor");
                    routeButton.setMinimumWidth(0);
                    routeButton.setMinimumHeight(0);
                    routeButton.setPadding(0, 0, 0, 0);
                    CastButtonFactory.setUpMediaRouteButton(activity, routeButton);
                    // The web Cast icon is the only visible/touchable control.
                    // Keep a real, attached native SDK view so showDialog()
                    // has a FragmentActivity window, without overlaying the UI.
                    routeButton.setAlpha(0f);
                    routeButton.setClickable(false);
                    routeButton.setFocusable(false);
                    FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                            Math.round(48 * getContext().getResources().getDisplayMetrics().density),
                            Math.round(48 * getContext().getResources().getDisplayMetrics().density),
                            Gravity.TOP | Gravity.LEFT);
                    ((ViewGroup) decorView).addView(routeButton, lp);
                }

                CastSession current = castContext.getSessionManager().getCurrentCastSession();
                if (current != null && current.isConnected()) {
                    loadPendingMedia(current);
                }
                boolean shown = routeButton.showDialog();
                Log.i(TAG, "Google Cast chooser shown: " + shown);
                if (!shown) {
                    call.reject("Google Cast device chooser was not displayed. Check whether another Cast dialog is already open.");
                    return;
                }
                JSObject result = new JSObject();
                result.put("opened", "google-cast-picker");
                call.resolve(result);
            } catch (Exception e) {
                Log.e(TAG, "Unable to open Google Cast chooser", e);
                call.reject("Google Cast chooser failed: " + e.getClass().getSimpleName() + ": " + e.getMessage(), e);
            }
        });
    }

    private void loadPendingMedia(CastSession session) {
        if (pendingMediaUrl == null || session == null || session.getRemoteMediaClient() == null) return;
        try {
            MediaMetadata metadata = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MUSIC_TRACK);
            metadata.putString(MediaMetadata.KEY_TITLE, pendingTitle == null ? "KaraokeParty" : pendingTitle);
            if (pendingArtist != null && !pendingArtist.isEmpty()) metadata.putString(MediaMetadata.KEY_ARTIST, pendingArtist);
            MediaInfo info = new MediaInfo.Builder(pendingMediaUrl)
                .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED).setContentType("audio/mpeg").setMetadata(metadata).build();
            session.getRemoteMediaClient().load(info, true);
            pendingMediaUrl = null;
            JSObject event = new JSObject(); event.put("connected", true);
            notifyListeners("castSessionStarted", event);
        } catch (Exception e) {
            Log.e(TAG, "Unable to load backing track on Cast device", e);
            notifyCastError("The TV connected, but the backing track could not be played.");
        }
    }

    private void notifyCastError(String message) {
        JSObject event = new JSObject(); event.put("message", message); notifyListeners("castError", event);
    }

    @Override protected void handleOnDestroy() {
        try {
            if (castContext != null && sessionListener != null) castContext.getSessionManager().removeSessionManagerListener(sessionListener, CastSession.class);
            if (routeButton != null && routeButton.getParent() instanceof ViewGroup) ((ViewGroup) routeButton.getParent()).removeView(routeButton);
        } catch (Exception e) { Log.w(TAG, "Cast cleanup failed", e); }
        super.handleOnDestroy();
    }
}
