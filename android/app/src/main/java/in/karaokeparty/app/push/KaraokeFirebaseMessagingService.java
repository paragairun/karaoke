package in.karaokeparty.app.push;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import in.karaokeparty.app.MainActivity;
import in.karaokeparty.app.R;

public class KaraokeFirebaseMessagingService extends FirebaseMessagingService {
    private static final String CHANNEL_ID = "karaokeparty_engagement";

    @Override
    public void onNewToken(String token) {
        // The authenticated app refreshes and upserts the current token on its
        // next launch. Never log registration tokens.
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        String title = message.getNotification() != null
            ? message.getNotification().getTitle() : message.getData().get("title");
        String body = message.getNotification() != null
            ? message.getNotification().getBody() : message.getData().get("body");
        if (title == null || title.trim().isEmpty()) title = "KaraokeParty";
        if (body == null || body.trim().isEmpty()) body = "Your next karaoke session is waiting!";

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "KaraokeParty updates", NotificationManager.IMPORTANCE_DEFAULT
            );
            channel.setDescription("Party invitations and occasional karaoke reminders");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }

        Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launchIntent == null) launchIntent = new Intent(this, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        String route = message.getData().get("route");
        if (route != null && route.startsWith("/")) launchIntent.putExtra("notification_route", route);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this, (int) System.currentTimeMillis(), launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);

        NotificationManagerCompat.from(this).notify(
            (int) (System.currentTimeMillis() & 0x7fffffff), notification.build()
        );
    }
}
