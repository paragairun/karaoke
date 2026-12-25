package in.karaokeparty.app.audio;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Single-producer/single-consumer microphone PCM buffer shared by AudioRecord
 * and the instrumental ExoPlayer audio processor.
 *
 * The capture thread is the sole producer and ExoPlayer's audio thread is the
 * sole consumer. The ring uses sequence counters instead of a shared monitor:
 * neither real-time thread can block waiting for the other while Bluetooth
 * playback is being mixed. When full, the producer drops incoming samples. Only the consumer advances
 * the read sequence, preserving strict SPSC ownership without real-time CAS contention.
 */
public final class LiveMicAudioMixer {
    private static final int MIX_RATE = 48000;
    private static final int CAPACITY = 4800; // 100 ms at 48 kHz
    private static final float[] ring = new float[CAPACITY];

    private static final AtomicLong readSequence = new AtomicLong();
    private static final AtomicLong writeSequence = new AtomicLong();
    private static final AtomicLong droppedSamples = new AtomicLong();
    private static final AtomicLong mixedSamples = new AtomicLong();
    private static final AtomicLong underrunSamples = new AtomicLong();

    // Producer-owned resampler state.
    private static float previousInput;
    private static boolean hasPreviousInput;
    // Consumer-owned resampler state.
    private static double readFraction;

    private static volatile boolean enabled;
    private static volatile boolean discardRequested;
    private static volatile float volume = 1.0f;
    private static volatile float musicVolume = 0.45f;

    private LiveMicAudioMixer() {}

    public static void setEnabled(boolean value) {
        if (!value) discardRequested = true;
        enabled = value;
    }

    public static boolean isEnabled() { return enabled; }

    public static void setVolume(float value) {
        volume = Math.max(0f, Math.min(1f, value));
    }

    public static float getVolume() { return volume; }
    public static void setMusicVolume(float value) {
        musicVolume = Math.max(0f, Math.min(1f, value));
    }
    public static float getMusicVolume() { return musicVolume; }

    public static int bufferedSamples() {
        long buffered = writeSequence.get() - readSequence.get();
        return (int) Math.max(0L, Math.min(CAPACITY, buffered));
    }
    public static long droppedSamples() { return droppedSamples.get(); }
    public static long mixedSamples() { return mixedSamples.get(); }
    public static long underrunSamples() { return underrunSamples.get(); }

    /** Called only from AudioRecord's reader thread; never waits for the mixer. */
    public static void offer(short[] pcm, int count, int sourceRate) {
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

    /** Mixes 16-bit PCM on ExoPlayer's audio thread without taking a producer lock. */
    public static void mix(
            ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (2 * channels);
        final double step = outputRate > 0 ? (double) MIX_RATE / outputRate : 1d;
        final boolean mixMic = enabled;
        final float micGain = volume;
        final float musicGain = musicVolume;
        discardPendingSamplesIfRequested();

        for (int frame = 0; frame < frames; frame++) {
            float mic = mixMic ? nextSample(step) * micGain : 0f;
            for (int channel = 0; channel < channels; channel++) {
                int music = Math.round(input.getShort() * musicGain);
                int mixed = Math.round(music + mic * 32767f);
                output.putShort((short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, mixed)));
            }
        }
        mixedSamples.addAndGet(frames);
    }

    /** Mixes float PCM in the normalized [-1, 1] range. */
    public static void mixFloat(
            ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (4 * channels);
        final double step = outputRate > 0 ? (double) MIX_RATE / outputRate : 1d;
        final boolean mixMic = enabled;
        final float micGain = volume;
        final float musicGain = musicVolume;
        discardPendingSamplesIfRequested();

        for (int frame = 0; frame < frames; frame++) {
            float mic = mixMic ? nextSample(step) * micGain : 0f;
            for (int channel = 0; channel < channels; channel++) {
                float music = input.getFloat() * musicGain;
                float mixed = Math.max(-1f, Math.min(1f, music + mic));
                output.putFloat(mixed);
            }
        }
        mixedSamples.addAndGet(frames);
    }

    /** Consumer-only discard; control and producer threads never mutate readSequence. */
    private static void discardPendingSamplesIfRequested() {
        if (discardRequested) {
            readSequence.lazySet(writeSequence.get());
            readFraction = 0;
            discardRequested = false;
        }
    }

    /** Consumer-only read. An empty ring contributes silence without blocking. */
    private static float nextSample(double step) {
        final long read = readSequence.get();
        final long write = writeSequence.get();
        final long available = write - read;
        if (available <= 0) {
            readFraction = 0;
            underrunSamples.incrementAndGet();
            return 0f;
        }

        final float first = ring[(int) (read % CAPACITY)];
        final float value;
        if (available == 1) {
            value = first;
            readFraction = 0;
            readSequence.lazySet(read + 1);
            return value;
        }

        final float second = ring[(int) ((read + 1) % CAPACITY)];
        value = first + (second - first) * (float) readFraction;
        readFraction += step;
        long advance = (long) readFraction;
        readFraction -= advance;
        if (advance > 0) {
            long target = Math.min(write, read + advance);
            readSequence.lazySet(target);
        }
        return value;
    }

    /** Producer-only append. A full ring drops the incoming sample without touching consumer state. */
    private static void append(float value) {
        long write = writeSequence.get();
        long read = readSequence.get();
        if (write - read >= CAPACITY) {
            droppedSamples.incrementAndGet();
            return;
        }
        ring[(int) (write % CAPACITY)] = value;
        // Publish the sample only after its slot has been written.
        writeSequence.lazySet(write + 1);
    }

    /** Test-only reset; call only after producer and consumer threads have stopped. */
    private static void clearBuffer() {
        long write = writeSequence.get();
        readSequence.set(write);
        readFraction = 0;
        previousInput = 0;
        hasPreviousInput = false;
    }

    /** Package-visible test reset; no production caller should need this. */
    static void resetForTest() {
        enabled = false;
        volume = 1.0f;
        musicVolume = 0.45f;
        droppedSamples.set(0);
        mixedSamples.set(0);
        underrunSamples.set(0);
        discardRequested = false;
        writeSequence.set(0);
        readSequence.set(0);
        clearBuffer();
    }
}
