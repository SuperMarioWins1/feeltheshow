package com.feeltheshow.haptics;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;

/**
 * Plays the haptic score with the screen off. Chrome and the web view stop vibrating when the
 * page is hidden, so the score runs here: a foreground service (with a "Playing" notification)
 * that keeps the CPU awake and hands the motor a fresh waveform every second, cut from the song
 * clock. Same windowing as the web app (haptics.js), only native.
 */
public class ScoreService extends Service {

    private static final String TAG = "FeelHaptics";
    static final String ACTION_STOP = "com.feeltheshow.haptics.STOP";
    private static final String CHANNEL = "playback";
    private static final int NOTIFICATION_ID = 4711;
    private static final int WINDOW_MS = 1500;  // each waveform covers this much…
    private static final int REBUILD_MS = 1000; // …and is replaced this often

    /** Set by the plugin. originMs: elapsedRealtime() at song time 0. */
    static volatile HapticScore score;
    static volatile long originMs;
    static volatile boolean running;

    private HandlerThread thread;
    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private Vibrator vibrator;
    private boolean amplitudeControl;
    private final Runnable tick = this::tick;

    static Vibrator vibrator(Context c) {
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager vm = (VibratorManager) c.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return vm.getDefaultVibrator();
        }
        return (Vibrator) c.getSystemService(Context.VIBRATOR_SERVICE);
    }

    /** Vibrate as media, so it follows the "Media vibration" setting and isn't treated as a touch. */
    static void vibrate(Vibrator v, HapticScore.Waveform w) {
        VibrationEffect effect = VibrationEffect.createWaveform(w.timings, w.amplitudes, -1);
        if (Build.VERSION.SDK_INT >= 33) {
            v.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_MEDIA));
        } else {
            v.vibrate(effect, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build());
        }
    }

    /** Start (or move) playback at song time `at` seconds; negative = starts later. */
    static void play(Context c, double at) {
        originMs = SystemClock.elapsedRealtime() - Math.round(at * 1000);
        try {
            c.startForegroundService(new Intent(c, ScoreService.class));
        } catch (RuntimeException e) {
            // Android 12+ refuses to start it from the background; the next play() from the app will.
            Log.w(TAG, "Could not start playback service", e);
        }
    }

    static void stop(Context c) {
        c.stopService(new Intent(c, ScoreService.class));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        vibrator = vibrator(this);
        amplitudeControl = vibrator.hasAmplitudeControl();
        thread = new HandlerThread("FeelHaptics");
        thread.start();
        handler = new Handler(thread.getLooper());
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FeelTheShow:haptics");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        Notification n = notification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
        running = true;
        // Hold the CPU for the rest of the song (+ a margin), so the waveforms keep coming when locked.
        HapticScore s = score;
        long left = s == null ? 0 : Math.round(s.end * 1000) - (SystemClock.elapsedRealtime() - originMs);
        wakeLock.acquire(Math.max(10_000, left + 10_000));
        handler.removeCallbacks(tick);
        handler.post(tick);
        return START_NOT_STICKY;
    }

    private void tick() {
        if (!running) return;
        HapticScore s = score;
        double pos = (SystemClock.elapsedRealtime() - originMs) / 1000.0;
        if (s == null || pos > s.end + 0.5) {
            stopSelf();
            return;
        }
        HapticScore.Waveform w = s.render(pos, WINDOW_MS, amplitudeControl);
        if (w == null) vibrator.cancel();
        else vibrate(vibrator, w);
        handler.postDelayed(tick, REBUILD_MS);
    }

    private Notification notification() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Playing", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shown while your phone vibrates with a song");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent openPi = open == null ? null : PendingIntent.getActivity(this, 0, open, immutable);
        PendingIntent stopPi = PendingIntent.getService(
            this, 1, new Intent(this, ScoreService.class).setAction(ACTION_STOP), immutable);
        return new Notification.Builder(this, CHANNEL)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle("Feel the Show")
            .setContentText("Vibrating with the music. Works with the screen locked.")
            .setContentIntent(openPi)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .addAction(new Notification.Action.Builder(null, "Stop", stopPi).build())
            .build();
    }

    @Override
    public void onDestroy() {
        running = false;
        handler.removeCallbacksAndMessages(null);
        thread.quitSafely();
        vibrator.cancel();
        if (wakeLock.isHeld()) wakeLock.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
