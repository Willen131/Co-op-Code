package dev.coopcode.mobile;

import android.graphics.*;
import android.graphics.drawable.*;
import android.graphics.pdf.PdfRenderer;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.ParcelFileDescriptor;
import android.os.ProxyFileDescriptorCallback;
import android.os.storage.StorageManager;
import android.system.ErrnoException;
import android.system.OsConstants;
import android.text.Html;
import android.view.*;
import android.widget.*;
import java.io.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.function.BooleanSupplier;
import org.commonmark.parser.Parser;
import org.commonmark.renderer.html.HtmlRenderer;

final class FilePreview {
  private final MainActivity a;
  private final Desktop.RemoteFile file;
  private final BooleanSupplier current;
  private final FrameLayout frame;
  private final LinearLayout controls;
  private final String ext, mime;
  private final Runnable openElsewhere;
  private MediaPreview media;
  private HandlerThread pdfReads;
  private int page, pages, renderId;
  private boolean wrap = true, source;
  private ZoomImage image;

  FilePreview(
      MainActivity a,
      Desktop.RemoteFile f,
      LinearLayout pane,
      BooleanSupplier current,
      Runnable openElsewhere) {
    this.openElsewhere = openElsewhere;
    this.a = a;
    file = f;
    this.current = current;
    ext = FilesPane.extension(f.name());
    mime = FilesPane.mime(f.name());
    controls = new LinearLayout(a);
    HorizontalScrollView strip = new HorizontalScrollView(a);
    strip.setHorizontalScrollBarEnabled(false);
    strip.setFillViewport(true);
    strip.addView(controls);
    pane.addView(strip, -1, -2);
    frame = new FrameLayout(a);
    pane.addView(frame, new LinearLayout.LayoutParams(-1, 0, 1));
  }

  private void put(View v) {
    frame.removeAllViews();
    frame.addView(v);
  }

  private void fail() {
    if (current.getAsBoolean()) put(a.label(a.getString(R.string.unavailable), 15));
  }

  void show() {
    if (mime.startsWith("video/")
        || mime.startsWith("audio/")
        || ext.matches("mp4|m4a|webm|mkv|mov|ogg|wav|flac")) {
      media = new MediaPreview(a, file, this::fail);
      put(media);
      return;
    }
    if (ext.equals("pdf")) {
      pdfReads = new HandlerThread("shared-pdf-read");
      pdfReads.start();
      image = new ZoomImage(a);
      put(image);
      renderPage(0);
      return;
    }
    boolean picture = mime.startsWith("image/") && !ext.equals("svg");
    if ((!picture && file.size > 1024 * 1024)
        || ext.matches("zip|7z|rar|docx?|xlsx?|pptx?|apk|exe|tar|gz")) {
      externalViewer();
      return;
    }
    put(new ProgressBar(a));
    a.io.execute(
        () -> {
          try {
            if (picture) {
              byte[] bytes = file.readAll(32 * 1024 * 1024);
              Drawable d =
                  ImageDecoder.decodeDrawable(
                      ImageDecoder.createSource(ByteBuffer.wrap(bytes)),
                      (decoder, info, src) -> {
                        int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                        float ratio = Math.min(1f, 3200f / Math.max(w, h));
                        decoder.setTargetSize(
                            Math.max(1, Math.round(w * ratio)), Math.max(1, Math.round(h * ratio)));
                      });
              a.runOnUiThread(
                  () -> {
                    if (current.getAsBoolean()) {
                      image = new ZoomImage(a);
                      put(image);
                      image.display(d);
                    }
                  });
              return;
            }
            String text =
                StandardCharsets.UTF_8
                    .newDecoder()
                    .decode(ByteBuffer.wrap(file.readAll(1024 * 1024)))
                    .toString();
            if (text.indexOf(0) >= 0) throw new java.nio.charset.CharacterCodingException();
            boolean md = ext.equals("md") || ext.equals("markdown");
            CharSequence rendered =
                md
                    ? Html.fromHtml(
                        HtmlRenderer.builder()
                            .escapeHtml(true)
                            .sanitizeUrls(true)
                            .build()
                            .render(Parser.builder().build().parse(text)),
                        Html.FROM_HTML_MODE_COMPACT)
                    : null;
            a.runOnUiThread(
                () -> {
                  if (current.getAsBoolean()) displayText(text, rendered);
                });
          } catch (java.nio.charset.CharacterCodingException binary) {
            a.runOnUiThread(
                () -> {
                  if (current.getAsBoolean()) externalViewer();
                });
          } catch (Exception e) {
            a.runOnUiThread(this::fail);
          }
        });
  }

