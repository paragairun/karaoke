package in.karaokeparty.app.cast;

import android.app.Activity;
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
import android.util.Log;

@CapacitorPlugin(name = "KaraokeCast")
public class KaraokeCastPlugin extends Plugin {
    private static final String TAG = "KaraokeCast";

    private CastContext castContext;
    private String castInitializationError;
    private SessionManagerListener<CastSession> sessionListener;
    private MediaRouteButton routeButton;
    private String pendingMediaUrl;
    private String pendingTitle;
    private String pendingArtist;

    @Override
    public void load() {
        super.load();
        try {
            castContext = CastContext.getSharedInstance(getContext());
            castInitializationError = null;
            sessionListener = new SessionManagerListener<CastSession>() {
                @Override public void onSessionStarted(CastSession session, String sessionId) { loadPendingMedia(session); }
                @Override public void onSessionResumed(CastSession session, boolean wasSuspended) { loadPendingMedia(session); }
                @Override public void onSessionStarting(CastSession session) {}
                @Override public void onSessionStartFailed(CastSession session, int error) { notifyCastError("Could not connect to the selected Cast device."); }
                @Override public void onSessionEnding(CastSession session) {}
                @Override public void onSessionEnded(CastSession session, int error) {}
                @Override public void onSessionResuming(CastSession session, String sessionId) {}
                @Override public void onSessionResumeFailed(CastSession session, int error) { notifyCastError("Could not resume the Cast session."); }
                @Override public void onSessionSuspended(CastSession session, int reason) {}
            };
            castContext.getSessionManager().addSessionManagerListener(sessionListener, CastSession.class);
        } catch (Exception e) {
            castInitializationError = e.getClass().getSimpleName() + ": " + e.getMessage();
            Log.e(TAG, "Google Cast initialization failed: " + castInitializationError, e);
        }
    }

    @PluginMethod
    public void openCastPicker(PluginCall call) {
        String mediaUrl = call.getString("mediaUrl");
        if (mediaUrl == null || !(mediaUrl.startsWith("https://"))) {
            call.reject("The backing track is not ready to cast.");
            return;
        }

        pendingMediaUrl = mediaUrl;
        pendingTitle = call.getString("title", "KaraokeParty");
        pendingArtist = call.getString("artist", "");

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("The app is not in the foreground.");
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                if (castContext == null) {
                    try {
                        castContext = CastContext.getSharedInstance(getContext());
                        castInitializationError = null;
                    } catch (Exception initError) {
                        castInitializationError = initError.getClass().getSimpleName() + ": " + initError.getMessage();
                        throw initError;
                    }
                }

                CastSession current = castContext.getSessionManager().getCurrentCastSession();
                if (current != null && current.isConnected()) {
                    loadPendingMedia(current);
                    JSObject result = new JSObject();
                    result.put("opened", "connected-session");
                    call.resolve(result);
                    return;
                }

                // MediaRouteButton.showDialog() requires an attached view and a
                // FragmentActivity. Use a 1x1 INVISIBLE anchor (not a transparent
                // touch target) and open the chooser directly. The visible Cast
                // control in Sing.tsx is the only user-facing button.
                if (routeButton != null && routeButton.getParent() instanceof ViewGroup) {
                    ((ViewGroup) routeButton.getParent()).removeView(routeButton);
                }
                routeButton = new MediaRouteButton(activity);
                CastButtonFactory.setUpMediaRouteButton(activity, routeButton);
                routeButton.setContentDescription("Google Cast dialog anchor");
                routeButton.setVisibility(View.INVISIBLE);

                FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                        1,
                        1,
                        Gravity.TOP | Gravity.START
                );
                ((ViewGroup) activity.getWindow().getDecorView()).addView(routeButton, params);
                routeButton.post(() -> {
                    try {
                        boolean shown = routeButton != null && routeButton.showDialog();
                        Log.i(TAG, "Google Cast chooser shown: " + shown);
                        if (shown) {
                            JSObject result = new JSObject();
                            result.put("opened", "google-cast-picker");
                            call.resolve(result);
                        } else {
                            call.reject("Google Cast device chooser could not be displayed. The Android activity may not support the Cast dialog.");
                        }
                    } catch (Exception dialogError) {
                        Log.e(TAG, "Google Cast chooser could not be displayed", dialogError);
                        call.reject("Google Cast chooser failed: " + dialogError.getClass().getSimpleName() + ": " + dialogError.getMessage(), dialogError);
                    }
                });
            } catch (Exception e) {
                Log.e(TAG, "Unable to show Google Cast picker", e);
                String detail = castInitializationError != null
                        ? castInitializationError
                        : e.getClass().getSimpleName() + ": " + e.getMessage();
                call.reject("Google Cast picker failed: " + detail, e);
            }
        });
    }

    private void loadPendingMedia(CastSession session) {
        if (pendingMediaUrl == null || session == null || session.getRemoteMediaClient() == null) return;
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
            pendingMediaUrl = null;
            JSObject event = new JSObject();
            event.put("connected", true);
            notifyListeners("castSessionStarted", event);
        } catch (Exception e) {
            Log.e(TAG, "Unable to load backing track on Cast device", e);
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
            if (routeButton != null && routeButton.getParent() instanceof ViewGroup) {
                ((ViewGroup) routeButton.getParent()).removeView(routeButton);
            }
        } catch (Exception e) {
            Log.w(TAG, "Cast cleanup failed", e);
        }
        super.handleOnDestroy();
    }
}
