package in.karaokeparty.app.audio;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Diagnostic no-drop SPSC microphone PCM queue.
 *
 * AudioRecord is the sole producer and the instrumental ExoPlayer processor is
 * the sole consumer. Each capture block is copied into an unbounded linked
 * block queue. The producer never waits for playback and never evicts or drops
 * queued microphone samples. If playback falls behind, vocal latency grows;
 * this is intentional for the temporary Live PA diagnostic experiment.
 */
public final class LiveMicAudioMixer {
    private static final int MIX_RATE = 48000;

    private static final class AudioBlock {
        final float[] samples;
        volatile AudioBlock next;
        AudioBlock(float[] samples) { this.samples = samples; }
    }

    // SPSC linked queue. queueTail is producer-owned; queueHead is consumer-owned.
    private static AudioBlock queueHead = new AudioBlock(new float[0]);
    private static AudioBlock queueTail = queueHead;
    private static final AtomicLong queuedSamples = new AtomicLong();
    private static final AtomicLong droppedSamples = new AtomicLong();
    private static final AtomicLong mixedSamples = new AtomicLong();
    private static final AtomicLong underrunSamples = new AtomicLong();

    // Consumer-owned current block and interpolation state.
    private static AudioBlock consumerBlock;
    private static int consumerOffset;
    private static double readFraction;
    private static double filteredBufferedSamples = MIX_RATE * 0.030d;
    private static double clockCorrection;
    private static float micEnvelope = 1.0f;

    // Producer-owned state for the 16 kHz compatibility fallback.
    private static float previousInput;
    private static boolean hasPreviousInput;
    private static volatile boolean producerResetRequested;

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

