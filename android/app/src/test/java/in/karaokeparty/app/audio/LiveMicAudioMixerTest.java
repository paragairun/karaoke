package in.karaokeparty.app.audio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

import org.junit.After;
import org.junit.Test;

public class LiveMicAudioMixerTest {
    @After public void tearDown() { LiveMicAudioMixer.resetForTest(); }

    @Test public void mixesMicrophoneIntoInstrumentalWithIndependentGains() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setVolume(0.5f);
        LiveMicAudioMixer.setMusicVolume(0.5f);
        short[] mic = new short[1600];
        java.util.Arrays.fill(mic, (short) 10000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);

        ByteBuffer input = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 32; i++) input.putShort((short) 5000);
        input.flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();

        assertTrue(output.getShort() > 7000);
        assertEquals(32, LiveMicAudioMixer.mixedSamples());
    }

    @Test public void disabledMixerLeavesInstrumentalUnchanged() {
        LiveMicAudioMixer.setMusicVolume(1.0f);
        LiveMicAudioMixer.setEnabled(false);
        ByteBuffer input = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) input.putShort((short) 1234);
        input.flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();
        for (int i = 0; i < 4; i++) assertEquals(1234, output.getShort());
    }

    @Test public void musicGainRemainsIndependentWhenLivePAMuted() {
        LiveMicAudioMixer.setMusicVolume(0.5f);
        LiveMicAudioMixer.setEnabled(false);
        ByteBuffer input = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        input.putShort((short) 1000).putShort((short) -1000).flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();
        assertEquals(500, output.getShort());
        assertEquals(-500, output.getShort());
    }

    @Test public void sixteenKhzCaptureIsExpandedToMixerRate() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[160];
        java.util.Arrays.fill(mic, (short) 4000);
        LiveMicAudioMixer.offer(mic, mic.length, 16000);
        assertEquals(480, LiveMicAudioMixer.bufferedSamples());
    }

    @Test public void underrunOutputsSilenceForMicAndRecoversOnNextSamples() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setMusicVolume(1.0f);
        ByteBuffer input = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) input.putShort((short) 2000);
        input.flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();
        for (int i = 0; i < 4; i++) assertEquals(2000, output.getShort());

        short[] mic = new short[8];
        java.util.Arrays.fill(mic, (short) 4000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        assertTrue(LiveMicAudioMixer.bufferedSamples() > 0);

        ByteBuffer nextInput = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer nextOutput = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) nextInput.putShort((short) 2000);
        nextInput.flip();
        LiveMicAudioMixer.mix(nextInput, nextOutput, 1, 48000);
        nextOutput.flip();
        assertTrue(nextOutput.getShort() > 2000);
    }

    @Test public void saturatesInsteadOfWrappingWhenMixedSignalExceedsPcmRange() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setMusicVolume(1.0f);
        LiveMicAudioMixer.setVolume(1.0f);
        short[] mic = new short[16];
        java.util.Arrays.fill(mic, (short) 30000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        ByteBuffer input = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) input.putShort((short) 30000);
        input.flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();
        for (int i = 0; i < 4; i++) assertEquals(Short.MAX_VALUE, output.getShort());
    }

    @Test public void disablingAndReenablingClearsOldMicrophoneAudio() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[20];
        java.util.Arrays.fill(mic, (short) 5000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        assertEquals(20, LiveMicAudioMixer.bufferedSamples());
        LiveMicAudioMixer.setEnabled(false);
        ByteBuffer drainInput = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer drainOutput = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        drainInput.putShort((short) 0).putShort((short) 0).flip();
        LiveMicAudioMixer.mix(drainInput, drainOutput, 1, 48000);
        assertEquals(0, LiveMicAudioMixer.bufferedSamples());
        LiveMicAudioMixer.setEnabled(true);
        assertEquals(0, LiveMicAudioMixer.bufferedSamples());
    }

    @Test public void overrunDropsIncomingSamplesWithoutAdvancingConsumerSequence() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[12000];
        for (int i = 0; i < mic.length; i++) mic[i] = (short) (i % 30000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        assertEquals(4800, LiveMicAudioMixer.bufferedSamples());
        assertEquals(7200, LiveMicAudioMixer.droppedSamples());

        // The oldest 100 ms remains intact; the producer never evicts it.
        ByteBuffer input = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        input.putShort((short) 0).putShort((short) 1).flip();
        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();
        assertEquals(0, output.getShort());
        assertEquals(1, output.getShort());
        assertEquals(4798, LiveMicAudioMixer.bufferedSamples());
    }
    @Test public void emptyCaptureQueueCountsMicUnderrunFramesWithoutBlockingMusic() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setMusicVolume(1.0f);
        ByteBuffer input = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 8; i++) input.putShort((short) 2400);
        input.flip();

        LiveMicAudioMixer.mix(input, output, 1, 48000);
        output.flip();

        for (int i = 0; i < 8; i++) assertEquals(2400, output.getShort());
        assertEquals(8, LiveMicAudioMixer.underrunSamples());
    }


    @Test public void lowMicBufferSlowsConsumptionSoCaptureCanRecover() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setVolume(1.0f);
        LiveMicAudioMixer.setMusicVolume(0.0f);

        short[] mic = new short[500];
        java.util.Arrays.fill(mic, (short) 8000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);

        ByteBuffer music = ByteBuffer.allocate(960).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(960).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 480; i++) music.putShort((short) 0);
        music.flip();

        LiveMicAudioMixer.mix(music, output, 1, 48000);

        // With the old <50%-of-target dead zone, exactly 480 samples were
        // consumed and only 20 remained. The active low-buffer correction
        // must retain measurably more mic audio for the next output block.
        assertTrue("low-buffer correction must slow mic consumption",
                LiveMicAudioMixer.bufferedSamples() > 20);
    }


    @Test public void fractionalResamplerPhaseSurvivesCaptureUnderrun() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setVolume(1.0f);
        LiveMicAudioMixer.setMusicVolume(0.0f);

        // At 32 kHz output, the mic consumer advances by 1.5 source samples.
        // One sample leaves a half-sample phase exactly at the queue boundary.
        LiveMicAudioMixer.offer(new short[]{4000}, 1, 48000);
        ByteBuffer music = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer firstOutput = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        music.putShort((short) 0).flip();
        LiveMicAudioMixer.mix(music, firstOutput, 1, 32000);

        // An empty callback must not reset the half-sample phase.
        ByteBuffer emptyMusic = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer emptyOutput = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        emptyMusic.putShort((short) 0).flip();
        LiveMicAudioMixer.mix(emptyMusic, emptyOutput, 1, 32000);

        LiveMicAudioMixer.offer(new short[]{8000, 12000}, 2, 48000);
        ByteBuffer nextMusic = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer nextOutput = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        nextMusic.putShort((short) 0).flip();
        LiveMicAudioMixer.mix(nextMusic, nextOutput, 1, 32000);
        nextOutput.flip();

        // The preserved half phase interpolates 8000 and 12000 to 10000.
        final short recoveredSample = nextOutput.getShort();
        assertTrue(recoveredSample >= 9900 && recoveredSample <= 10000);
    }

    @Test public void processorTimingRecordsBlockBudgetOverruns() {
        LiveMicAudioMixer.recordProcessorTiming(3_000_000L, 96, 48000);
        LiveMicAudioMixer.recordProcessorTiming(1_000_000L, 96, 48000);

        assertEquals(2, LiveMicAudioMixer.processorCallbacks());
        assertEquals(4_000_000L, LiveMicAudioMixer.processorTotalNanos());
        assertEquals(3_000_000L, LiveMicAudioMixer.processorMaxNanos());
        assertEquals(1, LiveMicAudioMixer.processorOverBudgetCallbacks());
        assertEquals(48000, LiveMicAudioMixer.lastOutputRate());
        assertEquals(96, LiveMicAudioMixer.lastOutputFrames());
    }

    @Test public void fullRateCapturePreservesSampleSequenceWithoutUpsampling() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setVolume(1.0f);
        LiveMicAudioMixer.setMusicVolume(0.0f);
        short[] mic = {0, 8192, -8192, 4096};
        LiveMicAudioMixer.offer(mic, mic.length, 48000);

        ByteBuffer music = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        music.putShort((short) 0).putShort((short) 0).putShort((short) 0).putShort((short) 0).flip();
        LiveMicAudioMixer.mix(music, output, 1, 48000);
        output.flip();

        // The bounded clock servo may apply a sub-0.01% correction even
        // at the nominal 48 kHz rate. Allow one PCM least-significant bit
        // while still proving there is no 3x upsampling or sample reordering.
        for (short expected : mic) assertEquals(expected, output.getShort(), 1);
    }

    @Test public void fullRateCaptureIsPublishedAsOneBoundedBlock() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[768];
        java.util.Arrays.fill(mic, (short) 6000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);

        assertEquals(768, LiveMicAudioMixer.bufferedSamples());
        assertEquals(0, LiveMicAudioMixer.droppedSamples());
    }

    @Test public void livePaMicGainDefaultsToFullScale() {
        assertEquals(1.0f, LiveMicAudioMixer.getVolume(), 0.0001f);
    }

    @Test public void floatPcmPassesThroughWithIndependentMusicGain() {
        LiveMicAudioMixer.setMusicVolume(0.5f);
        LiveMicAudioMixer.setEnabled(false);
        ByteBuffer input = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        input.putFloat(0.8f).putFloat(-0.8f).flip();
        LiveMicAudioMixer.mixFloat(input, output, 1, 48000);
        output.flip();
        assertEquals(0.4f, output.getFloat(), 0.0001f);
        assertEquals(-0.4f, output.getFloat(), 0.0001f);
    }

    @Test public void floatPcmMixesMicrophoneAndClampsWithoutWrapping() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setMusicVolume(1.0f);
        LiveMicAudioMixer.setVolume(1.0f);
        short[] mic = new short[8];
        java.util.Arrays.fill(mic, (short) 30000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        ByteBuffer input = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) input.putFloat(0.5f);
        input.flip();
        LiveMicAudioMixer.mixFloat(input, output, 1, 48000);
        output.flip();
        for (int i = 0; i < 4; i++) assertEquals(1.0f, output.getFloat(), 0.0001f);
    }


    @Test public void floatPcmAppliesMicrophoneGainExactlyOnce() {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setVolume(0.5f);
        LiveMicAudioMixer.setMusicVolume(0.0f);
        short[] mic = new short[8];
        java.util.Arrays.fill(mic, (short) 10000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);

        ByteBuffer input = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer output = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 4; i++) input.putFloat(0.0f);
        input.flip();
        LiveMicAudioMixer.mixFloat(input, output, 1, 48000);
        output.flip();

        assertEquals(5000 / 32768.0f, output.getFloat(), 0.002f);
    }

    @Test public void concurrentCaptureAndBluetoothMixingStayBoundedWithoutSharedMonitor() throws Exception {
        LiveMicAudioMixer.setEnabled(true);
        LiveMicAudioMixer.setMusicVolume(1.0f);
        final short[] mic = new short[256];
        java.util.Arrays.fill(mic, (short) 3000);
        final java.util.concurrent.CountDownLatch start = new java.util.concurrent.CountDownLatch(1);

        Thread capture = new Thread(() -> {
            try { start.await(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            for (int i = 0; i < 4000; i++) LiveMicAudioMixer.offer(mic, mic.length, 48000);
        });
        Thread playback = new Thread(() -> {
            try { start.await(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            for (int i = 0; i < 4000; i++) {
                ByteBuffer input = ByteBuffer.allocate(512).order(ByteOrder.LITTLE_ENDIAN);
                ByteBuffer output = ByteBuffer.allocate(512).order(ByteOrder.LITTLE_ENDIAN);
                for (int sample = 0; sample < 256; sample++) input.putShort((short) 1000);
                input.flip();
                LiveMicAudioMixer.mix(input, output, 1, 48000);
            }
        });

        capture.start();
        playback.start();
        start.countDown();
        capture.join(5000);
        playback.join(5000);

        assertTrue("Capture producer must not stall behind playback mixing", !capture.isAlive());
        assertTrue("Playback consumer must complete its audio blocks", !playback.isAlive());
        assertTrue(LiveMicAudioMixer.bufferedSamples() <= 4800);
        assertEquals(4000L * 256L, LiveMicAudioMixer.mixedSamples());
    }
}
