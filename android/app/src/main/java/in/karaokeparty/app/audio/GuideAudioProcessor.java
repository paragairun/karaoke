package in.karaokeparty.app.audio;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;
import java.nio.ByteBuffer;

/**
 * Decodes the guide stem into the shared program mixer. The decoder clock is
 * retained with silence; guide samples are heard only after the instrumental
 * output processor mixes them into the common program buffer.
 */
public final class GuideAudioProcessor extends BaseAudioProcessor {
    private int channels;
    private int sampleRate;
    private int encoding;

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) {
        if ((inputAudioFormat.encoding != C.ENCODING_PCM_16BIT
                && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT)
                || inputAudioFormat.channelCount < 1
                || inputAudioFormat.channelCount > 8
                || inputAudioFormat.sampleRate <= 0) {
            return AudioFormat.NOT_SET;
        }
        channels = inputAudioFormat.channelCount;
        sampleRate = inputAudioFormat.sampleRate;
        encoding = inputAudioFormat.encoding;
        return inputAudioFormat;
    }

    @Override
    public void queueInput(ByteBuffer inputBuffer) {
        if (!inputBuffer.hasRemaining()) return;
        final int inputBytes = inputBuffer.remaining();
        GuidePcmMixer.offer(inputBuffer, channels, sampleRate, encoding);
        inputBuffer.position(inputBuffer.limit());
        ByteBuffer silence = replaceOutputBuffer(inputBytes);
        while (silence.hasRemaining()) silence.put((byte) 0);
        silence.flip();
    }
}
