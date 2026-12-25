package app.astranavi.station;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.graphics.text.LineBreakConfig;
import android.os.Build;
import android.os.Bundle;
import android.os.Parcelable;
import android.text.InputType;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ReplacementSpan;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Space;
import android.widget.Switch;
import android.widget.TextView;

/**
 * The parts every native screen is made of. They follow her page: one quiet ground, white (or
 * deep blue) cards, one filled button per screen, no outlines around text and no shadows.
 *
 * <p>Everything that can be touched is at least 48 dp high, every size of type is in sp, and
 * nothing has a fixed height, so a screen still works with the largest font.
 */
final class Ui {
    /** How loud a button is. One FILLED button per screen: the thing most people came to do. */
    enum Level {
        FILLED,
        QUIET,
        TEXT,
        /** A calm button for something that takes away: danger words, no fill. */
        DANGER_TEXT,
        /** The last step of something that cannot be taken back. */
        DANGER
    }

    enum Tone {
        PLAIN,
        WARN,
        DANGER,
        OK
    }

    static final float PAGE_EDGE = 16f;
    private static final float CARD_RADIUS = 16f;
    private static final float CONTROL_RADIUS = 16f;
    private static final float FIELD_RADIUS = 12f;
    private static final float SHEET_RADIUS = 28f;
    static final float MAX_COLUMN = 560f;

    private Ui() {}

    static int dp(Context ctx, float value) {
        return Math.round(
                TypedValue.applyDimension(
                        TypedValue.COMPLEX_UNIT_DIP, value, ctx.getResources().getDisplayMetrics()));
    }

    // ------------------------------------------------------------------------------- words

