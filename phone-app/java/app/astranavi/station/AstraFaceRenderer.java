package app.astranavi.station;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import java.util.Locale;

/**
 * Programmatic Canvas renderer for Astra Navi's expressive face across Home-Screen Widgets
 * and native Offline Mode views. Uses the exact Station palette (#59C8F5, #1B1F3B, #FFFDF6,
 * #FF6FA3, #FFE27A) with 5 distinct visual expressions: happy/calm, focused/mission, alert/approval,
 * offline, and sleeping/DND.
 */
final class AstraFaceRenderer {
    enum Expression {
        HAPPY_CALM,
        FOCUSED_MISSION,
        ALERT_APPROVAL,
        OFFLINE,
        SLEEPING
    }

    private static final int COLOR_SKY = 0xFF59C8F5;
    private static final int COLOR_INK = 0xFF1B1F3B;
    private static final int COLOR_PAPER = 0xFFFFFDF6;
    private static final int COLOR_SKIN = 0xFFFFEFE6;
    private static final int COLOR_BLUSH = 0xFFFF6FA3;
    private static final int COLOR_SUN = 0xFFFFE27A;
    private static final int COLOR_HAIR = 0xFF232C5C;
    private static final int COLOR_HAIR_HI = 0xFF3D52A0;
    private static final int COLOR_EYE_IRIS = 0xFF29B6F6;
    private static final int COLOR_AMBER = 0xFFF59E0B;
    private static final int COLOR_CORAL = 0xFFEF4444;
    private static final int COLOR_LAVENDER = 0xFF818CF8;

    private AstraFaceRenderer() {}

    static Expression resolveExpression(CompanionStateStore.Snapshot s) {
        if (s == null) return Expression.HAPPY_CALM;
        if (!s.online || "offline".equalsIgnoreCase(s.status) || "offline".equalsIgnoreCase(s.mood)) {
            return Expression.OFFLINE;
        }
        if (s.pendingApprovalsCount > 0
                || "alert".equalsIgnoreCase(s.expression)
                || "worried".equalsIgnoreCase(s.mood)
                || "surprised".equalsIgnoreCase(s.mood)) {
            return Expression.ALERT_APPROVAL;
        }
        if (s.dndActive
                || "sleeping".equalsIgnoreCase(s.expression)
                || "sleeping".equalsIgnoreCase(s.mood)) {
            return Expression.SLEEPING;
        }
        if (!s.missionTitle.isEmpty()
                || "thinking".equalsIgnoreCase(s.status)
                || "thinking".equalsIgnoreCase(s.mood)
                || "focused".equalsIgnoreCase(s.expression)) {
            return Expression.FOCUSED_MISSION;
        }
        return Expression.HAPPY_CALM;
    }

    static String statusHeadline(CompanionStateStore.Snapshot s, int offlineQueueCount) {
        if (s == null) return "Ready";
        if (!s.online) {
            if (offlineQueueCount > 0) {
                return "Offline mode (" + offlineQueueCount + " queued)";
            }
            return "Offline mode";
        }
        if (s.pendingApprovalsCount > 0) {
            return "Approval waiting (" + s.pendingApprovalsCount + ")";
        }
        if (!s.missionTitle.isEmpty()) {
            String progress = s.missionProgress.isEmpty() ? "" : " [" + s.missionProgress + "]";
            return "Mission running: " + s.missionTitle + progress;
        }
        if (s.dndActive) {
            if (s.gameActive && !s.gameName.isEmpty()) {
                return "DND · Playing " + s.gameName;
            }
            return s.queuedNotifications > 0
                    ? "DND active (" + s.queuedNotifications + " held)"
                    : "DND active";
        }
        if ("thinking".equalsIgnoreCase(s.status)) {
            return "Thinking…";
        }
        if (s.unreadNotifications > 0) {
            return "Ready · " + s.unreadNotifications + " phone alert"
                    + (s.unreadNotifications == 1 ? "" : "s");
        }
        return "Ready";
    }

