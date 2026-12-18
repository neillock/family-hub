package org.familyhub.kiosk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;

public class WakeReceiver extends BroadcastReceiver {
    public static final String ACTION_WAKE_UP = "org.familyhub.kiosk.ACTION_WAKE_UP";
    public static final String EXTRA_MORNING_WAKE = "extra_morning_wake";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String action = intent.getAction();

        if (ACTION_WAKE_UP.equals(action)) {
            wakeScreenAndLaunch(context, true);
        } else if (Intent.ACTION_BOOT_COMPLETED.equals(action)) {
            wakeScreenAndLaunch(context, false);
        }
    }

    @SuppressWarnings("deprecation")
    private void wakeScreenAndLaunch(Context context, boolean morningWake) {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            try {
                PowerManager.WakeLock wl = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                        | PowerManager.ACQUIRE_CAUSES_WAKEUP
                        | PowerManager.ON_AFTER_RELEASE,
                    "FamilyHubKiosk:MorningWake"
                );
                wl.acquire(10_000L);
            } catch (Exception ignored) {
                // Best effort wake lock
            }
        }

        Intent launch = new Intent(context, MainActivity.class);
        launch.addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
        );
        if (morningWake) {
            launch.putExtra(EXTRA_MORNING_WAKE, true);
        }
        try {
            context.startActivity(launch);
        } catch (Exception ignored) {
            // Best effort launch
        }
    }
}