    private static TextView text(
            Context ctx, CharSequence words, float sp, int weight, int color, float line) {
        TextView view = new TextView(ctx);
        view.setText(words);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTypeface(Typeface.create(Typeface.SANS_SERIF, weight, false));
        view.setTextColor(ctx.getColor(color));
        view.setLineHeight(Math.round(view.getTextSize() * line));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Japanese lines end between phrases and not inside a word.
            view.setLineBreakWordStyle(LineBreakConfig.LINE_BREAK_WORD_STYLE_PHRASE);
        }
        return view;
    }

    /** The one big line of a screen without a bar title. */
    static TextView pageTitle(Context ctx, CharSequence words) {
        TextView view = text(ctx, words, 24f, 700, R.color.text, 1.25f);
        view.setAccessibilityHeading(true);
        return view;
    }

    static TextView title(Context ctx, CharSequence words) {
        TextView view = text(ctx, words, 20f, 600, R.color.text, 1.25f);
        view.setAccessibilityHeading(true);
        return view;
    }

    /** The small heading over a group of rows. */
    static TextView section(Context ctx, CharSequence words) {
        TextView view = text(ctx, words, 14f, 600, R.color.soft, 1.3f);
        view.setAccessibilityHeading(true);
        view.setPadding(dp(ctx, 4), dp(ctx, 20), dp(ctx, 4), dp(ctx, 8));
        return view;
    }

    static TextView body(Context ctx, CharSequence words) {
        return text(ctx, words, 16f, 400, R.color.text, 1.5f);
    }

    static TextView strong(Context ctx, CharSequence words) {
        return text(ctx, words, 16f, 600, R.color.text, 1.35f);
    }

    static TextView small(Context ctx, CharSequence words) {
        return text(ctx, words, 14f, 400, R.color.soft, 1.45f);
    }

    static TextView meta(Context ctx, CharSequence words) {
        return text(ctx, words, 13f, 400, R.color.quietest, 1.4f);
    }

    /** A line that says how something went. A screen reader reads it out when it changes. */
    static TextView live(TextView view) {
        view.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        return view;
    }

    /** Has a screen reader say something that is not a change to a view it is on. */
    @SuppressWarnings("deprecation")
    static void announce(View view, CharSequence words) {
        view.announceForAccessibility(words);
    }

    // ------------------------------------------------------------------------------ boxes

    static GradientDrawable shape(Context ctx, int color, float radius) {
        GradientDrawable box = new GradientDrawable();
        box.setColor(ctx.getColor(color));
        box.setCornerRadius(dp(ctx, radius));
        return box;
    }

    static GradientDrawable outline(Context ctx, int fill, int line, float width, float radius) {
        GradientDrawable box = shape(ctx, fill, radius);
        box.setStroke(dp(ctx, width), ctx.getColor(line));
        return box;
    }

    private static Drawable pressed(Context ctx, Drawable ground, float radius) {
        GradientDrawable mask = new GradientDrawable();
        mask.setColor(Color.WHITE);
        mask.setCornerRadius(dp(ctx, radius));
        return new RippleDrawable(
                ColorStateList.valueOf(ctx.getColor(R.color.ripple)), ground, mask);
    }

    static LinearLayout column(Context ctx) {
        LinearLayout column = new LinearLayout(ctx);
        column.setOrientation(LinearLayout.VERTICAL);
        return column;
    }

    static LinearLayout.LayoutParams wide() {
        return new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    static LinearLayout.LayoutParams wide(Context ctx, float top) {
        LinearLayout.LayoutParams place = wide();
        place.topMargin = dp(ctx, top);
        return place;
    }

    /** Adds a view below the last one, with that much air above it. */
    static <V extends View> V add(LinearLayout column, V view, float top) {
        column.addView(view, wide(column.getContext(), top));
        return view;
    }

    /** The ground of one row of a card that is too long to draw at once. */
    static GradientDrawable part(Context ctx, boolean first, boolean last) {
        GradientDrawable box = new GradientDrawable();
        box.setColor(ctx.getColor(R.color.card));
        float r = dp(ctx, CARD_RADIUS);
        float top = first ? r : 0f;
        float end = last ? r : 0f;
        box.setCornerRadii(new float[] {top, top, top, top, end, end, end, end});
        return box;
    }

    /** A card for rows: they bring their own padding and touch its edges. */
    static LinearLayout rows(Context ctx) {
        LinearLayout card = column(ctx);
        card.setBackground(shape(ctx, R.color.card, CARD_RADIUS));
        card.setClipToOutline(true);
        return card;
    }

    /** A card for words and fields. */
    static LinearLayout card(Context ctx) {
        LinearLayout card = rows(ctx);
        int pad = dp(ctx, 16);
        card.setPadding(pad, pad, pad, pad);
        return card;
    }

    static View divider(Context ctx) {
        View line = new View(ctx);
        line.setBackgroundColor(ctx.getColor(R.color.line));
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(ctx, 1)));
        place.setMarginStart(dp(ctx, 16));
        line.setLayoutParams(place);
        return line;
    }

    /** Something worth saying, set off by a soft tint and an icon, never by colour alone. */
    static LinearLayout notice(Context ctx, Tone tone, CharSequence words) {
        LinearLayout box = new LinearLayout(ctx);
        box.setGravity(Gravity.CENTER_VERTICAL);
        int ground =
                tone == Tone.WARN
                        ? R.color.sun_soft
                        : tone == Tone.DANGER ? R.color.danger_soft : R.color.sky_soft;
        int ink =
                tone == Tone.WARN
                        ? R.color.sun
                        : tone == Tone.DANGER ? R.color.danger : tone == Tone.OK ? R.color.ok : R.color.sky_text;
        box.setBackground(shape(ctx, ground, FIELD_RADIUS));
        box.setPadding(dp(ctx, 12), dp(ctx, 10), dp(ctx, 12), dp(ctx, 10));
        boolean alarm = tone == Tone.WARN || tone == Tone.DANGER;
        ImageView mark = icon(ctx, alarm ? R.drawable.ic_warn : R.drawable.ic_info, ink);
        LinearLayout.LayoutParams markPlace =
                new LinearLayout.LayoutParams(dp(ctx, 20), dp(ctx, 20));
        markPlace.setMarginEnd(dp(ctx, 10));
        box.addView(mark, markPlace);
        TextView said = small(ctx, words);
        said.setTextColor(ctx.getColor(R.color.text));
        box.addView(said, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        box.setTag(said);
        return box;
    }

    /** Changes what a notice says and shows it; empty words take it away. */
    static void say(LinearLayout notice, CharSequence words) {
        boolean some = words != null && words.length() > 0;
        if (some) ((TextView) notice.getTag()).setText(words);
        notice.setVisibility(some ? View.VISIBLE : View.GONE);
    }

    static ImageView icon(Context ctx, int drawable, int color) {
        ImageView view = new ImageView(ctx);
        view.setImageResource(drawable);
        view.setImageTintList(ColorStateList.valueOf(ctx.getColor(color)));
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return view;
    }

    static Drawable tinted(Context ctx, int drawable, int color) {
        Drawable picture = ctx.getDrawable(drawable);
        if (picture == null) return null;
        picture = picture.mutate();
        picture.setTint(ctx.getColor(color));
        return picture;
    }

    // ---------------------------------------------------------------------------- buttons

    static Button button(Context ctx, int label, Level level, View.OnClickListener act) {
        return button(ctx, ctx.getString(label), level, act);
    }

    static Button button(Context ctx, CharSequence label, Level level, View.OnClickListener act) {
        Button button = new Button(ctx);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        button.setTypeface(Typeface.create(Typeface.SANS_SERIF, 600, false));
        button.setStateListAnimator(null);
        button.setElevation(0f);
        int ground = Color.TRANSPARENT;
        int ink = R.color.sky_text;
        switch (level) {
            case FILLED:
                ground = ctx.getColor(R.color.sky);
                ink = R.color.on_sky;
                break;
            case QUIET:
                ground = ctx.getColor(R.color.quiet_button);
                ink = R.color.text;
                break;
            case DANGER:
                ground = ctx.getColor(R.color.danger_soft);
                ink = R.color.danger;
                break;
            case DANGER_TEXT:
                ink = R.color.danger;
                break;
            case TEXT:
            default:
                break;
        }
        int[][] states = {new int[] {-android.R.attr.state_enabled}, new int[] {}};
        GradientDrawable fill = new GradientDrawable();
        fill.setCornerRadius(dp(ctx, CONTROL_RADIUS));
        fill.setColor(new ColorStateList(states, new int[] {ground == Color.TRANSPARENT ? ground : ctx.getColor(R.color.quiet_button), ground}));
        button.setTextColor(
                new ColorStateList(states, new int[] {ctx.getColor(R.color.quietest), ctx.getColor(ink)}));
        button.setBackground(pressed(ctx, fill, CONTROL_RADIUS));
        button.setMinHeight(dp(ctx, 48));
        button.setMinimumHeight(dp(ctx, 48));
        button.setMinWidth(0);
        button.setMinimumWidth(dp(ctx, 64));
        button.setPadding(dp(ctx, 16), dp(ctx, 10), dp(ctx, 16), dp(ctx, 10));
        if (act != null) button.setOnClickListener(act);
        return button;
    }

    /** Puts a picture right before a button's words, and with them in the middle. */
    static Button withIcon(Button button, int drawable, int color) {
        Context ctx = button.getContext();
        CharSequence words = button.getText();
        Drawable picture = tinted(ctx, drawable, color);
        picture.setBounds(0, 0, dp(ctx, 24), dp(ctx, 24));
        SpannableStringBuilder both = new SpannableStringBuilder("\u00a0\u00a0\u00a0").append(words);
        both.setSpan(new Beside(picture), 0, 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        button.setText(both);
        button.setContentDescription(words);
        return button;
    }

    /** A picture in a line of words, level with their middle, that leaves the line's height alone. */
    private static final class Beside extends ReplacementSpan {
        private final Drawable picture;

        Beside(Drawable picture) {
            this.picture = picture;
        }

        @Override
        public int getSize(
                Paint paint, CharSequence text, int start, int end, Paint.FontMetricsInt line) {
            return picture.getBounds().width();
        }

        @Override
        public void draw(
                Canvas canvas,
                CharSequence text,
                int start,
                int end,
                float x,
                int top,
                int y,
                int bottom,
                Paint paint) {
            canvas.save();
            canvas.translate(
                    x, y + (paint.ascent() + paint.descent() - picture.getBounds().height()) / 2f);
            picture.draw(canvas);
            canvas.restore();
        }
    }

    /** Dark or light signs in the phone's two bars. Before Android 11 by the older flags. */
    @SuppressWarnings("deprecation")
    static void barSigns(Window window, boolean dark) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController bars = window.getInsetsController();
            int both =
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS;
            if (bars != null) bars.setSystemBarsAppearance(dark ? both : 0, both);
        } else {
            View decor = window.getDecorView();
            int flags = decor.getSystemUiVisibility();
            int both =
                    View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            decor.setSystemUiVisibility(dark ? flags | both : flags & ~both);
        }
    }

    /** A 48 dp target with only a picture; the words are for screen readers and long presses. */
    static ImageButton iconButton(Context ctx, int drawable, int words, View.OnClickListener act) {
        ImageButton button = new ImageButton(ctx);
        button.setImageResource(drawable);
        button.setImageTintList(ColorStateList.valueOf(ctx.getColor(R.color.text)));
        button.setBackground(pressed(ctx, null, 24f));
        button.setScaleType(ImageView.ScaleType.CENTER);
        button.setMinimumWidth(dp(ctx, 48));
        button.setMinimumHeight(dp(ctx, 48));
        button.setContentDescription(ctx.getString(words));
        button.setTooltipText(ctx.getString(words));
        button.setOnClickListener(act);
        return button;
    }

    /** The round button of the talk screen and of the message field. */
    static ImageButton round(
            Context ctx, int drawable, int words, float size, int fill, int ink, View.OnClickListener act) {
        ImageButton button = iconButton(ctx, drawable, words, act);
        paintRound(button, drawable, words, size, fill, ink);
        return button;
    }

    static void paintRound(ImageButton button, int drawable, int words, float size, int fill, int ink) {
        Context ctx = button.getContext();
        button.setImageResource(drawable);
        button.setImageTintList(ColorStateList.valueOf(ctx.getColor(ink)));
        button.setBackground(pressed(ctx, shape(ctx, fill, size / 2f), size / 2f));
        button.setContentDescription(ctx.getString(words));
        button.setTooltipText(ctx.getString(words));
        int pad = Math.round(dp(ctx, size) * 0.29f);
        button.setPadding(pad, pad, pad, pad);
        button.setScaleType(ImageView.ScaleType.FIT_CENTER);
    }

    /** Two answers side by side, one above the other when the words need the room. */
    static LinearLayout pair(Context ctx, View first, View second) {
        Pair pair = new Pair(ctx);
        pair.addView(first);
        pair.addView(second);
        return pair;
    }

    private static final class Pair extends LinearLayout {
        Pair(Context ctx) {
            super(ctx);
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int gap = dp(getContext(), 8);
            int half = (View.MeasureSpec.getSize(widthSpec) - gap) / 2;
            int free = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED);
            boolean fits = View.MeasureSpec.getMode(widthSpec) != View.MeasureSpec.UNSPECIFIED;
            for (int i = 0; i < getChildCount(); i++) {
                getChildAt(i).measure(free, free);
                if (getChildAt(i).getMeasuredWidth() > half) fits = false;
            }
            setOrientation(fits ? HORIZONTAL : VERTICAL);
            for (int i = 0; i < getChildCount(); i++) {
                LayoutParams place =
                        fits
                                ? new LayoutParams(0, LayoutParams.MATCH_PARENT, 1f)
                                : new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                if (i > 0) {
                    if (fits) place.setMarginStart(gap);
                    else place.topMargin = gap;
                }
                getChildAt(i).setLayoutParams(place);
            }
            super.onMeasure(widthSpec, heightSpec);
        }
    }

    // ------------------------------------------------------------------------------ fields

    /** A text field with its label above it (never only inside it) and room for what is wrong. */
    static final class Field extends LinearLayout {
        final EditText input;
        private final TextView help;
        private final CharSequence helpWords;

        Field(Context ctx, int id, int label, CharSequence helpWords, int inputType) {
            super(ctx);
            setOrientation(VERTICAL);
            this.helpWords = helpWords;
            TextView name = text(ctx, ctx.getString(label), 14f, 600, R.color.text, 1.35f);
            name.setPadding(dp(ctx, 2), 0, 0, dp(ctx, 6));
            addView(name);
            input = editText(ctx, id, inputType);
            name.setLabelFor(id);
            addView(input, wide());
            help = small(ctx, helpWords == null ? "" : helpWords);
            help.setPadding(dp(ctx, 2), dp(ctx, 6), 0, 0);
            help.setVisibility(helpWords == null ? GONE : VISIBLE);
            live(help);
            addView(help);
        }

        String value() {
            return input.getText() == null ? "" : input.getText().toString().trim();
        }

        /** Says under the field what is wrong with it, or takes that away again. */
        void wrong(CharSequence words) {
            boolean bad = words != null;
            help.setText(bad ? words : helpWords == null ? "" : helpWords);
            help.setTextColor(getContext().getColor(bad ? R.color.danger : R.color.soft));
            help.setVisibility(help.getText().length() == 0 ? GONE : VISIBLE);
            input.setBackground(fieldGround(getContext(), bad));
            if (bad) input.requestFocus();
        }
    }

    /** Adds words from outside to what stands in a field already. False when there was nothing to add. */
    static boolean putBehind(EditText field, String more) {
        String extra = more == null ? "" : more.trim();
        String now = field.getText().toString();
        if (extra.isEmpty() || now.contains(extra)) return false;
        field.setText(now.trim().isEmpty() ? extra : now + "\n" + extra);
        field.setSelection(field.length());
        return true;
    }

    /**
     * Puts the cursor into a field and brings the keyboard up. Android has no keyboard for a window
     * that is not in front yet, as after coming back from another page: then it comes with that.
     */
    static void type(EditText field) {
        field.requestFocus();
        Runnable keyboard =
                () -> field.getContext()
                                .getSystemService(InputMethodManager.class)
                                .showSoftInput(field, InputMethodManager.SHOW_IMPLICIT);
        if (field.hasWindowFocus()) {
            field.post(keyboard);
            return;
        }
        field.getViewTreeObserver()
                .addOnWindowFocusChangeListener(
                        new ViewTreeObserver.OnWindowFocusChangeListener() {
                            @Override
                            public void onWindowFocusChanged(boolean front) {
                                if (!front) return;
                                field.getViewTreeObserver().removeOnWindowFocusChangeListener(this);
                                if (field.isFocused()) field.post(keyboard);
                            }
                        });
    }

    private static Drawable fieldGround(Context ctx, boolean wrong) {
        StateListDrawable ground = new StateListDrawable();
        ground.addState(
                new int[] {android.R.attr.state_focused},
                outline(ctx, R.color.field, wrong ? R.color.danger : R.color.sky_text, 2f, FIELD_RADIUS));
        ground.addState(
                new int[] {},
                outline(ctx, R.color.field, wrong ? R.color.danger : R.color.field_line, wrong ? 2f : 1f, FIELD_RADIUS));
        return ground;
    }

    static EditText editText(Context ctx, int id, int inputType) {
        EditText input = new EditText(ctx);
        input.setId(id);
        input.setInputType(inputType);
        input.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        input.setTypeface(Typeface.create(Typeface.SANS_SERIF, 400, false));
        input.setTextColor(ctx.getColor(R.color.text));
        input.setHintTextColor(ctx.getColor(R.color.quietest));
        input.setBackground(fieldGround(ctx, false));
        input.setPadding(dp(ctx, 14), dp(ctx, 12), dp(ctx, 14), dp(ctx, 12));
        input.setMinHeight(dp(ctx, 48));
        input.setMinimumHeight(dp(ctx, 48));
        if ((inputType & InputType.TYPE_TEXT_FLAG_MULTI_LINE) == 0) input.setSingleLine(true);
        return input;
    }

    // -------------------------------------------------------------------------------- rows

    /** A row with an icon, a title and a line under it. The whole row is the target. */
    static LinearLayout row(
            Context ctx, int icon, CharSequence title, CharSequence sub, View.OnClickListener open) {
        LinearLayout row = rowBase(ctx, icon, title, sub);
        if (open != null) {
            row.addView(icon(ctx, R.drawable.ic_next, R.color.quietest), square(ctx, 20f, 8f, 0f));
            row.setOnClickListener(open);
            row.setAccessibilityDelegate(new Role(Button.class.getName(), null));
        }
        return row;
    }

    private static LinearLayout.LayoutParams square(Context ctx, float size, float before, float after) {
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(dp(ctx, size), dp(ctx, size));
        place.setMarginStart(dp(ctx, before));
        place.setMarginEnd(dp(ctx, after));
        return place;
    }

    private static LinearLayout rowBase(Context ctx, int icon, CharSequence title, CharSequence sub) {
        LinearLayout row = new LinearLayout(ctx);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(dp(ctx, 56));
        row.setPadding(dp(ctx, 16), dp(ctx, 10), dp(ctx, 14), dp(ctx, 10));
        row.setBackground(pressed(ctx, null, 0f));
        if (icon != 0) row.addView(icon(ctx, icon, R.color.soft), square(ctx, 24f, 0f, 14f));
        LinearLayout words = column(ctx);
        TextView name = text(ctx, title, 16f, 500, R.color.text, 1.3f);
        words.addView(name);
        TextView line = small(ctx, sub == null ? "" : sub);
        line.setVisibility(sub == null || sub.length() == 0 ? View.GONE : View.VISIBLE);
        line.setPadding(0, dp(ctx, 2), 0, 0);
        words.addView(line);
        row.addView(words, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.setTag(line);
        return row;
    }

    /** Changes the second line of a row. */
    static void rowSays(View row, CharSequence words) {
        TextView line = (TextView) row.getTag();
        line.setText(words);
        line.setVisibility(words == null || words.length() == 0 ? View.GONE : View.VISIBLE);
    }

    interface Turned {
        void to(boolean on);
    }

    /** A row with a switch. It takes effect at once; there is nothing to save. */
    static final class SwitchRow extends LinearLayout {
        private final Switch toggle;

        SwitchRow(Context ctx, Drawable picture, CharSequence title, CharSequence sub, boolean on, Turned act) {
            super(ctx);
            LinearLayout inner = rowBase(ctx, 0, title, sub);
            if (picture != null) {
                ImageView face = new ImageView(ctx);
                face.setImageDrawable(picture);
                inner.addView(face, 0, square(ctx, 32f, 0f, 14f));
            }
            toggle = new Switch(ctx);
            toggle.setThumbDrawable(ctx.getDrawable(R.drawable.switch_thumb));
            toggle.setTrackDrawable(ctx.getDrawable(R.drawable.switch_track));
            toggle.setTrackTintList(null);
            toggle.setThumbTintList(null);
            toggle.setShowText(false);
            toggle.setSwitchMinWidth(dp(ctx, 48));
            toggle.setBackground(null);
            toggle.setChecked(on);
            toggle.setClickable(false);
            toggle.setFocusable(false);
            toggle.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            LinearLayout.LayoutParams end =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            end.setMarginStart(dp(ctx, 12));
            inner.addView(toggle, end);
            inner.setOnClickListener(
                    view -> {
                        toggle.toggle();
                        if (act != null) act.to(toggle.isChecked());
                    });
            inner.setAccessibilityDelegate(new Role(Switch.class.getName(), toggle));
            addView(inner, wide());
        }

        boolean on() {
            return toggle.isChecked();
        }

        void set(boolean on) {
            toggle.setChecked(on);
        }

        void allow(boolean enabled) {
            getChildAt(0).setEnabled(enabled);
            toggle.setEnabled(enabled);
            setAlpha(enabled ? 1f : 0.55f);
        }
    }

    static SwitchRow switchRow(Context ctx, int title, int sub, boolean on, Turned act) {
        return new SwitchRow(
                ctx, null, ctx.getString(title), sub == 0 ? null : ctx.getString(sub), on, act);
    }

    /** Tells a screen reader what a row is, and for a switch whether it is on. */
    private static final class Role extends View.AccessibilityDelegate {
        private final String className;
        private final Switch toggle;

        Role(String className, Switch toggle) {
            this.className = className;
            this.toggle = toggle;
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
            super.onInitializeAccessibilityNodeInfo(host, info);
            info.setClassName(className);
            if (toggle != null) {
                info.setCheckable(true);
                info.setChecked(toggle.isChecked());
            }
        }

        @Override
        public boolean performAccessibilityAction(View host, int action, Bundle args) {
            return super.performAccessibilityAction(host, action, args);
        }
    }

    /** A line that opens and closes what is under it: for what most people never need. */
    static Fold fold(Context ctx, int title, View inside, boolean open) {
        return new Fold(ctx, title, inside, open);
    }

    static final class Fold extends LinearLayout {
        private static final String OPEN = "open";

        private final View inside;
        private final View head;
        private final ImageView arrow;

        private Fold(Context ctx, int title, View inside, boolean open) {
            super(ctx);
            this.inside = inside;
            setOrientation(VERTICAL);
            // Android keeps the state only of views with an id; of each title a screen has one.
            setId(title);
            LinearLayout line = new LinearLayout(ctx);
            line.setGravity(Gravity.CENTER_VERTICAL);
            line.setMinimumHeight(dp(ctx, 48));
            line.setPadding(dp(ctx, 4), dp(ctx, 8), dp(ctx, 4), dp(ctx, 8));
            line.setBackground(pressed(ctx, null, 12f));
            TextView name = text(ctx, ctx.getString(title), 14f, 600, R.color.sky_text, 1.35f);
            line.addView(name, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
            arrow = icon(ctx, R.drawable.ic_down, R.color.sky_text);
            line.addView(arrow, square(ctx, 20f, 8f, 0f));
            line.setOnClickListener(view -> open(!isOpen()));
            line.setAccessibilityDelegate(new Role(Button.class.getName(), null));
            head = line;
            addView(line, wide());
            addView(inside, wide());
            open(open);
        }

        private boolean isOpen() {
            return inside.getVisibility() == VISIBLE;
        }

        void open(boolean open) {
            inside.setVisibility(open ? VISIBLE : GONE);
            arrow.setRotation(open ? 180f : 0f);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                head.setStateDescription(
                        getContext().getString(open ? R.string.state_open : R.string.state_closed));
            }
        }

        /** What is open stays open when the screen is drawn again, with what is being typed in it. */
        @Override
        protected Parcelable onSaveInstanceState() {
            super.onSaveInstanceState();
            Bundle state = new Bundle();
            state.putBoolean(OPEN, isOpen());
            return state;
        }

        @Override
        protected void onRestoreInstanceState(Parcelable state) {
            super.onRestoreInstanceState(BaseSavedState.EMPTY_STATE);
            if (state instanceof Bundle) open(((Bundle) state).getBoolean(OPEN));
        }
    }

    // ------------------------------------------------------------------------------ screens

    /** The bar at the top: Back, the title and, on her own screens, her face before it. */
    static LinearLayout bar(Context ctx, CharSequence title, CharSequence sub, View face, View end, Runnable back) {
        LinearLayout bar = new LinearLayout(ctx);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setMinimumHeight(dp(ctx, 56));
        bar.setPadding(dp(ctx, back == null ? 16 : 4), dp(ctx, 4), dp(ctx, 8), dp(ctx, 4));
        if (back != null) {
            ImageButton arrow = iconButton(ctx, R.drawable.ic_back, R.string.back, view -> back.run());
            if (arrow.getDrawable() != null) arrow.getDrawable().setAutoMirrored(true);
            bar.addView(arrow, square(ctx, 48f, 0f, 4f));
        }
        if (face != null) {
            LinearLayout.LayoutParams place = square(ctx, 40f, 0f, 12f);
            bar.addView(face, place);
        }
        LinearLayout words = column(ctx);
        words.addView(title(ctx, title));
        TextView line = small(ctx, sub == null ? "" : sub);
        line.setVisibility(sub == null ? View.GONE : View.VISIBLE);
        live(line);
        words.addView(line);
        bar.addView(words, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        if (end != null) bar.addView(end);
        bar.setTag(line);
        return bar;
    }

    /**
     * A whole screen: the bar, a middle that scrolls, and a foot that stays (either may be null).
     * On a wide screen the middle keeps to a readable width.
     */
    static View screen(Context ctx, CharSequence name, View bar, View middle, View foot) {
        LinearLayout whole = column(ctx);
        whole.setBackgroundColor(ctx.getColor(R.color.page));
        whole.setAccessibilityPaneTitle(name);
        if (bar != null) whole.addView(bar, wide());
        ScrollView scroll = new ScrollView(ctx);
        scroll.setId(R.id.page_scroll);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        // In the margin, not over the words.
        scroll.setScrollBarStyle(View.SCROLLBARS_OUTSIDE_OVERLAY);
        int edge = dp(ctx, PAGE_EDGE);
        scroll.setPadding(edge, dp(ctx, 8), edge, dp(ctx, 24));
        scroll.addView(new Narrow(ctx, middle));
        whole.addView(
                scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        if (foot != null) whole.addView(new Narrow(ctx, foot), wide());
        return whole;
    }

    /** Holds one view to a readable width, in the middle. */
    private static final class Narrow extends FrameLayout {
        Narrow(Context ctx, View child) {
            super(ctx);
            addView(
                    child,
                    new LayoutParams(
                            LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int most = dp(getContext(), MAX_COLUMN);
            int width = View.MeasureSpec.getSize(widthSpec);
            int side = Math.max(0, (width - most) / 2);
            if (getPaddingLeft() != side) setPadding(side, 0, side, 0);
            super.onMeasure(widthSpec, heightSpec);
        }
    }

    static Space gap(Context ctx, float height) {
        Space space = new Space(ctx);
        space.setLayoutParams(
                new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, height)));
        return space;
    }

    // ------------------------------------------------------------------------------- sheets

    /**
     * A question that comes up from the bottom. The window keeps out of screenshots whenever the
     * screen under it does, and touches that arrive through another app's window are not taken.
     */
    @SuppressWarnings("deprecation")
    static Dialog sheet(Activity activity, LinearLayout content, boolean cancelable) {
        final Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(cancelable);
        dialog.setCanceledOnTouchOutside(cancelable);
        int pad = dp(activity, 24);
        content.setPadding(pad, pad, pad, pad);
        ScrollView scroll = new ScrollView(activity);
        scroll.setFilterTouchesWhenObscured(true);
        scroll.addView(
                new Narrow(activity, content),
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        GradientDrawable ground = new GradientDrawable();
        ground.setColor(activity.getColor(R.color.card));
        float r = dp(activity, SHEET_RADIUS);
        ground.setCornerRadii(new float[] {r, r, r, r, 0f, 0f, 0f, 0f});
        scroll.setBackground(ground);
        scroll.setClipToOutline(true);
        dialog.setContentView(scroll);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setGravity(Gravity.BOTTOM);
            window.setLayout(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            window.setDimAmount(0.45f);
            int secure =
                    activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE;
            if (secure != 0) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                // Down to the edge of the display, behind the bar for Back and Home.
                WindowManager.LayoutParams place = window.getAttributes();
                place.setFitInsetsTypes(WindowInsets.Type.statusBars());
                window.setAttributes(place);
                window.setDecorFitsSystemWindows(false);
                scroll.setOnApplyWindowInsetsListener(
                        (view, insets) -> {
                            Insets edge =
                                    insets.getInsets(
                                            WindowInsets.Type.navigationBars()
                                                    | WindowInsets.Type.displayCutout()
                                                    | WindowInsets.Type.ime());
                            view.setPadding(edge.left, 0, edge.right, edge.bottom);
                            return insets;
                        });
            }
        }
        dialog.show();
        return dialog;
    }

    /** The end of a fingerprint in groups that two people can read to each other. */
    static TextView print(Context ctx, String fingerprint) {
        TextView view = text(ctx, StationUiKit.tail(fingerprint), 17f, 600, R.color.text, 1.5f);
        view.setTypeface(Typeface.create(Typeface.MONOSPACE, 600, false));
        view.setGravity(Gravity.CENTER);
        view.setTextDirection(View.TEXT_DIRECTION_LTR);
        view.setAutoSizeTextTypeUniformWithConfiguration(9, 17, 1, TypedValue.COMPLEX_UNIT_SP);
        view.setMaxLines(2);
        view.setBackground(shape(ctx, R.color.field, FIELD_RADIUS));
        view.setPadding(dp(ctx, 12), dp(ctx, 12), dp(ctx, 12), dp(ctx, 12));
        view.setTextIsSelectable(true);
        return view;
    }
}
