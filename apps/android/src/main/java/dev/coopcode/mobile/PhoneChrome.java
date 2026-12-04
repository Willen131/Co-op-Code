package dev.coopcode.mobile;

import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.*;

final class PhoneChrome {
  private final MainActivity a;

  PhoneChrome(MainActivity a) {
    this.a = a;
  }

  GradientDrawable surface(int fill, int radius, boolean outline) {
    GradientDrawable bg = new GradientDrawable();
    bg.setColor(a.getColor(fill));
    bg.setCornerRadius(a.dp(radius));
    if (outline) bg.setStroke(a.dp(1), a.getColor(R.color.line));
    return bg;
  }

  Drawable press(Drawable fill) {
    return new RippleDrawable(
        ColorStateList.valueOf(a.getColor(R.color.muted) & 0x24ffffff),
        fill,
        fill == null ? surface(R.color.card, 12, false) : null);
  }

  Drawable glyph(int res, int tint, int size) {
    Drawable d = a.getDrawable(res).mutate();
    d.setTint(a.getColor(tint));
    d.setBounds(0, 0, a.dp(size), a.dp(size));
    return d;
  }

  ImageView image(int res, int tint, int size) {
    ImageView i = new ImageView(a);
    i.setImageDrawable(glyph(res, tint, size));
    i.setScaleType(ImageView.ScaleType.FIT_CENTER);
    i.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    return i;
  }

  ImageButton iconButton(int res, int label, Runnable click) {
    ImageButton b = new ImageButton(a);
    b.setContentDescription(a.getString(label));
    b.setImageDrawable(glyph(res, R.color.ink, 20));
    b.setScaleType(ImageView.ScaleType.CENTER);
    b.setPadding(0, 0, 0, 0);
    b.setMinimumWidth(a.dp(48));
    b.setMinimumHeight(a.dp(48));
    b.setBackground(press(null));
    b.setOnClickListener(v -> click.run());
    return b;
  }

  LinearLayout horizontal() {
    LinearLayout l = new LinearLayout(a);
    l.setGravity(Gravity.CENTER_VERTICAL);
    return l;
  }

  LinearLayout card() {
    LinearLayout c = a.column();
    c.setBackground(surface(R.color.card, 16, true));
    c.setClipToOutline(true);
    return c;
  }

  TextView secondary(String text, int size) {
    TextView v = a.label(text, size);
    v.setTextColor(a.getColor(R.color.muted));
    return v;
  }

  void divider(LinearLayout group, int inset) {
    View v = new View(a);
    v.setBackgroundColor(a.getColor(R.color.line));
    LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, 1);
    p.setMarginStart(a.dp(inset));
    group.addView(v, p);
  }

  void ellipsize(TextView text) {
    text.setSingleLine();
    text.setEllipsize(TextUtils.TruncateAt.END);
  }

  LinearLayout brandBar(String host, Runnable connection) {
    LinearLayout row = horizontal();
    row.setPadding(a.dp(18), 0, a.dp(12), 0);
    row.setMinimumHeight(a.dp(48));
    ImageView logo = new ImageView(a);
    logo.setImageResource(R.drawable.coop_icon);
    logo.setBackground(surface(R.color.nav, 7, false));
    logo.setClipToOutline(true);
    row.addView(logo, a.dp(25), a.dp(25));
    TextView name = a.label("Co-op Code", 15);
    name.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    name.setPadding(a.dp(8), 0, a.dp(8), 0);
    row.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
    if (host != null) {
      TextView device = secondary(host.split("\\.")[0], 13);
      ellipsize(device);
      device.setMaxWidth(a.dp(165));
      device.setGravity(Gravity.CENTER);
      device.setCompoundDrawablePadding(a.dp(6));
      device.setCompoundDrawablesRelative(
          glyph(R.drawable.ic_computer, R.color.muted, 16),
          null,
          glyph(R.drawable.ic_chevron, R.color.muted, 12),
          null);
      device.setPadding(a.dp(10), 0, a.dp(5), 0);
      device.setMinHeight(a.dp(44));
      device.setBackground(press(null));
      device.setContentDescription(host + " · " + a.getString(R.string.settings));
      device.setOnClickListener(v -> connection.run());
      row.addView(device);
    }
    return row;
  }

  void row(LinearLayout group, int icon, int label, boolean danger, Runnable click) {
    LinearLayout r = horizontal();
    r.setMinimumHeight(a.dp(58));
    r.setPadding(a.dp(14), a.dp(6), a.dp(10), a.dp(6));
    r.setBackground(press(null));
    ImageView image = image(icon, danger ? R.color.danger : R.color.muted, 20);
    r.addView(image, a.dp(22), a.dp(22));
    TextView title = a.label(a.getString(label), 16);
    title.setPadding(a.dp(13), 0, a.dp(8), 0);
    if (danger) title.setTextColor(a.getColor(R.color.danger));
    r.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
    r.addView(image(R.drawable.ic_chevron, R.color.muted, 16), a.dp(16), a.dp(16));
    r.setFocusable(true);
    r.setOnClickListener(v -> click.run());
    group.addView(r);
  }
}
