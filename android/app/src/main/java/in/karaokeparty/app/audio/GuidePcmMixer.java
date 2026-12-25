package in.karaokeparty.app.audio;

import androidx.media3.common.C;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Bounded guide-stem PCM handoff. The guide decoder publishes PCM; the
 * instrumental output processor consumes it and is the only audible program
 * sink. Stereo is preserved rather than collapsed to mono.
 *
 * The output side applies a bounded occupancy servo to correct independent
 * decoder/output clock drift over long sessions.
 */
public final class GuidePcmMixer {
    private static final int CAPACITY = 9600; // approximately 200 ms at 48 kHz
    private static final int TARGET_BUFFER_MS = 35;
    private static final float[] leftRing = new float[CAPACITY];
    private static final float[] rightRing = new float[CAPACITY];
    private static final AtomicLong readSequence = new AtomicLong();
    private static final AtomicLong writeSequence = new AtomicLong();
    private static final AtomicLong droppedFrames = new AtomicLong();
    private static final AtomicLong underrunFrames = new AtomicLong();
    private static final AtomicLong resetSequence = new AtomicLong(-1L);
    private static volatile int sourceRate = 48000;
    private static volatile boolean enabled;
    private static volatile float volume = 0.30f;
    private static double readFraction;

    private GuidePcmMixer() {}

    public static void setEnabled(boolean value) {
        if (!value) reset();
        enabled = value;
    }

    public static void setVolume(float value) {
        volume = Math.max(0f, Math.min(1f, value));
    }

    public static int bufferedFrames() {
        return (int) Math.max(0L, Math.min(CAPACITY, writeSequence.get() - readSequence.get()));
    }

    public static long droppedFrames() { return droppedFrames.get(); }
    public static long underrunFrames() { return underrunFrames.get(); }

    /** Called by the guide decoder's audio-processing thread (single producer). */
    public static void offer(ByteBuffer pcm, int channels, int rate, int encoding) {
        if (!enabled || pcm == null || channels < 1 || channels > 8 || rate <= 0) return;
        if (encoding != C.ENCODING_PCM_16BIT && encoding != C.ENCODING_PCM_FLOAT) return;
        sourceRate = rate;
        final int bytesPerSample = encoding == C.ENCODING_PCM_FLOAT ? 4 : 2;
        final int frames = pcm.remaining() / (bytesPerSample * channels);
        if (frames <= 0) return;

        pcm.order(ByteOrder.LITTLE_ENDIAN);
        final long write = writeSequence.get();
        final long read = readSequence.get();
        final int free = (int) Math.max(0L, Math.min(CAPACITY, CAPACITY - (write - read)));
        final int accepted = Math.min(frames, free);
        final int base = pcm.position();
        for (int frame = 0; frame < accepted; frame++) {
            final int firstOffset = base + frame * channels * bytesPerSample;
            float left = 0f;
            float right = 0f;
            float leftWeight = 0f;
            float rightWeight = 0f;
            for (int channel = 0; channel < channels; channel++) {
                final float sample = readSample(
                        pcm, firstOffset + channel * bytesPerSample, encoding);
                if (channel == 0) { left += sample; leftWeight += 1f; }
                else if (channel == 1) { right += sample; rightWeight += 1f; }
                else if (channel == 2) {
                    left += sample * 0.7071f; right += sample * 0.7071f;
                    leftWeight += 0.7071f; rightWeight += 0.7071f;
                } else if (channel == 3) {
                    left += sample * 0.25f; right += sample * 0.25f;
                    leftWeight += 0.25f; rightWeight += 0.25f;
                } else if (channel == 4 || channel == 6) {
                    left += sample * 0.7071f; leftWeight += 0.7071f;
                } else {
                    right += sample * 0.7071f; rightWeight += 0.7071f;
                }
            }
            left = leftWeight > 1f ? left / leftWeight : left;
            right = channels == 1 ? left
                    : (rightWeight > 1f ? right / rightWeight : right);
            final int index = (int) ((write + frame) % CAPACITY);
            leftRing[index] = left;
            rightRing[index] = right;
        }
        if (accepted > 0) writeSequence.lazySet(write + accepted);
        if (accepted < frames) droppedFrames.addAndGet(frames - accepted);
        pcm.position(pcm.limit());
    }

