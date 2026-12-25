package in.karaokeparty.app.audio;

import static org.junit.Assert.assertEquals;
import org.junit.After;
import org.junit.Test;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

public class GuidePcmMixerTest {
    @After public void tearDown() { GuidePcmMixer.resetForTest(); }

    @Test public void guideIsMixedIntoProgramBufferAtItsOwnGain() {
        GuidePcmMixer.setEnabled(true);
        GuidePcmMixer.setVolume(0.5f);
        ByteBuffer guide = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        guide.putShort((short) 10000).putShort((short) 10000).putShort((short) -10000).putShort((short) -10000).flip();
        GuidePcmMixer.offer(guide, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);

        ByteBuffer program = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        program.putShort((short) 1000).putShort((short) 1000).putShort((short) 1000).putShort((short) 1000).flip();
        GuidePcmMixer.mix(program, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);
        assertEquals(6000, program.getShort(0));
        assertEquals(6000, program.getShort(2));
    }

    @Test public void stereoGuideIsPreservedInTheStereoProgram() {
        GuidePcmMixer.setEnabled(true);
        GuidePcmMixer.setVolume(1.0f);
        ByteBuffer guide = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        guide.putShort((short) 12000).putShort((short) -6000);
        guide.flip();
        GuidePcmMixer.offer(guide, 2, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);

        ByteBuffer program = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN);
        program.putShort((short) 0).putShort((short) 0).flip();
        GuidePcmMixer.mix(program, 2, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);
        assertEquals(12000, program.getShort(0));
        assertEquals(-6000, program.getShort(2));
    }

    @Test public void resetDropsOldGuideFramesButKeepsFramesPublishedAfterReset() {
        GuidePcmMixer.setEnabled(true);
        GuidePcmMixer.setVolume(1.0f);
        ByteBuffer oldGuide = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        oldGuide.putShort((short) 1000).flip();
        GuidePcmMixer.offer(oldGuide, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);

        GuidePcmMixer.reset();
        ByteBuffer newGuide = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        newGuide.putShort((short) 2000).flip();
        GuidePcmMixer.offer(newGuide, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);

        ByteBuffer program = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
        program.putShort((short) 0).flip();
        GuidePcmMixer.mix(program, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);
        assertEquals(2000, program.getShort(0));
    }

    @Test public void guideQueueIsBoundedAndDropsIncomingTail() {
        GuidePcmMixer.setEnabled(true);
        ByteBuffer guide = ByteBuffer.allocate(24000).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 12000; i++) guide.putShort((short) 1000);
        guide.flip();
        GuidePcmMixer.offer(guide, 1, 48000, androidx.media3.common.C.ENCODING_PCM_16BIT);
        assertEquals(9600, GuidePcmMixer.bufferedFrames());
        assertEquals(2400, GuidePcmMixer.droppedFrames());
    }

    @Test public void guideFloatPcmMixesWithoutIntegerConversion() {
        GuidePcmMixer.setEnabled(true);
        GuidePcmMixer.setVolume(0.25f);
        ByteBuffer guide = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        guide.putFloat(0.8f).putFloat(-0.8f).flip();
        GuidePcmMixer.offer(guide, 1, 48000, androidx.media3.common.C.ENCODING_PCM_FLOAT);
        ByteBuffer program = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        program.putFloat(0.1f).putFloat(0.1f).flip();
        GuidePcmMixer.mix(program, 1, 48000, androidx.media3.common.C.ENCODING_PCM_FLOAT);
        assertEquals(0.3f, program.getFloat(0), 0.0001f);
        assertEquals(-0.1f, program.getFloat(4), 0.0001f);
    }
}