    static String moodBadge(Expression expr, CompanionStateStore.Snapshot s) {
        switch (expr) {
            case ALERT_APPROVAL:
                return "NEEDS APPROVAL";
            case FOCUSED_MISSION:
                return "FOCUSED";
            case OFFLINE:
                return "LOCAL AI";
            case SLEEPING:
                return "SLEEPING · DND";
            case HAPPY_CALM:
            default: {
                String m = s == null ? "calm" : s.mood;
                if (m == null || m.isEmpty() || "neutral".equalsIgnoreCase(m)) return "CALM";
                return m.toUpperCase(Locale.ROOT);
            }
        }
    }

    static Bitmap render(Expression expr, int sizePx) {
        int size = Math.max(96, sizePx);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        float w = size;
        float cx = w * 0.5f;
        float cy = w * 0.52f;
        float r = w * 0.42f;

        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);

        // Background badge circle & expression-keyed ring
        int bgColor;
        int ringColor;
        switch (expr) {
            case FOCUSED_MISSION:
                bgColor = 0xFF1E2952;
                ringColor = COLOR_SKY;
                break;
            case ALERT_APPROVAL:
                bgColor = 0xFF3B152A;
                ringColor = COLOR_CORAL;
                break;
            case OFFLINE:
                bgColor = 0xFF2B2620;
                ringColor = COLOR_AMBER;
                break;
            case SLEEPING:
                bgColor = 0xFF171A38;
                ringColor = COLOR_LAVENDER;
                break;
            case HAPPY_CALM:
            default:
                bgColor = 0xFF1B2B4B;
                ringColor = COLOR_SKY;
                break;
        }
        p.setStyle(Paint.Style.FILL);
        p.setColor(bgColor);
        c.drawCircle(cx, w * 0.5f, w * 0.46f, p);

        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(w * 0.042f);
        p.setColor(ringColor);
        c.drawCircle(cx, w * 0.5f, w * 0.45f, p);

        // Back hair silhouette
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        RectF backHair = new RectF(cx - r * 0.84f, cy - r * 0.88f, cx + r * 0.84f, cy + r * 0.88f);
        c.drawOval(backHair, p);

        // Face oval
        p.setColor(COLOR_SKIN);
        RectF face = new RectF(cx - r * 0.62f, cy - r * 0.54f, cx + r * 0.62f, cy + r * 0.66f);
        c.drawOval(face, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(w * 0.022f);
        p.setColor(COLOR_INK);
        c.drawOval(face, p);

        // Front hair bangs + playful side locks
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        Path bangs = new Path();
        bangs.moveTo(cx - r * 0.72f, cy - r * 0.08f);
        bangs.quadTo(cx - r * 0.68f, cy - r * 0.86f, cx, cy - r * 0.86f);
        bangs.quadTo(cx + r * 0.68f, cy - r * 0.86f, cx + r * 0.72f, cy - r * 0.08f);
        bangs.lineTo(cx + r * 0.42f, cy - r * 0.34f);
        bangs.lineTo(cx + r * 0.16f, cy - r * 0.18f);
        bangs.lineTo(cx - r * 0.06f, cy - r * 0.36f);
        bangs.lineTo(cx - r * 0.36f, cy - r * 0.16f);
        bangs.close();
        c.drawPath(bangs, p);

        // Subtle cyan hair sheen
        p.setColor(COLOR_HAIR_HI);
        RectF sheen = new RectF(cx - r * 0.38f, cy - r * 0.72f, cx + r * 0.34f, cy - r * 0.56f);
        c.drawOval(sheen, p);

        // Golden 4-point star hairpin (Astra Navi signature mark)
        drawStar(c, cx + r * 0.42f, cy - r * 0.52f, r * 0.17f, COLOR_SUN, COLOR_INK, w * 0.015f);

        // Soft cheek blush
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_BLUSH);
        p.setAlpha(expr == Expression.ALERT_APPROVAL ? 165 : 115);
        c.drawOval(
                new RectF(cx - r * 0.46f, cy + r * 0.14f, cx - r * 0.22f, cy + r * 0.27f), p);
        c.drawOval(
                new RectF(cx + r * 0.22f, cy + r * 0.14f, cx + r * 0.46f, cy + r * 0.27f), p);
        p.setAlpha(255);