    /** Mixes the guide into the final program buffer in place. */
    public static void mix(ByteBuffer output, int channels, int outputRate, int encoding) {
        if (!enabled || outputRate <= 0 || channels < 1) return;
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int bytesPerSample = encoding == C.ENCODING_PCM_FLOAT ? 4 : 2;
        final int frames = output.remaining() / (bytesPerSample * channels);
        final int base = output.position();
        long cursor = readSequence.get();
        final long requestedReset = resetSequence.get();
        final long publishedWrite = writeSequence.get();
        if (requestedReset >= 0L) {
            cursor = Math.max(cursor, Math.min(requestedReset, publishedWrite));
            readFraction = 0d;
            resetSequence.compareAndSet(requestedReset, -1L);
        }
        final long buffered = Math.max(0L, publishedWrite - cursor);
        final double target = Math.max(1d, sourceRate * TARGET_BUFFER_MS / 1000d);
        final double correction = buffered < target * 0.5d ? 0d : Math.max(-0.005d,
                Math.min(0.005d, (buffered - target) / (target * 200d)));
        final double step = ((double) sourceRate / outputRate) * (1d + correction);
        final float gain = volume;
        long underruns = 0;

        for (int frame = 0; frame < frames; frame++) {
            float guideLeft = 0f;
            float guideRight = 0f;
            if (cursor < publishedWrite) {
                final int firstIndex = (int) (cursor % CAPACITY);
                final long available = publishedWrite - cursor;
                final int secondIndex = available > 1
                        ? (int) ((cursor + 1) % CAPACITY) : firstIndex;
                guideLeft = interpolate(leftRing[firstIndex], leftRing[secondIndex], readFraction);
                guideRight = interpolate(rightRing[firstIndex], rightRing[secondIndex], readFraction);
                readFraction += step;
                final long advance = (long) readFraction;
                if (advance > 0) {
                    readFraction -= advance;
                    cursor = Math.min(publishedWrite, cursor + advance);
                }
            } else {
                underruns++;
                readFraction = 0d;
            }

            guideLeft *= gain;
            guideRight *= gain;
            for (int channel = 0; channel < channels; channel++) {
                final int offset = base + (frame * channels + channel) * bytesPerSample;
                final float guide = channels == 1
                        ? (guideLeft + guideRight) * 0.5f
                        : (channel % 2 == 0 ? guideLeft : guideRight);
                if (encoding == C.ENCODING_PCM_FLOAT) {
                    final float music = output.getFloat(offset);
                    output.putFloat(offset, Math.max(-1f, Math.min(1f, music + guide)));
                } else {
                    final int music = output.getShort(offset);
                    final int mixed = music + Math.round(guide * 32767f);
                    output.putShort(offset, (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, mixed)));
                }
            }
        }
        readSequence.lazySet(cursor);
        if (underruns > 0) underrunFrames.addAndGet(underruns);
    }

    private static float readSample(ByteBuffer pcm, int offset, int encoding) {
        return encoding == C.ENCODING_PCM_FLOAT
                ? pcm.getFloat(offset)
                : pcm.getShort(offset) / 32768f;
    }

    private static float interpolate(float first, float second, double fraction) {
        return first + (second - first) * (float) fraction;
    }

    /**
     * Requests a queue flush at the next output block. The target is a
     * published producer sequence, so samples written after this call remain
     * queued; the control thread never mutates the consumer cursor.
     */
    public static void reset() {
        resetSequence.set(writeSequence.get());
    }

    static void resetForTest() {
        enabled = false;
        volume = 0.30f;
        sourceRate = 48000;
        readSequence.set(0);
        writeSequence.set(0);
        droppedFrames.set(0);
        underrunFrames.set(0);
        readFraction = 0d;
        resetSequence.set(-1L);
    }
}