    /** Current queued vocal samples, including the partially consumed block. */
    public static int bufferedSamples() {
        return (int) Math.min(Integer.MAX_VALUE, Math.max(0L, queuedSamples.get()));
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
     * Capture-thread write. Every supported-rate sample is copied and enqueued.
     * There is no fixed capacity, eviction, or wait for the playback consumer.
     */
    public static void offer(short[] pcm, int count, int sourceRate) {
        if (!enabled || pcm == null || count <= 0) return;

        if (producerResetRequested) {
            previousInput = 0f;
            hasPreviousInput = false;
            producerResetRequested = false;
        }

        if (sourceRate == MIX_RATE) {
            final float[] converted = new float[count];
            for (int i = 0; i < count; i++) converted[i] = pcm[i] / 32768f;
            enqueue(converted);
            previousInput = pcm[count - 1] / 32768f;
            hasPreviousInput = true;
            return;
        }

        if (sourceRate == 16000) {
            final float[] converted = new float[count * 3];
            int written = 0;
            for (int i = 0; i < count; i++) {
                final float current = pcm[i] / 32768f;
                if (!hasPreviousInput) {
                    converted[written++] = current;
                    converted[written++] = current;
                    converted[written++] = current;
                    hasPreviousInput = true;
                } else {
                    final float delta = current - previousInput;
                    converted[written++] = previousInput + delta / 3f;
                    converted[written++] = previousInput + (2f * delta) / 3f;
                    converted[written++] = current;
                }
                previousInput = current;
            }
            enqueue(converted);
            return;
        }

        // The capture plugin currently accepts only 48 kHz and 16 kHz. Keep
        // unsupported formats visible in the drop counter rather than silently
        // misinterpreting their sample rate.
        droppedSamples.addAndGet(count);
    }

    /** Publish one complete converted capture block. Producer never waits. */
    private static void enqueue(float[] samples) {
        if (samples.length == 0) return;
        final AudioBlock block = new AudioBlock(samples);
        queueTail.next = block;
        queueTail = block;
        queuedSamples.addAndGet(samples.length);
    }

    private static boolean ensureConsumerSample() {
        if (consumerBlock != null && consumerOffset < consumerBlock.samples.length) return true;
        final AudioBlock next = queueHead.next;
        if (next == null) {
            consumerBlock = null;
            consumerOffset = 0;
            return false;
        }
        queueHead = next;
        consumerBlock = next;
        consumerOffset = 0;
        return true;
    }

    private static float nextSample(double step) {
        if (!ensureConsumerSample()) return 0f;

        final float first = consumerBlock.samples[consumerOffset];
        final AudioBlock followingBlock = consumerBlock.next;
        final float second;
        if (consumerOffset + 1 < consumerBlock.samples.length) {
            second = consumerBlock.samples[consumerOffset + 1];
        } else if (followingBlock != null && followingBlock.samples.length > 0) {
            second = followingBlock.samples[0];
        } else {
            second = first;
        }

        final float value = first + (second - first) * (float) readFraction;
        readFraction += step;
        final int advance = (int) readFraction;
        if (advance > 0) {
            readFraction -= advance;
            for (int i = 0; i < advance; i++) {
                if (!ensureConsumerSample()) break;
                consumerOffset++;
                queuedSamples.decrementAndGet();
            }
        }
        return value;
    }

    /** Mixes 16-bit PCM. */
    public static void mix(ByteBuffer input, ByteBuffer output, int channels, int outputRate) {
        input.order(ByteOrder.LITTLE_ENDIAN);
        output.order(ByteOrder.LITTLE_ENDIAN);
        final int frames = input.remaining() / (2 * channels);
        final boolean mixMic = enabled;
        final float micGain = volume;
        final float musicGain = musicVolume;

        discardPendingSamplesIfRequested();
        final double step = updateMicClockStep(queuedSamples.get(), outputRate);
        long underruns = 0;

        for (int frame = 0; frame < frames; frame++) {
            final boolean micAvailable = mixMic && ensureConsumerSample();
            final float sample = mixMic ? nextSample(step) : 0f;
            if (mixMic) {
                micEnvelope = approach(micEnvelope, micAvailable ? 1.0f : 0.0f, 1.0f / 240.0f);
                if (!micAvailable) underruns++;
            }
            final float mic = sample * micGain * micEnvelope;
            for (int channel = 0; channel < channels; channel++) {
                final int music = Math.round(input.getShort() * musicGain);
                final int mixed = Math.round(music + mic * 32767f);
                output.putShort((short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, mixed)));
            }
        }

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
        final double step = updateMicClockStep(queuedSamples.get(), outputRate);
        long underruns = 0;

        for (int frame = 0; frame < frames; frame++) {
            final boolean micAvailable = mixMic && ensureConsumerSample();
            final float sample = mixMic ? nextSample(step) : 0f;
            if (mixMic) {
                micEnvelope = approach(micEnvelope, micAvailable ? 1.0f : 0.0f, 1.0f / 240.0f);
                if (!micAvailable) underruns++;
            }
            final float mic = sample * micGain * micEnvelope;
            for (int channel = 0; channel < channels; channel++) {
                final float music = input.getFloat() * musicGain;
                output.putFloat(Math.max(-1f, Math.min(1f, music + mic)));
            }
        }

        if (underruns > 0) underrunSamples.addAndGet(underruns);
        mixedSamples.addAndGet(frames);
    }

    /**
     * A slow, bounded occupancy servo adjusts only the microphone read rate.
     * The instrumental/ExoPlayer clock remains the master clock. During this
     * diagnostic run, any accumulated queue is retained rather than discarded.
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

    /** Consumer-only discard when Live PA is switched off or capture stops. */
    private static void discardPendingSamplesIfRequested() {
        if (discardRequested) {
            while (queueHead.next != null) queueHead = queueHead.next;
            queueTail = queueHead;
            consumerBlock = null;
            consumerOffset = 0;
            queuedSamples.set(0);
            readFraction = 0;
            filteredBufferedSamples = MIX_RATE * 0.030d;
            clockCorrection = 0d;
            micEnvelope = 1.0f;
            discardRequested = false;
        }
    }

    /** Test-only reset; call only after producer and consumer threads have stopped. */
    private static void clearBuffer() {
        queueHead = new AudioBlock(new float[0]);
        queueTail = queueHead;
        consumerBlock = null;
        consumerOffset = 0;
        queuedSamples.set(0);
        readFraction = 0;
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
        clearBuffer();
        resetPerformanceStats();
    }
}
