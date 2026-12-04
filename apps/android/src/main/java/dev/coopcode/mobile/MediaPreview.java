package dev.coopcode.mobile;

import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.view.*;
import android.widget.*;

final class MediaPreview extends LinearLayout implements SurfaceHolder.Callback {
  private final MediaPlayer player = new MediaPlayer();
  private final FrameLayout video;
  private final SurfaceView screen;
  private final SeekBar seek;
  private final Button play;
  private boolean ready, closed, dragging;
  private final Runnable tick =
      new Runnable() {
        public void run() {
          if (!ready || closed) return;
          if (!dragging) seek.setProgress(player.getCurrentPosition());
          if (player.isPlaying()) postDelayed(this, 800);
        }
      };

  MediaPreview(MainActivity a, Desktop.RemoteFile file, Runnable failed) {
    super(a);
    setOrientation(VERTICAL);
    video = new FrameLayout(a);
    video.setBackgroundColor(0xff0b0d11);
    screen = new SurfaceView(a);
    screen.getHolder().addCallback(this);
    video.addView(screen, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
    addView(video, new LayoutParams(-1, 0, 1));
    seek = new SeekBar(a);
    seek.setEnabled(false);
    seek.setContentDescription(a.getString(R.string.preview));
    addView(seek);
    play =
        a.action(
            R.string.play,
            () -> {
              if (!ready) return;
              if (player.isPlaying()) pause();
              else {
                player.start();
                removeCallbacks(tick);
                post(tick);
              }
            });
    play.setEnabled(false);
    addView(play);
    seek.setOnSeekBarChangeListener(
        new SeekBar.OnSeekBarChangeListener() {
          public void onStartTrackingTouch(SeekBar bar) {
            dragging = true;
          }

          public void onStopTrackingTouch(SeekBar bar) {
            dragging = false;
            if (ready) player.seekTo(bar.getProgress(), MediaPlayer.SEEK_CLOSEST);
          }

          public void onProgressChanged(SeekBar bar, int value, boolean fromUser) {}
        });
    video.addOnLayoutChangeListener(
        (v, l, t, r, b, ol, ot, or, ob) -> {
          if (ready) fit();
        });
    player.setOnVideoSizeChangedListener((p, w, h) -> fit());
    player.setOnPreparedListener(
        p -> {
          if (closed) return;
          ready = true;
          play.setEnabled(true);
          seek.setEnabled(true);
          seek.setMax(Math.max(0, p.getDuration()));
          fit();
        });
    player.setOnCompletionListener(
        p -> {
          seek.setProgress(seek.getMax());
        });
    player.setOnErrorListener(
        (p, what, extra) -> {
          close();
          failed.run();
          return true;
        });
    try {
      player.setAudioAttributes(
          new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build());
      player.setDataSource(file);
      player.prepareAsync();
    } catch (Exception e) {
      post(
          () -> {
            close();
            failed.run();
          });
    }
  }

  private void fit() {
    if (closed) return;
    int w = player.getVideoWidth(), h = player.getVideoHeight();
    if (w == 0 || h == 0 || video.getWidth() == 0 || video.getHeight() == 0) return;
    float scale = Math.min((float) video.getWidth() / w, (float) video.getHeight() / h);
    screen.setLayoutParams(
        new FrameLayout.LayoutParams(Math.round(w * scale), Math.round(h * scale), Gravity.CENTER));
  }

  public void surfaceCreated(SurfaceHolder h) {
    if (!closed) player.setDisplay(h);
  }

  public void surfaceChanged(SurfaceHolder h, int fmt, int w, int height) {}

  public void surfaceDestroyed(SurfaceHolder h) {
    if (!closed) {
      pause();
      player.setDisplay(null);
    }
  }

  void pause() {
    if (ready && !closed && player.isPlaying()) player.pause();
    removeCallbacks(tick);
  }

  void close() {
    if (closed) return;
    closed = true;
    ready = false;
    removeCallbacks(tick);
    player.release();
  }
}
