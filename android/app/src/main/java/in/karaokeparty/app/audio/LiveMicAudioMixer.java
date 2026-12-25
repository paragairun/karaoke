package in.karaokeparty.app.audio;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Single-producer/single-consumer microphone PCM buffer shared by AudioRecord
 * and the instrumental ExoPlayer audio processor. Mic samples are resampled to
 * 48 kHz on the capture thread and consumed against the instrumental output
 * clock. The bounded buffer drops old samples on overrun rather than adding
 * unbounded latency.
 */
public final class LiveMicAudioMixer {
    private static final int MIX_RATE = 48000;
    private static final int CAPACITY = 4800; // 100 ms at 48 kHz; bound stale mic audio
    private static final float[] ring = new float[CAPACITY];

    private static int readIndex;
    private static int writeIndex;
    private static int size;
    private static float previousInput;
    private static boolean hasPreviousInput;
    private static double readFraction;
    private static boolean enabled;
    private static float volume = 1.0f;
    private static float musicVolume = 0.45f;
    private static long droppedSamples;
    private static long mixedSamples;

    private LiveMicAudioMixer() {}

    public static synchronized void setEnabled(boolean value) {
        enabled = value;
        clearBuffer();
    }

    public static synchronized boolean isEnabled() { return enabled; }

    public static synchronized void setVolume(float value) {
        volume = Math.max(0f, Math.min(1f, value));
    }

    public static synchronized float getVolume() { return volume; }
    public static synchronized void setMusicVolume(float value) {
        musicVolume = Math.max(0f, Math.min(1f, value));
    }
    public static synchronized float getMusicVolume() { return musicVolume; }
    public static synchronized int bufferedSamples() { return size; }
    public static synchronized long droppedSamples() { return droppedSamples; }
    public static synchronized long mixedSamples() { return mixedSamples; }

    /** Called only from AudioRecord's reader thread. */
    public static synchronized void offer(short[] pcm, int count, int sourceRate) {
        if (!enabled || pcm == null || count <= 0 || sourceRate <= 0) return;
        if (sourceRate == MIX_RATE) {
            for (int i = 0; i < count; i++) append(pcm[i] / 32768f);
            previousInput = pcm[count - 1] / 32768f;
            hasPreviousInput = true;
            return;
        }

        // AudioRecord currently opens at 16 kHz or 48 kHz. Linear interpolation
        // preserves the original timing while bringing both onto a 48 kHz ring.
        if (sourceRate == 16000) {
            for (int i = 0; i < count; i++) {
                float current = pcm[i] / 32768f;
                if (!hasPreviousInput) {
                    append(current);
                    append(current);
                    append(current);
                    hasPreviousInput = true;
                } else {
                    float delta = current - previousInput;
                    append(previousInput + delta / 3f);
                    append(previousInput + (2f * delta) / 3f);
                    append(current);
                }
                previousInput = current;
            }
        }
    }

    /** Mixes 16-bit PCM; called on ExoPlayer's audio sink thread. */
    public static synchronized void mix(
            ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (2 * channels);
        final double step = outputRate > 0 ? (double) MIX_RATE / outputRate : 1d;

        for (int frame = 0; frame < frames; frame++) {
            float mic = enabled ? nextSample(step) * volume : 0f;
            for (int channel = 0; channel < channels; channel++) {
                int music = Math.round(input.getShort() * musicVolume);
                int mixed = Math.round(music + mic * 32767f);
                output.putShort((short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, mixed)));
            }
        }
        mixedSamples += frames;
    }

    /** Mixes float PCM in the normalized [-1, 1] range. */
    public static synchronized void mixFloat(
            ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (4 * channels);
        final double step = outputRate > 0 ? (double) MIX_RATE / outputRate : 1d;

        for (int frame = 0; frame < frames; frame++) {
            float mic = enabled ? nextSample(step) * volume : 0f;
            for (int channel = 0; channel < channels; channel++) {
                float music = input.getFloat() * musicVolume;
                float mixed = Math.max(-1f, Math.min(1f, music + mic));
                output.putFloat(mixed);
            }
        }
        mixedSamples += frames;
    }

    private static float nextSample(double step) {
        if (size == 0) {
            readFraction = 0;
            return 0f;
        }
        if (size == 1) {
            float last = ring[readIndex];
            readIndex = (readIndex + 1) % CAPACITY;
            size = 0;
            readFraction = 0;
            return last;
        }
        int next = (readIndex + 1) % CAPACITY;
        float value = ring[readIndex] + (ring[next] - ring[readIndex]) * (float) readFraction;
        readFraction += step;
        int advance = (int) readFraction;
        readFraction -= advance;
        while (advance-- > 0 && size > 0) {
            readIndex = (readIndex + 1) % CAPACITY;
            size--;
        }
        return value;
    }

    private static void append(float value) {
        if (size == CAPACITY) {
            readIndex = (readIndex + 1) % CAPACITY;
            size--;
            droppedSamples++;
        }
        ring[writeIndex] = value;
        writeIndex = (writeIndex + 1) % CAPACITY;
        size++;
    }

    private static void clearBuffer() {
        readIndex = 0;
        writeIndex = 0;
        size = 0;
        readFraction = 0;
        previousInput = 0;
        hasPreviousInput = false;
    }

    /** Package-visible test reset; no production caller should need this. */
    static synchronized void resetForTest() {
        enabled = false;
        volume = 1.0f;
        musicVolume = 0.45f;
        droppedSamples = 0;
        mixedSamples = 0;
        clearBuffer();
    }
}
