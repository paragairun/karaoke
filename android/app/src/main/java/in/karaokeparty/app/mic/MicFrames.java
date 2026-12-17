package in.karaokeparty.app.mic;

import java.util.Base64;

// =============================================================================
// MicFrames.java — signal processing for the native microphone
// =============================================================================
// WHY THIS CLASS HAS NO ANDROID IMPORTS
// -------------------------------------
// Everything here is plain Java, deliberately. The Android half of this plugin
// cannot be compiled or run outside a device build, so the parts that can
// actually be wrong in an interesting way — the anti-alias filter, the
// decimation, the level measurement, the byte order going over the bridge —
// live in here where they can be unit-tested on any JDK. KaraokeMicPlugin is
// then thin enough to read in one sitting.
//
// WHAT THIS IS FOR
// ----------------
// The scoring engine lives in TypeScript (src/lib/vocalScoring.ts) and is
// staying there: one implementation of pitch detection and scoring, not two
// that drift. So the native side's job is only to capture audio in a way that
// does not disturb media routing, and hand frames to the web layer.
//
// Capturing at 48 kHz and shipping every sample over the Capacitor bridge
// would be about 350 KB/s before base64 — enough to cause visible jank on a
// mid-range phone. Pitch detection does not need 48 kHz: the search range is
// 60–1050 Hz (see detectPitch), so 16 kHz leaves Nyquist at 8 kHz, far above
// anything the detector looks at, and cuts the bridge traffic to roughly
// 42 KB/s. Hence decimate by 3.
//
// WHY THE FILTER MATTERS
// ----------------------
// Dropping every third sample without filtering first folds everything above
// 8 kHz back down into the audible band. Cymbals, sibilance and hiss would
// reappear as energy inside the vocal range, where they would be
// indistinguishable from singing — both to the level gate and to the pitch
// detector. So a low-pass runs first. A 3-tap average is not enough (barely
// 2.5 dB down at 8 kHz); this uses a windowed-sinc FIR, which is a few hundred
// thousand multiplies per second and inaudible in cost.
// =============================================================================

public final class MicFrames {

    private MicFrames() {}

    /** Rate the web layer runs pitch detection at. Nyquist 8 kHz. */
    public static final int TARGET_SAMPLE_RATE = 16000;

    /** Rate every Android device supports for capture, whatever else it offers. */
    public static final int FALLBACK_CAPTURE_RATE = 48000;

    // ─── Level ───────────────────────────────────────────────────────────────

    /**
     * Root-mean-square of a block, normalised to 0..1.
     *
     * Short.MIN_VALUE is -32768 while Short.MAX_VALUE is 32767, so dividing by
     * 32768 is what keeps a full-scale negative sample from exceeding 1.0.
     */
    public static double rms(short[] samples, int count) {
        if (count <= 0) return 0.0;
        double sum = 0.0;
        for (int i = 0; i < count; i++) {
            final double v = samples[i] / 32768.0;
            sum += v * v;
        }
        return Math.sqrt(sum / count);
    }

    // ─── Bridge encoding ─────────────────────────────────────────────────────

    /**
     * Packs samples as little-endian 16-bit PCM and base64s them.
     *
     * Little-endian because the web side reads the result with a DataView at
     * littleEndian = true, which is also what every actual device this runs on
     * uses natively. Writing it explicitly rather than relying on a
     * ByteBuffer's default order is what keeps the two halves agreeing.
     */
    public static String encodeBase64LE(short[] samples, int count) {
        final byte[] bytes = new byte[Math.max(0, count) * 2];
        for (int i = 0; i < count; i++) {
            final short s = samples[i];
            bytes[i * 2] = (byte) (s & 0xff);
            bytes[i * 2 + 1] = (byte) ((s >> 8) & 0xff);
        }
        return Base64.getEncoder().encodeToString(bytes);
    }

    // ─── Decimation ──────────────────────────────────────────────────────────

    /**
     * Low-pass-then-drop resampler, stateful across blocks.
     *
     * AudioRecord hands over whatever happened to be in the buffer, so block
     * boundaries fall wherever they fall. The filter history therefore has to
     * carry over between calls — a decimator that resets each block puts a
     * discontinuity into the signal at every boundary, which the pitch
     * detector reads as a transient.
     */
    public static final class Decimator {

        private final int factor;
        private final double[] taps;
        private final double[] history;
        private int historyPos;
        /** Counts input samples so output is taken every `factor`-th one. */
        private int phase;

        public Decimator(int factor, int tapCount) {
            if (factor < 1) throw new IllegalArgumentException("factor must be >= 1");
            if (tapCount < 1 || (tapCount & 1) == 0) {
                throw new IllegalArgumentException("tapCount must be odd and >= 1");
            }
            this.factor = factor;
            this.taps = designLowPass(tapCount, 0.5 / factor * 0.9);
            this.history = new double[tapCount];
            this.historyPos = 0;
            this.phase = 0;
        }

        /** Output samples a block of `count` inputs can produce, at most. */
        public int maxOutput(int count) {
            return count / factor + 1;
        }

        /**
         * Filters and decimates. Returns how many samples were written to
         * `out`, which must hold at least maxOutput(count).
         */
        public int process(short[] in, int count, short[] out) {
            int produced = 0;
            for (int i = 0; i < count; i++) {
                history[historyPos] = in[i] / 32768.0;
                historyPos = (historyPos + 1) % history.length;

                if (phase == 0) {
                    // Convolve with the history ring, newest sample first.
                    double acc = 0.0;
                    int h = historyPos - 1;
                    if (h < 0) h += history.length;
                    for (int t = 0; t < taps.length; t++) {
                        acc += taps[t] * history[h];
                        h--;
                        if (h < 0) h += history.length;
                    }
                    out[produced++] = clampToShort(acc);
                }
                phase = (phase + 1) % factor;
            }
            return produced;
        }

        /** Clears the filter history. For starting a fresh capture only. */
        public void reset() {
            java.util.Arrays.fill(history, 0.0);
            historyPos = 0;
            phase = 0;
        }
    }

    static short clampToShort(double normalised) {
        final double scaled = normalised * 32768.0;
        if (scaled >= 32767.0) return Short.MAX_VALUE;
        if (scaled <= -32768.0) return Short.MIN_VALUE;
        return (short) Math.round(scaled);
    }

    /**
     * Hamming-windowed sinc low-pass.
     *
     * @param tapCount  odd, so the filter has a whole-sample delay and does
     *                  not shift the signal by half a sample
     * @param cutoff    as a fraction of the sample rate (0.15 means 0.15 x Fs)
     */
    static double[] designLowPass(int tapCount, double cutoff) {
        final double[] taps = new double[tapCount];
        final int mid = tapCount / 2;
        double sum = 0.0;

        for (int i = 0; i < tapCount; i++) {
            final int n = i - mid;
            // sinc, with the removable singularity at n = 0 filled in
            final double sinc = (n == 0)
                ? 2.0 * cutoff
                : Math.sin(2.0 * Math.PI * cutoff * n) / (Math.PI * n);
            final double window = 0.54 - 0.46 * Math.cos(2.0 * Math.PI * i / (tapCount - 1));
            taps[i] = sinc * window;
            sum += taps[i];
        }

        // Normalise to unity gain at DC, so decimation does not change level.
        if (sum != 0.0) {
            for (int i = 0; i < tapCount; i++) taps[i] /= sum;
        }
        return taps;
    }
}
