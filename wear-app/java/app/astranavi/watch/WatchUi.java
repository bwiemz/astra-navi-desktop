package app.astranavi.watch;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.text.LineBreakConfig;
import android.graphics.text.LineBreaker;
import android.os.Build;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import app.astranavi.core.QuestionFacts;

/**
 * The few parts the watch's pages are made of. No text is smaller than 13 sp, and everything that
 * can be tapped is 48 dp high and as wide as the page.
 */
final class WatchUi {
    enum Level {
        FILLED,
        /** To allow what cannot be taken back. */
        FINAL,
        QUIET,
        TEXT
    }

    private WatchUi() {}

    static int dp(Context ctx, float value) {
        return Math.round(
                TypedValue.applyDimension(
                        TypedValue.COMPLEX_UNIT_DIP, value, ctx.getResources().getDisplayMetrics()));
    }

    static LinearLayout column(Context ctx) {
        LinearLayout column = new LinearLayout(ctx);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL);
        return column;
    }

    static void add(LinearLayout column, View view, float above) {
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.topMargin = dp(column.getContext(), above);
        Context ctx = column.getContext();
        if (column.getChildCount() == 0
                && ctx.getResources().getConfiguration().isScreenRound()) {
            // Up there a round watch is narrow: the first line keeps away from the ring.
            int narrow = ctx.getResources().getDisplayMetrics().widthPixels / 10;
            place.leftMargin = narrow;
            place.rightMargin = narrow;
        }
        column.addView(view, place);
    }

    private static TextView text(Context ctx, CharSequence words, float sp, int weight, int color) {
        TextView view = new TextView(ctx);
        view.setText(words);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTypeface(Typeface.create(Typeface.SANS_SERIF, weight, false));
        view.setTextColor(ctx.getColor(color));
        view.setLineSpacing(0f, 1.1f);
        view.setGravity(Gravity.CENTER_HORIZONTAL);
        view.setBreakStrategy(LineBreaker.BREAK_STRATEGY_BALANCED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Japanese lines end between phrases and not inside a word.
            view.setLineBreakWordStyle(LineBreakConfig.LINE_BREAK_WORD_STYLE_PHRASE);
        }
        return view;
    }

    static TextView title(Context ctx, CharSequence words) {
        TextView view = text(ctx, words, 16f, 600, R.color.watch_text);
        view.setAccessibilityHeading(true);
        return view;
    }

    static TextView body(Context ctx, CharSequence words) {
        return text(ctx, words, 15f, 400, R.color.watch_text);
    }

    static TextView small(Context ctx, CharSequence words) {
        return text(ctx, words, 13f, 400, R.color.watch_soft);
    }

    /** An answer the PC has checked. Its text may hold any name, so it always runs from the left. */
    static TextView fact(Context ctx, CharSequence words, QuestionFacts.Tone tone) {
        int color =
                switch (tone) {
                    case PLAIN, OK -> R.color.watch_text;
                    case CARE -> R.color.watch_sun;
                    case FINAL -> R.color.watch_danger;
                };
        TextView view = text(ctx, words, 14f, 500, color);
        view.setTextDirection(View.TEXT_DIRECTION_LTR);
        return view;
    }

    /** The small line that says what kind of page this is. */
    static TextView kind(Context ctx, CharSequence words) {
        return text(ctx, words, 13f, 600, R.color.watch_sun);
    }

    static TextView live(TextView view) {
        view.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        return view;
    }

    /** Four digits to be read from a wrist and typed elsewhere. */
    static TextView code(Context ctx, String digits) {
        TextView view = text(ctx, digits, 34f, 600, R.color.watch_text);
        // In dp, with room to spare on the smallest watch: it is large at every text size.
        view.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 38f);
        view.setLetterSpacing(0.18f);
        view.setTextDirection(View.TEXT_DIRECTION_LTR);
        view.setContentDescription(digits.replaceAll("(?=\\d)(?!^)", " "));
        return view;
    }

    /** What would run, letter for letter: nothing of it is cut or put on fewer lines. */
    static TextView command(Context ctx, CharSequence words) {
        TextView view = text(ctx, words, 13f, 500, R.color.watch_text);
        view.setTypeface(Typeface.create(Typeface.MONOSPACE, 500, false));
        view.setGravity(Gravity.START);
        view.setTextDirection(View.TEXT_DIRECTION_LTR);
        view.setBackground(ground(ctx, ctx.getColor(R.color.watch_card), 14f));
        view.setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 10), dp(ctx, 8));
        return view;
    }

    static Button button(Context ctx, int words, Level level, View.OnClickListener act) {
        Button button = new Button(ctx);
        button.setText(words);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        button.setTypeface(Typeface.create(Typeface.SANS_SERIF, 600, false));
        button.setStateListAnimator(null);
        button.setElevation(0f);
        int fill =
                switch (level) {
                    case FILLED -> ctx.getColor(R.color.watch_sky);
                    case FINAL -> ctx.getColor(R.color.watch_danger);
                    case QUIET -> ctx.getColor(R.color.watch_card);
                    case TEXT -> Color.TRANSPARENT;
                };
        int ink =
                switch (level) {
                    case FILLED, FINAL -> R.color.watch_on_sky;
                    case QUIET -> R.color.watch_text;
                    case TEXT -> R.color.watch_sky;
                };
        int[][] states = {new int[] {-android.R.attr.state_enabled}, new int[] {}};
        button.setTextColor(
                new ColorStateList(
                        states, new int[] {ctx.getColor(R.color.watch_soft), ctx.getColor(ink)}));
        GradientDrawable ground = ground(ctx, Color.TRANSPARENT, 24f);
        ground.setColor(
                new ColorStateList(
                        states,
                        new int[] {
                            level == Level.TEXT ? fill : ctx.getColor(R.color.watch_card), fill
                        }));
        button.setBackground(
                new RippleDrawable(
                        ColorStateList.valueOf(ctx.getColor(R.color.watch_ripple)),
                        ground,
                        ground(ctx, Color.WHITE, 24f)));
        button.setMinHeight(dp(ctx, 48));
        button.setMinimumHeight(dp(ctx, 48));
        button.setMinimumWidth(0);
        button.setPadding(dp(ctx, 10), dp(ctx, 6), dp(ctx, 10), dp(ctx, 6));
        button.setOnClickListener(act);
        return button;
    }

    /** A field with its name above it, which stays readable while something is typed. */
    static EditText field(Context ctx, LinearLayout page, int name, int id) {
        TextView label = text(ctx, ctx.getString(name), 13f, 600, R.color.watch_soft);
        label.setLabelFor(id);
        add(page, label, 10f);
        EditText input = new EditText(ctx);
        input.setId(id);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        input.setTextColor(ctx.getColor(R.color.watch_text));
        GradientDrawable box = ground(ctx, ctx.getColor(R.color.watch_card), 14f);
        box.setStroke(dp(ctx, 1), ctx.getColor(R.color.watch_line));
        input.setBackground(box);
        input.setMinHeight(dp(ctx, 48));
        input.setMinimumHeight(dp(ctx, 48));
        input.setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6));
        add(page, input, 4f);
        return input;
    }

    static GradientDrawable ground(Context ctx, int color, float radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(ctx, radius));
        return shape;
    }
}
