package in.karaokeparty.app.cast;
import android.app.Activity;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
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

    // The real visible SDK control occupies the reserved Cast slot in the Sing
    // header. Its own click listener opens the official Google Cast chooser.
    @PluginMethod public void updateCastButton(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("The app is not in the foreground."); return; }
        JSObject bounds = call.getObject("bounds");
        if (bounds == null) { call.reject("The Cast button position was not provided."); return; }
        String url = call.getString("mediaUrl");
        pendingMediaUrl = url != null && url.startsWith("https://") ? url : null;
        pendingTitle = call.getString("title", "KaraokeParty");
        pendingArtist = call.getString("artist", "");
        final double x = bounds.optDouble("x", 0), y = bounds.optDouble("y", 0);
        final double w = bounds.optDouble("width", 0), h = bounds.optDouble("height", 0);

        activity.runOnUiThread(() -> {
            try {
                initialiseCast();
                View decorView = activity.getWindow().getDecorView();
                if (!(decorView instanceof ViewGroup)) { call.reject("The Android window cannot host the native Cast control."); return; }
                if (routeButton == null) {
                    routeButton = new MediaRouteButton(activity);
                    routeButton.setContentDescription("Cast to TV");
                    routeButton.setMinimumWidth(0);
                    routeButton.setMinimumHeight(0);
                    routeButton.setPadding(0, 0, 0, 0);
                    CastButtonFactory.setUpMediaRouteButton(activity, routeButton);
                    // When a Cast session is already connected, the SDK button
                    // opens its controller. Queue the newly selected song on
                    // this same real button tap before the SDK handles it.
                    routeButton.setOnTouchListener((view, event) -> {
                        if (event.getAction() == MotionEvent.ACTION_UP && castContext != null) {
                            CastSession current = castContext.getSessionManager().getCurrentCastSession();
                            if (current != null && current.isConnected()) loadPendingMedia(current);
                        }
                        return false;
                    });
                }
                ViewGroup decor = (ViewGroup) decorView;
                if (routeButton.getParent() == null || routeButton.getParent() != decor) {
                    if (routeButton.getParent() instanceof ViewGroup) ((ViewGroup) routeButton.getParent()).removeView(routeButton);
                    FrameLayout.LayoutParams initial = new FrameLayout.LayoutParams(1, 1);
                    initial.gravity = Gravity.TOP | Gravity.LEFT;
                    decor.addView(routeButton, initial);
                }
                int[] webLoc = new int[2], decorLoc = new int[2];
                getBridge().getWebView().getLocationOnScreen(webLoc);
                decorView.getLocationOnScreen(decorLoc);
                float density = getContext().getResources().getDisplayMetrics().density;
                int left = webLoc[0] - decorLoc[0] + Math.round((float) x * density);
                int top = webLoc[1] - decorLoc[1] + Math.round((float) y * density);
                int width = Math.max(1, Math.round((float) w * density));
                int height = Math.max(1, Math.round((float) h * density));
                FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(width, height);
                lp.gravity = Gravity.TOP | Gravity.LEFT;
                lp.leftMargin = left;
                lp.topMargin = top;
                routeButton.setLayoutParams(lp);
                routeButton.setVisibility(View.VISIBLE);
                routeButton.setEnabled(pendingMediaUrl != null);
                JSObject result = new JSObject();
                result.put("visible", true);
                result.put("enabled", pendingMediaUrl != null);
                call.resolve(result);
            } catch (Exception e) {
                Log.e(TAG, "Unable to attach visible Google Cast button", e);
                call.reject("Google Cast control initialisation failed: " + e.getClass().getSimpleName() + ": " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod public void hideCastButton(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null || routeButton == null) { call.resolve(); return; }
        activity.runOnUiThread(() -> { if (routeButton != null) routeButton.setVisibility(View.GONE); call.resolve(); });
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
