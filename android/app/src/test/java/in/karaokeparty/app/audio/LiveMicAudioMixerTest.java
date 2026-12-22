package in.karaokeparty.app.audio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

import org.junit.After;
import org.junit.Test;

public class LiveMicAudioMixerTest {
    @After public void tearDown() { LiveMicAudioMixer.resetForTest(); }

    @Test public void mixesMicrophoneIntoInstrumentalWithoutClipping() {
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
    }

    @Test public void disablingAndReenablingClearsOldMicrophoneAudio() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[20];
        java.util.Arrays.fill(mic, (short) 5000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        assertEquals(20, LiveMicAudioMixer.bufferedSamples());
        LiveMicAudioMixer.setEnabled(false);
        assertEquals(0, LiveMicAudioMixer.bufferedSamples());
        LiveMicAudioMixer.setEnabled(true);
        assertEquals(0, LiveMicAudioMixer.bufferedSamples());
    }

    @Test public void overrunDropsOldSamplesInsteadOfGrowingLatency() {
        LiveMicAudioMixer.setEnabled(true);
        short[] mic = new short[12000];
        java.util.Arrays.fill(mic, (short) 1000);
        LiveMicAudioMixer.offer(mic, mic.length, 48000);
        assertEquals(9600, LiveMicAudioMixer.bufferedSamples());
        assertEquals(2400, LiveMicAudioMixer.droppedSamples());
    }
}
