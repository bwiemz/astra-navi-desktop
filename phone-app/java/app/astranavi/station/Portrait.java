package app.astranavi.station;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.RectF;
import android.view.View;
import android.view.animation.LinearInterpolator;

/**
 * Her drawn face in a disc with a ring around it. The ring says what she is doing, by its form
 * as well as its colour: whole when she is there, open and turning while she thinks, double while
 * she listens or speaks, dashed and grey when the PC is away.
 */
final class Portrait extends View {
    enum Mood {
        HERE,
        THINKING,
        LISTENING,
        SPEAKING,
        AWAY
    }

    private static final long TURN_MS = 1600L;

    private final Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint picture = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final RectF box = new RectF();
    private Mood mood = Mood.HERE;
    private Bitmap face;
    private AstraFaceRenderer.Expression drawn;
    private ValueAnimator turning;
    private float angle;

    Portrait(Context ctx) {
        super(ctx);
        ring.setStyle(Paint.Style.STROKE);
        ring.setStrokeCap(Paint.Cap.ROUND);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    void show(Mood next) {
        if (next == mood) return;
        mood = next;
        turn();
        invalidate();
    }

    Mood mood() {
        return mood;
    }

    private static AstraFaceRenderer.Expression expression(Mood mood) {
        switch (mood) {
            case THINKING:
                return AstraFaceRenderer.Expression.FOCUSED_MISSION;
            case AWAY:
                return AstraFaceRenderer.Expression.OFFLINE;
            case HERE:
            case LISTENING:
            case SPEAKING:
            default:
                return AstraFaceRenderer.Expression.HAPPY_CALM;
        }
    }

    /** The ring turns only while it can be seen, and not at all when the phone has motion off. */
    private void turn() {
        boolean wanted =
                mood == Mood.THINKING
                        && isAttachedToWindow()
                        && getWindowVisibility() == VISIBLE
                        && ValueAnimator.areAnimatorsEnabled();
        if (wanted && turning == null) {
            turning = ValueAnimator.ofFloat(0f, 360f);
            turning.setDuration(TURN_MS);
            turning.setInterpolator(new LinearInterpolator());
            turning.setRepeatCount(ValueAnimator.INFINITE);
            turning.addUpdateListener(
                    step -> {
                        angle = (Float) step.getAnimatedValue();
                        invalidate();
                    });
            turning.start();
        } else if (!wanted && turning != null) {
            turning.cancel();
            turning = null;
            angle = 0f;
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

    @Override
    protected void onDraw(Canvas canvas) {
        float size = Math.min(getWidth(), getHeight());
        if (size <= 0f) return;
        float line = Math.max(Ui.dp(getContext(), 2f), size * 0.028f);
        float gap = Math.max(Ui.dp(getContext(), 1.5f), size * 0.03f);
        float cx = getWidth() / 2f;
        float cy = getHeight() / 2f;
        float outer = size / 2f - line / 2f;
        boolean doubled = mood == Mood.LISTENING || mood == Mood.SPEAKING;
        float inner = outer - line / 2f - gap - (doubled ? line + gap : 0f);
        AstraFaceRenderer.Expression wanted = expression(mood);
        int pixels = Math.round(inner * 2f);
        if (face == null || drawn != wanted || Math.abs(face.getWidth() - Math.max(96, pixels)) > 1) {
            face = AstraFaceRenderer.renderFace(getContext(), wanted, pixels);
            drawn = wanted;
        }
        picture.setColorFilter(null);
        picture.setAlpha(255);
        if (mood == Mood.AWAY) {
            ColorMatrix grey = new ColorMatrix();
            grey.setSaturation(0.15f);
            picture.setColorFilter(new ColorMatrixColorFilter(grey));
            picture.setAlpha(210);
        }
        box.set(cx - inner, cy - inner, cx + inner, cy + inner);
        canvas.drawBitmap(face, null, box, picture);

        ring.setStrokeWidth(line);
        ring.setPathEffect(null);
        ring.setColor(getContext().getColor(ringColor()));
        box.set(cx - outer, cy - outer, cx + outer, cy + outer);
        switch (mood) {
            case THINKING:
                canvas.drawArc(box, angle - 90f, 270f, false, ring);
                break;
            case LISTENING:
            case SPEAKING:
                canvas.drawOval(box, ring);
                float second = outer - line - gap;
                box.set(cx - second, cy - second, cx + second, cy + second);
                canvas.drawOval(box, ring);
                break;
            case AWAY:
                float around = (float) (2 * Math.PI * outer);
                float dash = around / 24f;
                ring.setPathEffect(new DashPathEffect(new float[] {dash * 0.5f, dash * 0.5f}, 0f));
                canvas.drawOval(box, ring);
                break;
            case HERE:
            default:
                canvas.drawOval(box, ring);
                break;
        }
    }

    private int ringColor() {
        switch (mood) {
            case THINKING:
                return R.color.mood_think;
            case LISTENING:
            case SPEAKING:
                return R.color.mood_warm;
            case AWAY:
                return R.color.mood_low;
            case HERE:
            default:
                return R.color.mood_calm;
        }
    }
}
