package app.astranavi.watch;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PathMeasure;
import android.graphics.RectF;
import android.util.TypedValue;
import android.view.View;
import android.view.animation.LinearInterpolator;

/**
 * The ring at the edge of the display. It says what she is doing by its form as well as its
 * colour: whole when she is there, open and turning while she thinks, double while she listens,
 * dashed when the PC is away.
 */
final class WatchRing extends View {
    enum Form {
        WHOLE,
        ASKING,
        OPEN,
        DOUBLE,
        DASHED
    }

    private static final long TURN_MS = 1600L;
    private static final int OUTLINE = 0xFF9AA3B5;

    private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint outside = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path edge = new Path();
    private final Path part = new Path();
    private Form form = Form.WHOLE;
    private boolean outlineOnly;
    private ValueAnimator turning;
    private float turned;

    WatchRing(Context ctx) {
        super(ctx);
        line.setStyle(Paint.Style.STROKE);
        line.setStrokeCap(Paint.Cap.ROUND);
        outside.setColor(ctx.getColor(R.color.watch_bg));
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    void show(Form next, boolean outline) {
        if (next == form && outline == outlineOnly) return;
        form = next;
        outlineOnly = outline;
        turn();
        invalidate();
    }

    Form form() {
        return form;
    }

    /** Only while it can be seen, never on the always-on display, and not when motion is off. */
    private void turn() {
        boolean wanted =
                form == Form.OPEN
                        && !outlineOnly
                        && isAttachedToWindow()
                        && getWindowVisibility() == VISIBLE
                        && ValueAnimator.areAnimatorsEnabled();
        if (wanted && turning == null) {
            turning = ValueAnimator.ofFloat(0f, 1f);
            turning.setDuration(TURN_MS);
            turning.setInterpolator(new LinearInterpolator());
            turning.setRepeatCount(ValueAnimator.INFINITE);
            turning.addUpdateListener(
                    step -> {
                        turned = (Float) step.getAnimatedValue();
                        invalidate();
                    });
            turning.start();
        } else if (!wanted && turning != null) {
            turning.cancel();
            turning = null;
            turned = 0f;
        }
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        turn();
    }

    @Override
    protected void onDetachedFromWindow() {
        super.onDetachedFromWindow();
        if (turning != null) turning.cancel();
        turning = null;
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(visibility);
        turn();
    }

    private float dp(float value) {
        return TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }

    /** Along the edge: a circle on a round watch, a soft square on the others. Starts at the top. */
    private void along(float in) {
        edge.reset();
        float w = getWidth();
        float h = getHeight();
        if (getResources().getConfiguration().isScreenRound()) {
            float r = Math.min(w, h) / 2f - in;
            edge.addArc(new RectF(w / 2f - r, h / 2f - r, w / 2f + r, h / 2f + r), -90f, 359.99f);
        } else {
            float r = dp(26f);
            edge.addRoundRect(new RectF(in, in, w - in, h - in), r, r, Path.Direction.CW);
        }
    }

    @Override
    protected void onDraw(Canvas canvas) {
        float width = dp(outlineOnly ? 1.5f : 3.5f);
        line.setStrokeWidth(width);
        line.setPathEffect(null);
        line.setColor(outlineOnly ? OUTLINE : getContext().getColor(color()));
        float in = width / 2f + dp(2f);
        if (!outlineOnly) {
            // The page scrolls inside the ring and never shows through its gaps or behind it.
            along(in + width / 2f + dp(2f) + (form == Form.DOUBLE ? width + dp(2.5f) : 0f));
            edge.close();
            part.reset();
            part.setFillType(Path.FillType.EVEN_ODD);
            part.addRect(0f, 0f, getWidth(), getHeight(), Path.Direction.CW);
            part.addPath(edge);
            canvas.drawPath(part, outside);
        }
        along(in);
        switch (form) {
            case OPEN:
                PathMeasure whole = new PathMeasure(edge, false);
                float length = whole.getLength();
                float from = turned * length;
                float to = from + length * 0.75f;
                part.reset();
                whole.getSegment(from, Math.min(to, length), part, true);
                if (to > length) whole.getSegment(0f, to - length, part, true);
                canvas.drawPath(part, line);
                break;
            case DOUBLE:
                canvas.drawPath(edge, line);
                along(in + width + dp(2.5f));
                canvas.drawPath(edge, line);
                break;
            case DASHED:
                float dash = new PathMeasure(edge, false).getLength() / 72f;
                line.setPathEffect(new DashPathEffect(new float[] {dash, dash}, 0f));
                canvas.drawPath(edge, line);
                break;
            case ASKING:
            case WHOLE:
            default:
                canvas.drawPath(edge, line);
                break;
        }
    }

    private int color() {
        switch (form) {
            case OPEN:
                return R.color.watch_think;
            case DOUBLE:
                return R.color.watch_blush;
            case ASKING:
                return R.color.watch_sun;
            case DASHED:
                return R.color.watch_low;
            case WHOLE:
            default:
                return R.color.watch_sky;
        }
    }
}