  private void externalViewer() {
    LinearLayout center = a.column();
    center.setGravity(Gravity.CENTER);
    center.setPadding(a.dp(12), a.dp(12), a.dp(12), a.dp(12));
    center.addView(a.ui.image(R.drawable.ic_document, R.color.muted, 36), a.dp(36), a.dp(36));
    a.gap(center, 14);
    center.addView(a.action(R.string.open_with, openElsewhere));
    put(center);
  }

  private void displayText(String text, CharSequence markdown) {
    controls.removeAllViews();
    if (markdown != null)
      controls.addView(
          a.action(
              source ? R.string.preview : R.string.source,
              () -> {
                source = !source;
                displayText(text, markdown);
              }));
    boolean plain = markdown == null || source;
    if (plain) {
      CheckBox check = new CheckBox(a);
      check.setText(R.string.wrap);
      check.setChecked(wrap);
      controls.addView(check);
      check.setOnCheckedChangeListener(
          (v, b) -> {
            wrap = b;
            displayText(text, markdown);
          });
    }
    TextView body = a.label("", plain ? 14 : 16);
    body.setTextIsSelectable(true);
    body.setPadding(a.dp(10), a.dp(10), a.dp(10), a.dp(10));
    body.setText(plain ? text : markdown);
    body.setLineSpacing(a.dp(plain ? 3 : 5), 1);
    if (plain) body.setTypeface(Typeface.MONOSPACE);
    ScrollView scroll = new ScrollView(a);
    if (plain && !wrap) {
      HorizontalScrollView horizontal = new HorizontalScrollView(a);
      horizontal.addView(body);
      scroll.addView(horizontal);
    } else scroll.addView(body);
    scroll.setFillViewport(true);
    scroll.setBackground(a.ui.surface(plain ? R.color.code : R.color.card, 12, true));
    scroll.setClipToOutline(true);
    put(scroll);
  }

  private void renderPage(int number) {
    final int id = ++renderId;
    final Handler reader = new Handler(pdfReads.getLooper());
    page = number;
    a.io.execute(
        () -> {
          try (ParcelFileDescriptor fd =
                  a.getSystemService(StorageManager.class)
                      .openProxyFileDescriptor(
                          ParcelFileDescriptor.MODE_READ_ONLY,
                          new ProxyFileDescriptorCallback() {
                            @Override
                            public long onGetSize() {
                              return file.size;
                            }

                            @Override
                            public int onRead(long offset, int size, byte[] data)
                                throws ErrnoException {
                              try {
                                return Math.max(0, file.readAt(offset, data, 0, size));
                              } catch (IOException e) {
                                throw new ErrnoException("read", OsConstants.EIO, e);
                              }
                            }

                            @Override
                            public void onRelease() {}
                          },
                          reader);
              PdfRenderer renderer = new PdfRenderer(fd);
              PdfRenderer.Page p = renderer.openPage(number)) {
            int count = renderer.getPageCount();
            float scale = 2000f / Math.max(p.getWidth(), p.getHeight());
            Bitmap bitmap =
                Bitmap.createBitmap(
                    Math.max(1, Math.round(scale * p.getWidth())),
                    Math.max(1, Math.round(scale * p.getHeight())),
                    Bitmap.Config.ARGB_8888);
            bitmap.eraseColor(android.graphics.Color.WHITE);
            p.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
            a.runOnUiThread(
                () -> {
                  if (!current.getAsBoolean() || id != renderId) {
                    bitmap.recycle();
                    return;
                  }
                  pages = count;
                  image.display(new BitmapDrawable(a.getResources(), bitmap));
                  controls.removeAllViews();
                  Button prev = a.action(R.string.previous, () -> renderPage(page - 1));
                  prev.setEnabled(number > 0);
                  controls.addView(prev);
                  controls.addView(a.label((number + 1) + " / " + pages, 15));
                  Button next = a.action(R.string.next, () -> renderPage(page + 1));
                  next.setEnabled(number + 1 < pages);
                  controls.addView(next);
                  controls.setGravity(Gravity.CENTER);
                });
          } catch (Exception e) {
            a.runOnUiThread(this::fail);
          }
        });
    for (int i = 0; i < controls.getChildCount(); i++) controls.getChildAt(i).setEnabled(false);
  }

  void pause() {
    if (media != null) media.pause();
  }

  void close() {
    if (media != null) media.close();
    if (pdfReads != null) pdfReads.quitSafely();
  }
}
