package in.karaokeparty.app.mic;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.Arrays;
import java.util.Base64;

import org.junit.Test;

/**
 * JVM unit tests for the microphone signal path. Run with:
 *
 *     cd android && ./gradlew :app:test
 *
 * These exist because the rest of the plugin cannot be tested without a
 * device, so everything that can be wrong in an interesting way was pushed
 * into MicFrames, which has no Android imports and runs on a plain JDK.
 */
public class MicFramesTest {

    // ─── Helpers ─────────────────────────────────────────────────────────────

    /** A sine at `hz`, `n` samples at `rate`, as 16-bit PCM. */
    private static short[] tone(double hz, int rate, int n, double amp) {
        short[] s = new short[n];
        for (int i = 0; i < n; i++) {
            s[i] = (short) Math.round(amp * 32767 * Math.sin(2 * Math.PI * hz * i / rate));
        }
        return s;
    }

    /**
     * Dominant frequency by zero-crossing rate.
     *
     * Not autocorrelation: for a pure sine the correlation peaks equally at
     * every multiple of the period, so taking the strongest lag reports a
     * sub-harmonic — it picked 440/8 = 55 Hz while the signal was perfectly
     * fine. Sign changes have no such ambiguity on the clean tones used here.
     */
    private static double dominantHz(short[] s, int n, int rate) {
        int crossings = 0;
        for (int i = 1; i < n; i++) {
            if ((s[i - 1] < 0 && s[i] >= 0) || (s[i - 1] >= 0 && s[i] < 0)) crossings++;
        }
        return (crossings / 2.0) / ((double) n / rate);
    }

    // ─── Level ───────────────────────────────────────────────────────────────

    @Test
    public void silenceReadsAsZero() {
        assertEquals(0.0, MicFrames.rms(new short[]{0, 0, 0, 0}, 4), 1e-12);
    }

    @Test
    public void fullScaleStaysWithinUnity() {
        // Short.MIN_VALUE is -32768 against a +32767 maximum, so dividing by
        // 32768 is what stops a full-scale negative sample exceeding 1.0 and
        // pushing every downstream threshold out of range.
        short[] square = {Short.MAX_VALUE, Short.MIN_VALUE, Short.MAX_VALUE, Short.MIN_VALUE};
        double rms = MicFrames.rms(square, 4);
        assertTrue("rms=" + rms, rms > 0.99 && rms <= 1.0);
    }

    @Test
    public void fullScaleSineReadsRootTwoOverTwo() {
        assertEquals(0.7071, MicFrames.rms(tone(440, 16000, 16000, 1.0), 16000), 0.01);
    }

    @Test
    public void emptyBlockReadsZeroNotNaN() {
        assertEquals(0.0, MicFrames.rms(new short[0], 0), 0.0);
    }

    // ─── Bridge encoding ─────────────────────────────────────────────────────

    @Test
    public void packsLittleEndian() {
        // The web side reads these bytes with a DataView at littleEndian=true.
        // 0x0102 becomes 02 01; -2 is 0xFFFE and becomes FE FF.
        byte[] out = Base64.getDecoder().decode(MicFrames.encodeBase64LE(new short[]{0x0102, -2}, 2));
        assertArrayEquals(new byte[]{0x02, 0x01, (byte) 0xfe, (byte) 0xff}, out);
    }

    @Test
    public void emptyBlockEncodesToEmptyString() {
        assertEquals("", MicFrames.encodeBase64LE(new short[0], 0));
    }

    // ─── Filter design ───────────────────────────────────────────────────────

    @Test
    public void filterHasUnityGainAtDC() {
        // Without this, decimating would change the level and every threshold
        // in the scorer would be calibrated against the wrong signal.
        double sum = 0;
        for (double t : MicFrames.designLowPass(31, 0.15)) sum += t;
        assertEquals(1.0, sum, 1e-9);
    }

    @Test
    public void filterIsSymmetric() {
        double[] taps = MicFrames.designLowPass(31, 0.15);
        for (int i = 0; i < taps.length / 2; i++) {
            assertEquals(taps[i], taps[taps.length - 1 - i], 1e-12);
        }
    }

    // ─── Decimation ──────────────────────────────────────────────────────────

    @Test
    public void producesOneThirdAsManySamples() {
        MicFrames.Decimator d = new MicFrames.Decimator(3, 31);
        short[] in = tone(440, 48000, 48000, 0.5);
        short[] out = new short[d.maxOutput(in.length)];
        assertEquals(16000, d.process(in, in.length, out), 1);
    }

