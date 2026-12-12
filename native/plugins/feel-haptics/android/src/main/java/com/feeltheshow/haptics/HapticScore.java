package com.feeltheshow.haptics;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A haptic score ({ layers: { kick: [{t, ms, i}], ... }, gain }) cut into vibration waveforms.
 * Android motors have one channel, so every layer becomes a strength (amplitude): kicks and drops
 * at full strength, bass and vocals softer. Where events overlap, the strongest wins.
 */
final class HapticScore {

    /** One vibration: song time t (s), length ms, strength 0–1 (layer feel × event intensity × gain). */
    static final class Event {
        final double t;
        final double ms;
        final double level;

        Event(double t, double ms, double level) {
            this.t = t;
            this.ms = ms;
            this.level = level;
        }
    }

    /** Timings (ms) and amplitudes (0–255) for VibrationEffect.createWaveform. */
    static final class Waveform {
        final long[] timings;
        final int[] amplitudes;

        Waveform(long[] timings, int[] amplitudes) {
            this.timings = timings;
            this.amplitudes = amplitudes;
        }
    }

    /** Weakest amplitude that is still felt on most motors. */
    static final int MIN_AMPLITUDE = 60;

    final Event[] events; // sorted by t
    final double end;     // s, when the last event stops

    private HapticScore(Event[] events) {
        this.events = events;
        double e = 0;
        for (Event ev : events) e = Math.max(e, ev.t + ev.ms / 1000);
        this.end = e;
    }

    static double feel(String layer) {
        switch (layer) {
            case "snare": return 0.85;
            case "bass": return 0.6;
            case "vocals": return 0.4;
            default: return 1.0; // kick, drop, one-off buzzes
        }
    }

    static HapticScore parse(String json) throws JSONException {
        JSONObject o = new JSONObject(json);
        double gain = clamp(o.optDouble("gain", 0.8), 0.05, 1);
        JSONObject layers = o.getJSONObject("layers");
        List<Event> list = new ArrayList<>();
        for (Iterator<String> it = layers.keys(); it.hasNext(); ) {
            String name = it.next();
            JSONArray arr = layers.optJSONArray(name);
            if (arr == null) continue;
            double feel = feel(name);
            for (int k = 0; k < arr.length(); k++) {
                JSONObject e = arr.optJSONObject(k);
                if (e == null) continue;
                double ms = e.optDouble("ms", 50);
                double level = clamp(e.optDouble("i", 1) * feel * gain, 0, 1);
                if (ms > 0 && level > 0) list.add(new Event(e.optDouble("t", 0), ms, level));
            }
        }
        Event[] events = list.toArray(new Event[0]);
        Arrays.sort(events, (a, b) -> Double.compare(a.t, b.t));
        return new HapticScore(events);
    }

    /**
     * The waveform for song time [from, from + lengthMs), or null when nothing vibrates in it.
     * Without amplitude control the motor is simply on at full strength.
     */
    Waveform render(double from, int lengthMs, boolean amplitudeControl) {
        int[] amp = new int[lengthMs];
        boolean any = false;
        double to = from + lengthMs / 1000.0;
        for (Event e : events) {
            if (e.t >= to) break;
            int start = (int) Math.round((e.t - from) * 1000);
            int stop = start + (int) Math.round(e.ms);
            if (stop <= 0) continue;
            int a = amplitudeControl ? (int) Math.round(MIN_AMPLITUDE + (255 - MIN_AMPLITUDE) * e.level) : 255;
            for (int k = Math.max(0, start); k < Math.min(lengthMs, stop); k++) {
                if (a > amp[k]) amp[k] = a;
            }
            any = true;
        }
        if (!any) return null;
        // Run-length encode: one (timing, amplitude) pair per stretch of equal strength.
        List<long[]> runs = new ArrayList<>();
        int k = 0;
        while (k < lengthMs) {
            int j = k;
            while (j < lengthMs && amp[j] == amp[k]) j++;
            runs.add(new long[] { j - k, amp[k] });
            k = j;
        }
        // Trailing silence adds nothing.
        if (runs.size() > 1 && runs.get(runs.size() - 1)[1] == 0) runs.remove(runs.size() - 1);
        if (runs.size() == 1 && runs.get(0)[1] == 0) return null;
        long[] timings = new long[runs.size()];
        int[] amplitudes = new int[runs.size()];
        for (int r = 0; r < runs.size(); r++) {
            timings[r] = runs.get(r)[0];
            amplitudes[r] = (int) runs.get(r)[1];
        }
        return new Waveform(timings, amplitudes);
    }

    static double clamp(double v, double lo, double hi) {
        return Double.isNaN(v) ? lo : Math.max(lo, Math.min(hi, v));
    }
}
