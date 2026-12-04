package dev.coopcode.mobile;

import android.content.Context;
import android.graphics.Matrix;
import android.graphics.RectF;
import android.graphics.drawable.Animatable;
import android.graphics.drawable.Drawable;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.widget.ImageView;

/** Fit the entire page initially, then pan within its scaled bounds. */
final class ZoomImage extends ImageView {
  private final Matrix transform = new Matrix();
  private final ScaleGestureDetector pinch;
  private float zoom = 1, x, y;

  ZoomImage(Context context) {
    super(context);
    setScaleType(ScaleType.MATRIX);
    pinch =
        new ScaleGestureDetector(
            context,
            new ScaleGestureDetector.SimpleOnScaleGestureListener() {
              public boolean onScale(ScaleGestureDetector detector) {
                float next = Math.max(1, Math.min(6, zoom * detector.getScaleFactor()));
                transform.postScale(
                    next / zoom, next / zoom, detector.getFocusX(), detector.getFocusY());
                zoom = next;
                constrain();
                return true;
              }
            });
  }

  void display(Drawable d) {
    setImageDrawable(d);
    fit();
    if (d instanceof Animatable) ((Animatable) d).start();
  }

  @Override
  protected void onSizeChanged(int w, int h, int oldW, int oldH) {
    super.onSizeChanged(w, h, oldW, oldH);
    fit();
  }

  private RectF bounds() {
    Drawable d = getDrawable();
    return new RectF(0, 0, d.getIntrinsicWidth(), d.getIntrinsicHeight());
  }

  private void fit() {
    if (getDrawable() == null || getWidth() == 0 || getHeight() == 0) return;
    transform.setRectToRect(
        bounds(), new RectF(0, 0, getWidth(), getHeight()), Matrix.ScaleToFit.CENTER);
    zoom = 1;
    setImageMatrix(transform);
  }

  private void constrain() {
    RectF box = bounds();
    transform.mapRect(box);
    float dx =
        box.width() <= getWidth()
            ? getWidth() / 2f - box.centerX()
            : Math.max(getWidth() - box.right, Math.min(0, -box.left));
    float dy =
        box.height() <= getHeight()
            ? getHeight() / 2f - box.centerY()
            : Math.max(getHeight() - box.bottom, Math.min(0, -box.top));
    transform.postTranslate(dx, dy);
    setImageMatrix(transform);
  }

  @Override
  public boolean onTouchEvent(MotionEvent e) {
    if (getDrawable() == null) return false;
    pinch.onTouchEvent(e);
    if (e.getActionMasked() == MotionEvent.ACTION_MOVE
        && e.getPointerCount() == 1
        && !pinch.isInProgress()) {
      transform.postTranslate(e.getX() - x, e.getY() - y);
      constrain();
    }
    int p = e.getActionMasked() == MotionEvent.ACTION_POINTER_UP && e.getActionIndex() == 0 ? 1 : 0;
    x = e.getX(p);
    y = e.getY(p);
    return true;
  }
}
