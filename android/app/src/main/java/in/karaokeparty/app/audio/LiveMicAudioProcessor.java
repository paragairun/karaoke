package in.karaokeparty.app.audio;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.AudioProcessor.AudioFormat;
import androidx.media3.common.audio.BaseAudioProcessor;

import java.nio.ByteBuffer;

/** Adds live microphone PCM to the instrumental before ExoPlayer's one output track. */
public final class LiveMicAudioProcessor extends BaseAudioProcessor {
    private int channels;
    private int sampleRate;

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT
                || inputAudioFormat.channelCount < 1
                || inputAudioFormat.sampleRate <= 0) {
            return AudioFormat.NOT_SET;
        }
        channels = inputAudioFormat.channelCount;
        sampleRate = inputAudioFormat.sampleRate;
        return inputAudioFormat;
    }

    @Override
    protected void onQueueInput(ByteBuffer inputBuffer) {
        if (!inputBuffer.hasRemaining()) return;
        ByteBuffer outputBuffer = replaceOutputBuffer(inputBuffer.remaining());
        LiveMicAudioMixer.mix(inputBuffer, outputBuffer, channels, sampleRate);
        outputBuffer.flip();
    }
}
