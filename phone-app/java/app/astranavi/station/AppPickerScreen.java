package app.astranavi.station;

import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.drawable.Drawable;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
import java.text.Collator;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Which apps' notifications she hears about, as switches with the apps' own names and pictures.
 *
 * <p>Two lists are kept, as the forwarding service reads them: apps she never hears about, and,
 * when only chosen apps count, those that were chosen. An empty second list means every app, so
 * "chosen, but none yet" is kept as {@link #NONE} and lets nothing through.
 */
final class AppPickerScreen implements ScreenStack.Screen {
    /** Stands in the list of chosen apps when there is none. It is no package name. */
    static final String NONE = "-";

    private static final class App {
        final String name;
        final String label;
        final ResolveInfo info;
        Drawable picture;

        App(String name, String label, ResolveInfo info) {
            this.name = name;
            this.label = label;
            this.info = info;
        }
    }

    private final MainActivity activity;
    private List<App> apps;
    private ListView list;

    AppPickerScreen(MainActivity activity) {
        this.activity = activity;
    }

    private static Set<String> read(MainActivity activity, String key) {
        return new TreeSet<>(
                AstraNotificationListenerService.parseCsv(activity.prefs.getString(key, "")));
    }

    private static boolean everyApp(MainActivity activity) {
        return read(activity, CompanionStateStore.KEY_NOTIF_ALLOWLIST).isEmpty();
    }

    /** The line for the settings: every app, or how many. */
    static String summary(MainActivity activity) {
        if (everyApp(activity)) {
            int without = read(activity, CompanionStateStore.KEY_NOTIF_DENYLIST).size();
            return without == 0
                    ? activity.getString(R.string.apps_every)
                    : activity.getResources().getQuantityString(R.plurals.apps_without, without, without);
        }
        Set<String> chosen = read(activity, CompanionStateStore.KEY_NOTIF_ALLOWLIST);
        chosen.remove(NONE);
        return chosen.isEmpty()
                ? activity.getString(R.string.apps_none)
                : activity.getResources()
                        .getQuantityString(R.plurals.apps_chosen, chosen.size(), chosen.size());
    }

    private static boolean heard(MainActivity activity, String app) {
        if (AstraNotificationListenerService.isAlwaysPrivate(app)) return false;
        if (read(activity, CompanionStateStore.KEY_NOTIF_DENYLIST).contains(app)) return false;
        Set<String> chosen = read(activity, CompanionStateStore.KEY_NOTIF_ALLOWLIST);
        return chosen.isEmpty() || chosen.contains(app);
    }

    private static void save(MainActivity activity, Set<String> chosen, Set<String> never) {
        CompanionStateStore.setNotifForwardConfig(
                activity,
                CompanionStateStore.isNotifForwardEnabled(activity),
                String.join(",", chosen),
                String.join(",", never));
    }

    /** Switches one app on or off, in whichever way of choosing is set. */
    static void hear(MainActivity activity, String app, boolean on) {
        Set<String> never = read(activity, CompanionStateStore.KEY_NOTIF_DENYLIST);
        Set<String> chosen = read(activity, CompanionStateStore.KEY_NOTIF_ALLOWLIST);
        if (on) never.remove(app);
        if (chosen.isEmpty()) {
            if (!on) never.add(app);
        } else {
            if (on) chosen.add(app);
            else chosen.remove(app);
            chosen.remove(NONE);
            if (chosen.isEmpty()) chosen.add(NONE);
        }
        save(activity, chosen, never);
    }

    static void hearEvery(MainActivity activity, boolean every) {
        Set<String> chosen = new TreeSet<>();
        if (!every) chosen.add(NONE);
        save(activity, chosen, read(activity, CompanionStateStore.KEY_NOTIF_DENYLIST));
    }

    @Override
    public View draw() {
        String title = activity.getString(R.string.notif_which);
        LinearLayout whole = Ui.column(activity);
        whole.setBackgroundColor(activity.getColor(R.color.page));
        whole.setAccessibilityPaneTitle(title);
        whole.addView(Ui.bar(activity, title, null, null, null, activity::goUp), Ui.wide());
        list = new ListView(activity);
        list.setId(R.id.page_scroll);
        list.setDivider(null);
        list.setSelector(android.R.color.transparent);
        list.setClipToPadding(false);
        int edge = Ui.dp(activity, Ui.PAGE_EDGE);
        list.setPadding(edge, 0, edge, edge);
        list.addHeaderView(header(), null, false);
        list.setAdapter(new Rows());
        whole.addView(
                list, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        return whole;
    }

    @Override
    public void shown() {
        if (apps == null) load();
    }

    /** The pictures of a whole phone's apps are not kept while nobody looks at them. */
    @Override
    public void hidden() {
        apps = null;
    }

    private View header() {
        LinearLayout head = Ui.column(activity);
        LinearLayout rows = Ui.rows(activity);
        rows.addView(
                Ui.switchRow(
                        activity,
                        R.string.apps_every,
                        R.string.apps_every_sub,
                        everyApp(activity),
                        every -> {
                            hearEvery(activity, every);
                            redrawRows();
                        }));
        head.addView(rows, Ui.wide());
        head.addView(Ui.section(activity, activity.getString(R.string.apps_heading)));
        FrameLayout around = new FrameLayout(activity);
        around.addView(head);
        return around;
    }

    private void redrawRows() {
        for (int i = 0; i < list.getChildCount(); i++) {
            Object app = list.getChildAt(i).getTag();
            if (app instanceof App) {
                ((Ui.SwitchRow) ((ViewGroup) list.getChildAt(i)).getChildAt(0))
                        .set(heard(activity, ((App) app).name));
            }
        }
    }

    /** Names and pictures come from other apps' files, which takes a moment. */
    private void load() {
        Thread t =
                new Thread(
                        () -> {
                            PackageManager phone = activity.getPackageManager();
                            Map<String, App> found = new LinkedHashMap<>();
                            for (ResolveInfo info : launchable(phone)) {
                                String name = info.activityInfo.packageName;
                                if (name.equals(activity.getPackageName()) || found.containsKey(name)) {
                                    continue;
                                }
                                found.put(name, new App(name, info.loadLabel(phone).toString(), info));
                            }
                            List<App> sorted = new ArrayList<>(found.values());
                            Collator order = Collator.getInstance();
                            Collections.sort(sorted, (a, b) -> order.compare(a.label, b.label));
                            activity.root.post(
                                    () -> {
                                        apps = sorted;
                                        if (activity.alive() && activity.screens.top() == this) {
                                            activity.screens.redraw();
                                        }
                                    });
                        },
                        "astra-apps");
        t.setDaemon(true);
        t.start();
    }

    @SuppressWarnings("deprecation")
    private static List<ResolveInfo> launchable(PackageManager phone) {
        return phone.queryIntentActivities(
                new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0);
    }

    private final class Rows extends BaseAdapter {
        @Override
        public int getCount() {
            return apps == null ? 0 : apps.size();
        }

        @Override
        public Object getItem(int at) {
            return apps.get(at);
        }

        @Override
        public long getItemId(int at) {
            return at;
        }

        @Override
        public boolean isEnabled(int at) {
            return false;
        }

        @Override
        public View getView(int at, View old, ViewGroup parent) {
            App app = apps.get(at);
            boolean kept = AstraNotificationListenerService.isAlwaysPrivate(app.name);
            if (app.picture == null) app.picture = app.info.loadIcon(activity.getPackageManager());
            Ui.SwitchRow row =
                    new Ui.SwitchRow(
                            activity,
                            app.picture,
                            app.label,
                            kept ? activity.getString(R.string.apps_always_private) : null,
                            heard(activity, app.name),
                            on -> hear(activity, app.name, on));
            row.allow(!kept);
            LinearLayout around = Ui.column(activity);
            boolean first = at == 0;
            boolean last = at == getCount() - 1;
            around.setBackground(Ui.part(activity, first, last));
            around.setClipToOutline(true);
            around.addView(row, Ui.wide());
            if (!last) around.addView(Ui.divider(activity));
            around.setTag(app);
            return around;
        }
    }
}