    @Test
    public void aSungNoteSurvivesDecimation() {
        MicFrames.Decimator d = new MicFrames.Decimator(3, 31);
        short[] in = tone(440, 48000, 48000, 0.5);
        short[] out = new short[d.maxOutput(in.length)];
        int n = d.process(in, in.length, out);
        assertEquals(440.0, dominantHz(out, n, MicFrames.TARGET_SAMPLE_RATE), 6.0);
    }

    @Test
    public void levelIsPreservedThroughDecimation() {
        MicFrames.Decimator d = new MicFrames.Decimator(3, 31);
        short[] in = tone(440, 48000, 48000, 0.5);
        short[] out = new short[d.maxOutput(in.length)];
        int n = d.process(in, in.length, out);
        assertEquals(MicFrames.rms(in, in.length), MicFrames.rms(out, n), 0.02);
    }

    @Test
    public void highFrequencyDoesNotAliasIntoTheVoiceBand() {
        // THE REASON THE FILTER EXISTS. Dropping every third sample without
        // filtering folds 12 kHz down to 4 kHz, straight into the band the
        // level gate and the pitch detector work in — where cymbals and
        // sibilance become indistinguishable from singing.
        MicFrames.Decimator d = new MicFrames.Decimator(3, 31);
        short[] in = tone(12000, 48000, 48000, 0.5);
        short[] out = new short[d.maxOutput(in.length)];
        int n = d.process(in, in.length, out);
        double leaked = MicFrames.rms(out, n);
        assertTrue("12 kHz leaked through at rms=" + leaked, leaked < 0.01);
    }

    @Test
    public void blockBoundariesDoNotShowUpInTheSignal() {
        // AudioRecord delivers whatever happened to be in the buffer, so block
        // sizes are arbitrary. A decimator that resets its history each block
        // puts a step at every boundary, and the pitch detector reads each one
        // as a transient.
        short[] sig = tone(440, 48000, 9000, 0.5);

        MicFrames.Decimator whole = new MicFrames.Decimator(3, 31);
        short[] wholeOut = new short[whole.maxOutput(sig.length)];
        int wn = whole.process(sig, sig.length, wholeOut);

        MicFrames.Decimator split = new MicFrames.Decimator(3, 31);
        short[] a = new short[split.maxOutput(3000)];
        short[] b = new short[split.maxOutput(6000)];
        int an = split.process(Arrays.copyOfRange(sig, 0, 3000), 3000, a);
        int bn = split.process(Arrays.copyOfRange(sig, 3000, 9000), 6000, b);

        assertEquals(wn, an + bn);
        for (int i = 0; i < an; i++) assertEquals("sample " + i, wholeOut[i], a[i]);
        for (int i = 0; i < bn; i++) assertEquals("sample " + (an + i), wholeOut[an + i], b[i]);
    }

    @Test
    public void resetClearsHistorySoACaptureStartsClean() {
        MicFrames.Decimator d = new MicFrames.Decimator(3, 31);
        short[] loud = tone(440, 48000, 3000, 0.9);
        short[] out = new short[d.maxOutput(3000)];
        d.process(loud, 3000, out);

        d.reset();
        short[] silence = new short[3000];
        int n = d.process(silence, 3000, out);
        assertEquals("the previous capture bled into the new one",
            0.0, MicFrames.rms(out, n), 1e-9);
    }

    // ─── Guards ──────────────────────────────────────────────────────────────

    @Test
    public void rejectsAnEvenTapCount() {
        // An even-length FIR delays by half a sample, which puts the decimated
        // signal out of step with the level measured on the full-rate block.
        try {
            new MicFrames.Decimator(3, 30);
            fail("an even tap count should be rejected");
        } catch (IllegalArgumentException expected) { /* as designed */ }
    }

    @Test
    public void rejectsAZeroFactor() {
        try {
            new MicFrames.Decimator(0, 31);
            fail("a zero factor should be rejected");
        } catch (IllegalArgumentException expected) { /* as designed */ }
    }

    @Test
    public void clampsRatherThanWrappingAround() {
        // Wrapping would turn a loud passage into violent noise, since a
        // positive overflow becomes a large negative sample.
        assertEquals(Short.MAX_VALUE, MicFrames.clampToShort(2.0));
        assertEquals(Short.MIN_VALUE, MicFrames.clampToShort(-2.0));
    }
}
