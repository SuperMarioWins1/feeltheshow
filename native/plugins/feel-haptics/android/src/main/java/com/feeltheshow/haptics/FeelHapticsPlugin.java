package com.feeltheshow.haptics;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Vibrator;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Same API as the iOS plugin (app/native.js calls it):
 *  setScore({json}) / play({at}) / stop()  – the song's score, played by ScoreService (screen off ok)
 *  playNow({json}) / stopNow()             – one-off vibrations (Test vibration, Live mode)
 *  keepAwake({on}), isSupported()
 */
@CapacitorPlugin(name = "FeelHaptics")
public class FeelHapticsPlugin extends Plugin {

    private boolean askedForNotifications = false;

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject r = new JSObject();
        r.put("supported", ScoreService.vibrator(getContext()).hasVibrator());
        call.resolve(r);
    }

    @PluginMethod
    public void setScore(PluginCall call) {
        try {
            ScoreService.score = HapticScore.parse(call.getString("json", "{}"));
            call.resolve();
        } catch (Exception e) {
            call.reject("Bad score: " + e.getMessage());
        }
    }

    @PluginMethod
    public void play(PluginCall call) {
        askForNotifications();
        ScoreService.play(getContext(), call.getDouble("at", 0.0));
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        ScoreService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void playNow(PluginCall call) {
        try {
            HapticScore s = HapticScore.parse(call.getString("json", "{}"));
            Vibrator v = ScoreService.vibrator(getContext());
            int length = (int) Math.min(10_000, Math.ceil(s.end * 1000));
            HapticScore.Waveform w = length > 0 ? s.render(0, length, v.hasAmplitudeControl()) : null;
            if (w == null) v.cancel();
            else ScoreService.vibrate(v, w);
            call.resolve();
        } catch (Exception e) {
            call.reject("Bad pattern: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopNow(PluginCall call) {
        if (!ScoreService.running) ScoreService.vibrator(getContext()).cancel();
        call.resolve();
    }

    @PluginMethod
    public void keepAwake(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", true));
        Activity a = getActivity();
        a.runOnUiThread(() -> {
            if (on) a.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else a.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
        call.resolve();
    }

    /** Android 13+: the "Playing" notification needs permission. Playback works without it too. */
    private void askForNotifications() {
        if (askedForNotifications || Build.VERSION.SDK_INT < 33) return;
        askedForNotifications = true;
        Activity a = getActivity();
        if (a.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            a.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 4711);
        }
    }
}
