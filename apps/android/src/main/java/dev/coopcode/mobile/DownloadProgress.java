package dev.coopcode.mobile;

import android.text.TextUtils;
import android.text.format.Formatter;
import android.view.Gravity;
import android.widget.*;
import java.text.NumberFormat;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.LongConsumer;

/** Activity-level display so navigating away from Files keeps active saves visible. */
final class DownloadProgress extends ScrollView {
  private final MainActivity a;
  private final LinearLayout rows;

  DownloadProgress(MainActivity a) {
    super(a);
    this.a = a;
    rows = a.column();
    addView(rows);
    setVisibility(GONE);
    setBackgroundColor(a.getColor(R.color.card));
  }

  @Override
  protected void onMeasure(int width, int height) {
    super.onMeasure(
        width,
        MeasureSpec.makeMeasureSpec(
            Math.min(MeasureSpec.getSize(height), a.dp(152)), MeasureSpec.AT_MOST));
  }

  Row begin(String name, long size) {
    Row row = new Row(name, size);
    rows.addView(row);
    setVisibility(VISIBLE);
    return row;
  }

  void clear() {
    while (rows.getChildCount() > 0) finish((Row) rows.getChildAt(0));
  }

  void finish(Row row) {
    row.removeCallbacks(row.refresh);
    rows.removeView(row);
    if (rows.getChildCount() == 0) setVisibility(GONE);
  }

  final class Row extends LinearLayout implements LongConsumer {
    private final long size;
    private final String total;
    private final TextView counts;
    private final ProgressBar bar;
    private volatile long written;
    private final AtomicBoolean scheduled = new AtomicBoolean();
    private final Runnable refresh = this::render;

    Row(String name, long size) {
      super(a);
      this.size = size;
      this.total = Formatter.formatShortFileSize(a, size);
      setOrientation(VERTICAL);
      setPadding(a.dp(16), a.dp(6), a.dp(16), a.dp(6));
      LinearLayout line = a.ui.horizontal();
      addView(line);
      TextView label = a.label(a.getString(R.string.saving_file, name), 14);
      label.setSingleLine();
      label.setEllipsize(TextUtils.TruncateAt.MIDDLE);
      line.addView(label, new LayoutParams(0, -2, 1));
      counts = a.ui.secondary("", 12);
      counts.setGravity(Gravity.END);
      counts.setPadding(a.dp(8), 0, 0, 0);
      line.addView(counts);
      bar = new ProgressBar(a, null, android.R.attr.progressBarStyleHorizontal);
      bar.setMax(100);
      bar.setIndeterminate(false);
      bar.setContentDescription(label.getText());
      addView(bar, -1, a.dp(8));
      render();
    }

    @Override
    public void accept(long bytes) {
      written = bytes;
      if (scheduled.compareAndSet(false, true)) postDelayed(refresh, 150);
    }

    private void render() {
      scheduled.set(false);
      long bytes = written;
      int percent = size == 0 ? 0 : (int) (100.0 * bytes / size);
      bar.setProgress(percent);
      counts.setText(
          NumberFormat.getPercentInstance().format(percent / 100.0)
              + "  ·  "
              + Formatter.formatShortFileSize(a, bytes)
              + " / "
              + total);
    }
  }
}
