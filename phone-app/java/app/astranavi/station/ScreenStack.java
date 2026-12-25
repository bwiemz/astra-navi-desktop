package app.astranavi.station;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.os.Build;
import android.os.Parcelable;
import android.util.SparseArray;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.util.ArrayDeque;

/**
 * The native screens, one on top of the other, over her page. Her page stays where it is while
 * they are open, so leaving the settings comes back to the same place, still signed in.
 *
 * <p>The phone's Back is taken only while there is somewhere to go back to inside the app. At any
 * other time it is left to the phone, which then shows its own way out.
 */
final class ScreenStack {
    /** One screen. It keeps what it knows in its own fields and can be drawn again at any time. */
    interface Screen {
        View draw();

        /** It is on top and the app is in front. */
        default void shown() {}

        /** Something else is on top, or the app has left the screen. */
        default void hidden() {}

        /** The phone has a network again. */
        default void networkBack() {}
    }

    private static final class Entry {
        final Screen screen;
        SparseArray<Parcelable> state;

        Entry(Screen screen) {
            this.screen = screen;
        }
    }

    private static final long MOVE_MS = 180L;

    private final Activity activity;
    private final FrameLayout host;
    private final Runnable changed;
    private final ArrayDeque<Entry> entries = new ArrayDeque<>();
    private boolean front;
    private boolean listening;
    private Object systemBack;

    /**
     * @param host holds the screen on top; it is taken off the display when there is none
     * @param changed runs whenever the stack has grown or shrunk
     */
    ScreenStack(Activity activity, FrameLayout host, Runnable changed) {
        this.activity = activity;
        this.host = host;
        this.changed = changed;
        host.setVisibility(View.GONE);
    }

    boolean isEmpty() {
        return entries.isEmpty();
    }

    int depth() {
        return entries.size();
    }

    Screen top() {
        Entry entry = entries.peek();
        return entry == null ? null : entry.screen;
    }

    /** The open screen of this kind, on top or further down, or null. */
    <T extends Screen> T find(Class<T> kind) {
        for (Entry entry : entries) {
            if (kind.isInstance(entry.screen)) return kind.cast(entry.screen);
        }
        return null;
    }

    /** Puts a screen on top. The one below it keeps its place. */
    void push(Screen screen) {
        leave();
        entries.push(new Entry(screen));
        show(true);
    }

    /** Puts a screen where the one on top is. */
    void replace(Screen screen) {
        leave();
        entries.poll();
        entries.push(new Entry(screen));
        show(false);
    }

    /** Makes this the only screen. */
    void reset(Screen screen) {
        leave();
        entries.clear();
        entries.push(new Entry(screen));
        show(false);
    }

    /** Makes this the screen at the bottom and leaves what is open on top of it. */
    void base(Screen screen) {
        if (entries.isEmpty()) {
            reset(screen);
            return;
        }
        entries.addLast(new Entry(screen));
        changed.run();
    }

    /** Takes all of them away: her page is on top again. */
    void clear() {
        if (entries.isEmpty()) return;
        leave();
        entries.clear();
        show(false);
    }

    /** Goes back one screen. False when there is none to go back from. */
    boolean back() {
        if (entries.isEmpty()) return false;
        leave();
        entries.pop();
        show(false);
        return true;
    }

    /** Draws the screen on top again, with the same words typed and at the same place. */
    void redraw() {
        Entry entry = entries.peek();
        if (entry == null) return;
        keep(entry);
        show(false);
    }

    void onStart() {
        front = true;
        Screen top = top();
        if (top != null) top.shown();
    }

    void onStop() {
        front = false;
        Screen top = top();
        if (top != null) top.hidden();
    }

    private void leave() {
        Entry entry = entries.peek();
        if (entry == null) return;
        keep(entry);
        if (front) entry.screen.hidden();
        View typing = host.findFocus();
        if (typing != null) {
            InputMethodManager keyboard = activity.getSystemService(InputMethodManager.class);
            if (keyboard != null) keyboard.hideSoftInputFromWindow(typing.getWindowToken(), 0);
        }
    }

    private void keep(Entry entry) {
        if (host.getChildCount() == 0) return;
        entry.state = new SparseArray<>();
        host.getChildAt(0).saveHierarchyState(entry.state);
    }

    private void show(boolean forward) {
        host.removeAllViews();
        still();
        Entry entry = entries.peek();
        host.setVisibility(entry == null ? View.GONE : View.VISIBLE);
        if (entry != null) {
            View view = entry.screen.draw();
            host.addView(
                    view,
                    new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            if (entry.state != null) view.restoreHierarchyState(entry.state);
            if (forward && entries.size() > 1 && ValueAnimator.areAnimatorsEnabled()) {
                view.setTranslationX(Ui.dp(activity, 24f));
                view.setAlpha(0.4f);
                view.animate().translationX(0f).alpha(1f).setDuration(MOVE_MS).start();
            }
            if (front) entry.screen.shown();
        }
        changed.run();
    }

    // --------------------------------------------------------------------- the phone's Back

    /** Takes the phone's Back, or gives it up. */
    void listen(boolean wanted) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || wanted == listening) return;
        listening = wanted;
        if (systemBack == null) {
            systemBack =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                            ? new Following(this)
                            : new Plain(this);
        }
        OnBackInvokedDispatcher phone = activity.getOnBackInvokedDispatcher();
        if (wanted) {
            phone.registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, (OnBackInvokedCallback) systemBack);
        } else {
            phone.unregisterOnBackInvokedCallback((OnBackInvokedCallback) systemBack);
        }
    }

    /** What Back does. Set by the activity, which also knows about her page. */
    Runnable onBack = this::back;

    private void still() {
        host.setTranslationX(0f);
        host.setScaleX(1f);
        host.setScaleY(1f);
    }

    /** Android 13. */
    private static final class Plain implements OnBackInvokedCallback {
        private final ScreenStack stack;

        Plain(ScreenStack stack) {
            this.stack = stack;
        }

        @Override
        public void onBackInvoked() {
            stack.onBack.run();
        }
    }

    /** From Android 14 the screen follows the finger, so it is clear what letting go will do. */
    private static final class Following implements OnBackAnimationCallback {
        private final ScreenStack stack;

        Following(ScreenStack stack) {
            this.stack = stack;
        }

        @Override
        public void onBackProgressed(BackEvent event) {
            if (stack.isEmpty() || !ValueAnimator.areAnimatorsEnabled()) return;
            float part = event.getProgress();
            float side = event.getSwipeEdge() == BackEvent.EDGE_LEFT ? 1f : -1f;
            stack.host.setTranslationX(side * part * Ui.dp(stack.activity, 28f));
            stack.host.setScaleX(1f - 0.06f * part);
            stack.host.setScaleY(1f - 0.06f * part);
        }

        @Override
        public void onBackCancelled() {
            stack.still();
        }

        @Override
        public void onBackInvoked() {
            stack.still();
            stack.onBack.run();
        }
    }
}
