package in.karaokeparty.app.cast;

import android.app.Activity;
import android.util.Log;
import android.view.ContextThemeWrapper;

import androidx.mediarouter.app.MediaRouteChooserDialog;
import androidx.mediarouter.app.MediaRouteControllerDialog;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.SessionManagerListener;

import in.karaokeparty.app.R;

@CapacitorPlugin(name = "KaraokeCast")
public class KaraokeCastPlugin extends Plugin {
    private static final String TAG = "KaraokeCast";

    private CastContext castContext;
    private SessionManagerListener<CastSession> sessionListener;
    private String pendingMediaUrl;
    private String pendingTitle = "KaraokeParty";
    private String pendingArtist = "";
    private String lastLoadedMediaUrl;

    @Override
    public void load() {
        super.load();
        try {
            initialiseCast();
        } catch (Exception e) {
            Log.e(TAG, "Google Cast initialisation failed", e);
        }
    }

    private void initialiseCast() {
        if (castContext != null) return;

        castContext = CastContext.getSharedInstance(getContext());
        sessionListener = new SessionManagerListener<CastSession>() {
            @Override public void onSessionStarted(CastSession session, String sessionId) {
                loadPendingMedia(session);
            }
            @Override public void onSessionResumed(CastSession session, boolean wasSuspended) {
                lastLoadedMediaUrl = null;
                loadPendingMedia(session);
            }
            @Override public void onSessionStarting(CastSession session) {}
            @Override public void onSessionStartFailed(CastSession session, int error) {
                notifyCastError("Could not connect to the selected Cast device.");
            }
            @Override public void onSessionEnding(CastSession session) {}
            @Override public void onSessionEnded(CastSession session, int error) {
                lastLoadedMediaUrl = null;
            }
            @Override public void onSessionResuming(CastSession session, String sessionId) {}
            @Override public void onSessionResumeFailed(CastSession session, int error) {
                notifyCastError("Could not resume the Cast session.");
            }
            @Override public void onSessionSuspended(CastSession session, int reason) {}
        };
        castContext.getSessionManager().addSessionManagerListener(sessionListener, CastSession.class);
    }

    /**
     * Receives the currently selected instrumental. This is independent of the
     * picker: the Cast control stays available while separation is in progress.
     */
    @PluginMethod
    public void setMedia(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("The app is not in the foreground.");
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                initialiseCast();
                String url = call.getString("mediaUrl");
                pendingMediaUrl = url != null && url.startsWith("https://") ? url : null;
                pendingTitle = call.getString("title", "KaraokeParty");
                pendingArtist = call.getString("artist", "");
                if (pendingMediaUrl == null) lastLoadedMediaUrl = null;

                CastSession current = castContext.getSessionManager().getCurrentCastSession();
                if (current != null && current.isConnected()) loadPendingMedia(current);
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "Unable to update the selected Cast media", e);
                call.reject("Unable to prepare Cast media: " + e.getMessage(), e);
            }
        });
    }

    /**
     * Opens the official AndroidX route chooser/controller directly. The app's
     * visible React button invokes this method; no native button/view is added
     * to the WebView or Activity window.
     */
    @PluginMethod
    public void openCastDialog(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("The app is not in the foreground.");
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                initialiseCast();
                CastSession current = castContext.getSessionManager().getCurrentCastSession();

                ContextThemeWrapper dialogContext = new ContextThemeWrapper(activity, R.style.AppTheme_NoActionBar);
                if (current != null && current.isConnected()) {
                    MediaRouteControllerDialog dialog = new MediaRouteControllerDialog(dialogContext);
                    dialog.show();
                } else {
                    MediaRouteChooserDialog dialog = new MediaRouteChooserDialog(dialogContext);
                    dialog.setRouteSelector(castContext.getMergedSelector());
                    dialog.setTitle("Cast to");
                    dialog.show();
                }
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "Unable to open the Google Cast device chooser", e);
                call.reject("Google Cast chooser failed: " + e.getClass().getSimpleName() + ": " + e.getMessage(), e);
            }
        });
    }

    private void loadPendingMedia(CastSession session) {
        if (pendingMediaUrl == null || pendingMediaUrl.equals(lastLoadedMediaUrl)
                || session == null || session.getRemoteMediaClient() == null) {
            return;
        }

        try {
            MediaMetadata metadata = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MUSIC_TRACK);
            metadata.putString(MediaMetadata.KEY_TITLE, pendingTitle == null ? "KaraokeParty" : pendingTitle);
            if (pendingArtist != null && !pendingArtist.isEmpty()) {
                metadata.putString(MediaMetadata.KEY_ARTIST, pendingArtist);
            }

            MediaInfo mediaInfo = new MediaInfo.Builder(pendingMediaUrl)
                    .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                    .setContentType("audio/mpeg")
                    .setMetadata(metadata)
                    .build();

            session.getRemoteMediaClient().load(mediaInfo, true);
            lastLoadedMediaUrl = pendingMediaUrl;

            JSObject event = new JSObject();
            event.put("connected", true);
            notifyListeners("castSessionStarted", event);
        } catch (Exception e) {
            Log.e(TAG, "Unable to load the backing track on the Cast device", e);
            notifyCastError("The TV connected, but the backing track could not be played.");
        }
    }

    private void notifyCastError(String message) {
        JSObject event = new JSObject();
        event.put("message", message);
        notifyListeners("castError", event);
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (castContext != null && sessionListener != null) {
                castContext.getSessionManager().removeSessionManagerListener(sessionListener, CastSession.class);
            }
        } catch (Exception e) {
            Log.w(TAG, "Cast session listener cleanup failed", e);
        }
        super.handleOnDestroy();
    }
}
