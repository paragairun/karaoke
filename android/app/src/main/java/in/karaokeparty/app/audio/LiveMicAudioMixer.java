package in.karaokeparty.app.audio;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Bounded single-producer/single-consumer microphone PCM queue.
 *
 * AudioRecord is the only producer. The instrumental ExoPlayer audio
 * processor is the only consumer. Each side publishes one sequence update
 * per block, never per sample. Neither real-time thread waits for the other.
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

    // Producer-owned state for the 16 kHz compatibility fallback.
    private static float previousInput;
    private static boolean hasPreviousInput;
    private static volatile boolean producerResetRequested;

    // Consumer-owned interpolation and asynchronous clock-servo state.
    private static double readFraction;
    private static double filteredBufferedSamples = MIX_RATE * 0.030d;
    private static double clockCorrection;
    private static float micEnvelope = 1.0f;

    private static volatile boolean enabled;
    private static volatile boolean discardRequested;
    private static volatile float volume = 1.0f;
    private static volatile float musicVolume = 0.45f;

    // AudioProcessor timing telemetry. Updated once per output block.
    private static final AtomicLong processorCallbacks = new AtomicLong();
    private static final AtomicLong processorTotalNanos = new AtomicLong();
    private static final AtomicLong processorMaxNanos = new AtomicLong();
    private static final AtomicLong processorOverBudgetCallbacks = new AtomicLong();
    private static volatile int lastOutputRate;
    private static volatile int lastOutputFrames;

    private LiveMicAudioMixer() {}

    public static void setEnabled(boolean value) {
        if (!value) {
            discardRequested = true;
            producerResetRequested = true;
        }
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
    public static long processorCallbacks() { return processorCallbacks.get(); }
    public static long processorTotalNanos() { return processorTotalNanos.get(); }
    public static long processorMaxNanos() { return processorMaxNanos.get(); }
    public static long processorOverBudgetCallbacks() { return processorOverBudgetCallbacks.get(); }
    public static int lastOutputRate() { return lastOutputRate; }
    public static int lastOutputFrames() { return lastOutputFrames; }

    public static void resetPerformanceStats() {
        processorCallbacks.set(0);
        processorTotalNanos.set(0);
        processorMaxNanos.set(0);
        processorOverBudgetCallbacks.set(0);
        mixedSamples.set(0);
        underrunSamples.set(0);
        droppedSamples.set(0);
        lastOutputRate = 0;
        lastOutputFrames = 0;
    }

    /** Called once after each AudioProcessor block; never from the sample loop. */
    public static void recordProcessorTiming(long elapsedNanos, int frames, int sampleRate) {
        final long elapsed = Math.max(0L, elapsedNanos);
        processorCallbacks.incrementAndGet();
        processorTotalNanos.addAndGet(elapsed);
        lastOutputFrames = frames;
        lastOutputRate = sampleRate;

        long previous;
        do {
            previous = processorMaxNanos.get();
            if (elapsed <= previous) break;
        } while (!processorMaxNanos.compareAndSet(previous, elapsed));

        if (frames > 0 && sampleRate > 0) {
            final long blockBudgetNanos = (long) frames * 1_000_000_000L / sampleRate;
            if (elapsed > blockBudgetNanos) processorOverBudgetCallbacks.incrementAndGet();
        }
    }

    /**
     * Capture-thread block write. It snapshots the consumer cursor once,
     * writes as much of this block as fits, then publishes once. A full queue
     * drops the tail of the incoming block; it never evicts unread audio.
     */
    public static void offer(short[] pcm, int count, int sourceRate) {
        if (!enabled || pcm == null || count <= 0) return;

        if (producerResetRequested) {
            previousInput = 0f;
            hasPreviousInput = false;
            producerResetRequested = false;
        }

        if (sourceRate != MIX_RATE && sourceRate != 16000) {
            droppedSamples.addAndGet(count);
            return;
        }

        final long write = writeSequence.get();
        final long read = readSequence.get();
        final int free = (int) Math.max(0L, Math.min(CAPACITY, CAPACITY - (write - read)));
        if (free == 0) {
            droppedSamples.addAndGet(sourceRate == 16000 ? (long) count * 3L : count);
            if (sourceRate == 16000) {
                previousInput = pcm[count - 1] / 32768f;
                hasPreviousInput = true;
            }
            return;
        }

        int written = 0;
        if (sourceRate == MIX_RATE) {
            final int accepted = Math.min(count, free);
            for (int i = 0; i < accepted; i++) {
                ring[(int) ((write + written) % CAPACITY)] = pcm[i] / 32768f;
                written++;
            }
            previousInput = pcm[count - 1] / 32768f;
            hasPreviousInput = true;
            droppedSamples.addAndGet(count - accepted);
        } else {
            for (int i = 0; i < count; i++) {
                final float current = pcm[i] / 32768f;
                if (!hasPreviousInput) {
                    for (int phase = 0; phase < 3; phase++) {
                        if (written < free) {
                            ring[(int) ((write + written) % CAPACITY)] = current;
                            written++;
                        }
                    }
                    hasPreviousInput = true;
                } else {
                    final float delta = current - previousInput;
                    final float first = previousInput + delta / 3f;
                    final float second = previousInput + (2f * delta) / 3f;
                    if (written < free) {
                        ring[(int) ((write + written) % CAPACITY)] = first;
                        written++;
                    }
                    if (written < free) {
                        ring[(int) ((write + written) % CAPACITY)] = second;
                        written++;
                    }
                    if (written < free) {
                        ring[(int) ((write + written) % CAPACITY)] = current;
                        written++;
                    }
                }
                previousInput = current;
            }
            droppedSamples.addAndGet((long) count * 3L - written);
        }

        // Publish all samples written in this capture block together.
        if (written > 0) writeSequence.lazySet(write + written);
    }

    /** Mixes 16-bit PCM. Sequence counters are read/published once per block. */
    public static void mix(ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (2 * channels);
        final boolean mixMic = enabled;
        final float micGain = volume;
        final float musicGain = musicVolume;

        discardPendingSamplesIfRequested();
        long cursor = readSequence.get();
        final long publishedWrite = writeSequence.get();
        final long bufferedAtBlockStart = Math.max(0L, publishedWrite - cursor);
        final double step = updateMicClockStep(bufferedAtBlockStart, outputRate);
        long underruns = 0;

        for (int frame = 0; frame < frames; frame++) {
            final boolean micAvailable = cursor < publishedWrite;
            final float sample = mixMic ? nextSample(cursor, publishedWrite, step) : 0f;
            if (mixMic) {
                micEnvelope = approach(micEnvelope, micAvailable ? 1.0f : 0.0f, 1.0f / 240.0f);
                if (!micAvailable) underruns++;
            }
            final float mic = sample * micGain * micEnvelope;
            // nextSample advances the consumer cursor through this holder.
            // See the block-local cursor implementation below.
            for (int channel = 0; channel < channels; channel++) {
                final int music = Math.round(input.getShort() * musicGain);
                final int mixed = Math.round(music + mic * 32767f);
                output.putShort((short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, mixed)));
            }
            cursor = consumerCursor;
        }

        if (mixMic) readSequence.lazySet(cursor);
        if (underruns > 0) underrunSamples.addAndGet(underruns);
        mixedSamples.addAndGet(frames);
    }

    /** Mixes float PCM in the normalized [-1, 1] range. */
    public static void mixFloat(ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (4 * channels);
        final boolean mixMic = enabled;
        final float micGain = volume;
        final float musicGain = musicVolume;

        discardPendingSamplesIfRequested();
        long cursor = readSequence.get();
        final long publishedWrite = writeSequence.get();
        final long bufferedAtBlockStart = Math.max(0L, publishedWrite - cursor);
        final double step = updateMicClockStep(bufferedAtBlockStart, outputRate);
        long underruns = 0;

        for (int frame = 0; frame < frames; frame++) {
            final boolean micAvailable = cursor < publishedWrite;
            final float sample = mixMic ? nextSample(cursor, publishedWrite, step) : 0f;
            if (mixMic) {
                micEnvelope = approach(micEnvelope, micAvailable ? 1.0f : 0.0f, 1.0f / 240.0f);
                if (!micAvailable) underruns++;
            }
            final float mic = sample * micGain * micEnvelope;
            for (int channel = 0; channel < channels; channel++) {
                final float music = input.getFloat() * musicGain;
                output.putFloat(Math.max(-1f, Math.min(1f, music + mic * micGain)));
            }
            cursor = consumerCursor;
        }

        if (mixMic) readSequence.lazySet(cursor);
        if (underruns > 0) underrunSamples.addAndGet(underruns);
        mixedSamples.addAndGet(frames);
    }

    // Consumer-thread-only scratch cursor. readFraction is declared with the other consumer state.
    private static long consumerCursor;

    private static float nextSample(long cursor, long publishedWrite, double step) {
        // Never throw away fractional phase at a capture-block boundary or
        // during an underrun. The next capture block continues at this exact
        // position, preventing a repeated phase reset/click in the vocal.
        if (cursor >= publishedWrite) {
            consumerCursor = cursor;
            return 0f;
        }

        final long available = publishedWrite - cursor;
        final float first = ring[(int) (cursor % CAPACITY)];
        final float second = available > 1
                ? ring[(int) ((cursor + 1) % CAPACITY)] : first;
        final float value = first + (second - first) * (float) readFraction;

        readFraction += step;
        final long advance = (long) readFraction;
        if (advance > 0) {
            readFraction -= advance;
            consumerCursor = Math.min(publishedWrite, cursor + advance);
        } else {
            consumerCursor = cursor;
        }
        return value;
    }

    /**
     * A slow, bounded occupancy servo adjusts only the microphone read rate.
     * The instrumental/ExoPlayer clock remains the master clock. Filtering the
     * measured queue depth prevents block-to-block rate jumps from becoming
     * audible pitch modulation; the small proportional correction compensates
     * capture/playback clock drift while holding a 30 ms mic target.
     */
    private static double updateMicClockStep(long buffered, int outputRate) {
        final double target = MIX_RATE * 0.030d;
        filteredBufferedSamples += (buffered - filteredBufferedSamples) * 0.10d;
        final double error = filteredBufferedSamples - target;
        final double desiredCorrection = Math.max(-0.005d, Math.min(0.005d, error * 0.0000035d));
        clockCorrection += (desiredCorrection - clockCorrection) * 0.10d;
        final double nominalStep = outputRate > 0 ? (double) MIX_RATE / outputRate : 1d;
        return nominalStep * (1.0d + clockCorrection);
    }

    private static float approach(float value, float target, float amount) {
        if (value < target) return Math.min(target, value + amount);
        return Math.max(target, value - amount);
    }

    /** Consumer-only discard; control and producer threads never mutate readSequence. */
    private static void discardPendingSamplesIfRequested() {
        if (discardRequested) {
            readSequence.lazySet(writeSequence.get());
            readFraction = 0;
            filteredBufferedSamples = MIX_RATE * 0.030d;
            clockCorrection = 0d;
            micEnvelope = 1.0f;
            discardRequested = false;
        }
    }

    /** Test-only reset; call only after producer and consumer threads have stopped. */
    private static void clearBuffer() {
        long write = writeSequence.get();
        readSequence.set(write);
        readFraction = 0;
        consumerCursor = write;
        filteredBufferedSamples = MIX_RATE * 0.030d;
        clockCorrection = 0d;
        micEnvelope = 1.0f;
        previousInput = 0f;
        hasPreviousInput = false;
        producerResetRequested = false;
    }

    static void resetForTest() {
        enabled = false;
        volume = 1.0f;
        musicVolume = 0.45f;
        discardRequested = false;
        writeSequence.set(0);
        readSequence.set(0);
        clearBuffer();
        resetPerformanceStats();
    }
}
