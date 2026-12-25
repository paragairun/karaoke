package in.karaokeparty.app.audio;

import android.os.SystemClock;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.AudioProcessor.AudioFormat;
import androidx.media3.common.audio.BaseAudioProcessor;

import java.nio.ByteBuffer;

/** Adds live microphone PCM to the instrumental before ExoPlayer's one output track. */
public final class LiveMicAudioProcessor extends BaseAudioProcessor {
    private int channels;
    private int sampleRate;
    private int encoding;

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) {
        if ((inputAudioFormat.encoding != C.ENCODING_PCM_16BIT
                && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT)
                || inputAudioFormat.channelCount < 1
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
        final int bytesPerFrame = (encoding == C.ENCODING_PCM_FLOAT ? 4 : 2) * channels;
        final int frames = inputBuffer.remaining() / bytesPerFrame;
        final long startedAt = SystemClock.elapsedRealtimeNanos();
        ByteBuffer outputBuffer = replaceOutputBuffer(inputBuffer.remaining());
        if (encoding == C.ENCODING_PCM_FLOAT) {
            LiveMicAudioMixer.mixFloat(inputBuffer, outputBuffer, channels, sampleRate);
        } else {
            LiveMicAudioMixer.mix(inputBuffer, outputBuffer, channels, sampleRate);
        }
        outputBuffer.flip();
        GuidePcmMixer.mix(outputBuffer, channels, sampleRate, encoding);
        LiveMicAudioMixer.recordProcessorTiming(
                SystemClock.elapsedRealtimeNanos() - startedAt, frames, sampleRate);
    }
}