        // Eyes, brows, mouth, and expression emblem
        float eyeY = cy + r * 0.02f;
        float eyeDx = r * 0.26f;

        if (expr == Expression.SLEEPING) {
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.03f);
            p.setColor(COLOR_INK);
            c.drawArc(
                    new RectF(cx - eyeDx - r * 0.13f, eyeY - r * 0.04f, cx - eyeDx + r * 0.13f, eyeY + r * 0.14f),
                    15f,
                    150f,
                    false,
                    p);
            c.drawArc(
                    new RectF(cx + eyeDx - r * 0.13f, eyeY - r * 0.04f, cx + eyeDx + r * 0.13f, eyeY + r * 0.14f),
                    15f,
                    150f,
                    false,
                    p);
            // Peaceful small smile
            p.setStrokeWidth(w * 0.022f);
            c.drawArc(
                    new RectF(cx - r * 0.10f, cy + r * 0.28f, cx + r * 0.10f, cy + r * 0.40f),
                    20f,
                    140f,
                    false,
                    p);
            // Floating zZ badge
            p.setStyle(Paint.Style.FILL);
            p.setColor(COLOR_SUN);
            p.setTextSize(w * 0.17f);
            p.setFakeBoldText(true);
            c.drawText("zZ", w * 0.72f, w * 0.24f, p);
        } else {
            // Eyes
            float eyeRadius = expr == Expression.ALERT_APPROVAL ? r * 0.16f : r * 0.14f;
            int irisColor =
                    expr == Expression.OFFLINE
                            ? COLOR_AMBER
                            : (expr == Expression.ALERT_APPROVAL ? COLOR_BLUSH : COLOR_EYE_IRIS);
            drawEye(c, cx - eyeDx, eyeY, eyeRadius, irisColor, expr == Expression.FOCUSED_MISSION);
            drawEye(c, cx + eyeDx, eyeY, eyeRadius, irisColor, expr == Expression.FOCUSED_MISSION);

            // Brows
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.024f);
            p.setColor(COLOR_INK);
            if (expr == Expression.FOCUSED_MISSION) {
                c.drawLine(cx - eyeDx - r * 0.12f, eyeY - r * 0.23f, cx - eyeDx + r * 0.12f, eyeY - r * 0.17f, p);
                c.drawLine(cx + eyeDx - r * 0.12f, eyeY - r * 0.17f, cx + eyeDx + r * 0.12f, eyeY - r * 0.23f, p);
            } else if (expr == Expression.ALERT_APPROVAL) {
                c.drawArc(
                        new RectF(cx - eyeDx - r * 0.13f, eyeY - r * 0.30f, cx - eyeDx + r * 0.13f, eyeY - r * 0.16f),
                        200f,
                        140f,
                        false,
                        p);
                c.drawArc(
                        new RectF(cx + eyeDx - r * 0.13f, eyeY - r * 0.30f, cx + eyeDx + r * 0.13f, eyeY - r * 0.16f),
                        200f,
                        140f,
                        false,
                        p);
            }

            // Mouth
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.026f);
            p.setColor(COLOR_INK);
            if (expr == Expression.ALERT_APPROVAL) {
                p.setStyle(Paint.Style.FILL);
                p.setColor(COLOR_BLUSH);
                c.drawOval(
                        new RectF(cx - r * 0.09f, cy + r * 0.28f, cx + r * 0.09f, cy + r * 0.44f), p);
                p.setStyle(Paint.Style.STROKE);
                p.setColor(COLOR_INK);
                c.drawOval(
                        new RectF(cx - r * 0.09f, cy + r * 0.28f, cx + r * 0.09f, cy + r * 0.44f), p);
            } else if (expr == Expression.FOCUSED_MISSION) {
                c.drawLine(cx - r * 0.10f, cy + r * 0.35f, cx + r * 0.11f, cy + r * 0.33f, p);
            } else {
                c.drawArc(
                        new RectF(cx - r * 0.15f, cy + r * 0.22f, cx + r * 0.15f, cy + r * 0.42f),
                        18f,
                        144f,
                        false,
                        p);
            }

            // Status emblem corner badge
            if (expr == Expression.ALERT_APPROVAL) {
                drawCornerBadge(c, w * 0.80f, w * 0.20f, w * 0.14f, COLOR_CORAL, "!");
            } else if (expr == Expression.FOCUSED_MISSION) {
                drawCornerBadge(c, w * 0.80f, w * 0.20f, w * 0.13f, COLOR_SKY, "✦");
            } else if (expr == Expression.OFFLINE) {
                drawCornerBadge(c, w * 0.80f, w * 0.80f, w * 0.14f, COLOR_AMBER, "⚡");
            }
        }
        return bmp;
    }

    private static void drawEye(
            Canvas c, float x, float y, float r, int irisColor, boolean narrowed) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        float topY = narrowed ? y - r * 0.72f : y - r;
        RectF oval = new RectF(x - r, topY, x + r, y + r);
        p.setColor(COLOR_PAPER);
        c.drawOval(oval, p);

        p.setColor(irisColor);
        c.drawCircle(x, y + r * 0.05f, r * 0.72f, p);

        p.setColor(COLOR_INK);
        c.drawCircle(x, y + r * 0.05f, r * 0.38f, p);

        // Specular catchlight
        p.setColor(Color.WHITE);
        c.drawCircle(x - r * 0.28f, y - r * 0.25f, r * 0.24f, p);
        c.drawCircle(x + r * 0.22f, y + r * 0.24f, r * 0.12f, p);

        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(Math.max(2f, r * 0.18f));
        p.setColor(COLOR_INK);
        c.drawOval(oval, p);
    }

    private static void drawStar(
            Canvas c, float cx, float cy, float r, int fill, int stroke, float strokeW) {
        Path star = new Path();
        star.moveTo(cx, cy - r);
        star.lineTo(cx + r * 0.32f, cy - r * 0.32f);
        star.lineTo(cx + r, cy);
        star.lineTo(cx + r * 0.32f, cy + r * 0.32f);
        star.lineTo(cx, cy + r);
        star.lineTo(cx - r * 0.32f, cy + r * 0.32f);
        star.lineTo(cx - r, cy);
        star.lineTo(cx - r * 0.32f, cy - r * 0.32f);
        star.close();
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setStyle(Paint.Style.FILL);
        p.setColor(fill);
        c.drawPath(star, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(strokeW);
        p.setColor(stroke);
        c.drawPath(star, p);
    }

    private static void drawCornerBadge(
            Canvas c, float cx, float cy, float r, int fill, String glyph) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setStyle(Paint.Style.FILL);
        p.setColor(fill);
        c.drawCircle(cx, cy, r, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(Math.max(2f, r * 0.16f));
        p.setColor(COLOR_INK);
        c.drawCircle(cx, cy, r, p);

        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_INK);
        p.setTextAlign(Paint.Align.CENTER);
        p.setFakeBoldText(true);
        p.setTextSize(r * 1.35f);
        Paint.FontMetrics fm = p.getFontMetrics();
        float textY = cy - (fm.ascent + fm.descent) * 0.5f;
        c.drawText(glyph, cx, textY, p);
    }
}
