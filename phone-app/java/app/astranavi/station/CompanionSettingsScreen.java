package app.astranavi.station;

import android.appwidget.AppWidgetManager;
import android.content.pm.PackageManager;
import android.text.InputType;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;

/**
 * The settings of the phone itself: a short list, each line leading to a page of its own. A switch
 * takes effect at once. Everything that reads something off this phone is off until it is asked for.
 */
final class CompanionSettingsScreen implements ScreenStack.Screen {
    private final MainActivity activity;

    CompanionSettingsScreen(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public View draw() {
        LinearLayout page = Ui.column(activity);
        LinearLayout rows = Ui.rows(activity);
        boolean paired =
                activity.address() != null
                        && activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null) != null;
        open(
                rows,
                R.drawable.ic_link,
                R.string.connection_title,
                paired
                        ? activity.getString(
                                R.string.connection_where,
                                activity.address(),
                                ConnectionScreens.way(activity))
                        : activity.getString(R.string.connection_none),
                new ConnectionScreens.Overview(activity));
        open(
                rows,
                R.drawable.ic_bell,
                R.string.notif_section_title,
                onOff(CompanionStateStore.isNotifForwardEnabled(activity)),
                new Notifications(activity));
        open(
                rows,
                R.drawable.ic_home,
                R.string.presence_section_title,
                onOff(CompanionStateStore.isPresenceEnabled(activity)),
                new HomeAway(activity));
        open(
                rows,
                R.drawable.ic_voice,
                R.string.ptt_section_title,
                activity.getString(
                        CompanionStateStore.isPttSpokenReplyEnabled(activity)
                                ? R.string.ptt_spoken_chip_on
                                : R.string.ptt_spoken_chip_off),
                new Voice(activity));
        open(
                rows,
                R.drawable.ic_phone,
                R.string.edge_section_title,
                activity.getString(
                        OnDeviceLlmEngine.findModelFile(activity) != null
                                ? R.string.edge_ready
                                : R.string.edge_not_ready),
                new WithoutPc(activity));
        open(
                rows,
                R.drawable.ic_people,
                R.string.about_title,
                activity.getString(R.string.about_sub),
                new About(activity));
        page.addView(rows, Ui.wide());
        String title = activity.getString(R.string.companion_settings_title);
        return screen(activity, title, page);
    }

    private void open(LinearLayout rows, int icon, int title, CharSequence sub, ScreenStack.Screen to) {
        if (rows.getChildCount() > 0) rows.addView(Ui.divider(activity));
        rows.addView(
                Ui.row(
                        activity,
                        icon,
                        activity.getString(title),
                        sub,
                        view -> activity.screens.push(to)));
    }

    private String onOff(boolean on) {
        return activity.getString(on ? R.string.state_on : R.string.state_off);
    }

    static View screen(MainActivity activity, String title, View page) {
        return Ui.screen(
                activity, title, Ui.bar(activity, title, null, null, null, activity::goUp), page, null);
    }

    private static TextView under(MainActivity activity, int words) {
        TextView view = Ui.small(activity, activity.getString(words));
        view.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), 0);
        return view;
    }

    // ------------------------------------------------------------------------- notifications

    /** What this phone tells her, and how she shows up on this phone. */
    static final class Notifications implements ScreenStack.Screen {
        private final MainActivity activity;
        private Boolean drawnWithAccess;

        Notifications(MainActivity activity) {
            this.activity = activity;
        }

        private boolean mayRead() {
            return AstraNotificationListenerService.isAllowed(activity);
        }

        @Override
        public View draw() {
            boolean on = CompanionStateStore.isNotifForwardEnabled(activity);
            boolean may = mayRead();
            drawnWithAccess = may;
            LinearLayout page = Ui.column(activity);
            LinearLayout rows = Ui.rows(activity);
            rows.addView(
                    Ui.switchRow(
                            activity,
                            R.string.notif_toggle_label,
                            R.string.notif_toggle_sub,
                            on,
                            now -> {
                                CompanionStateStore.setNotifForwardConfig(activity, now, null, null);
                                activity.screens.redraw();
                            }));
            rows.addView(Ui.divider(activity));
            rows.addView(
                    Ui.row(
                            activity,
                            0,
                            activity.getString(R.string.notif_which),
                            AppPickerScreen.summary(activity),
                            view -> activity.screens.push(new AppPickerScreen(activity))));
            rows.addView(Ui.divider(activity));
            rows.addView(
                    Ui.row(
                            activity,
                            0,
                            activity.getString(R.string.notif_access_button),
                            activity.getString(
                                    may ? R.string.notif_access_given : R.string.notif_access_missing),
                            view -> activity.launchNotificationAccessSettings()));
            page.addView(rows, Ui.wide());
            if (on && !may) {
                Ui.add(
                        page,
                        Ui.notice(
                                activity, Ui.Tone.WARN, activity.getString(R.string.notif_access_needed)),
                        12f);
            }
            Ui.add(page, under(activity, R.string.notif_privacy), 12f);

            page.addView(Ui.section(activity, activity.getString(R.string.on_this_phone)));
            LinearLayout here = Ui.rows(activity);
            here.addView(
                    Ui.switchRow(
                            activity,
                            R.string.live_bubble_toggle_label,
                            R.string.live_bubble_toggle_sub,
                            CompanionStateStore.isLiveBubbleEnabled(activity),
                            now -> CompanionStateStore.setLiveBubbleEnabled(activity, now)));
            AppWidgetManager widgets = activity.getSystemService(AppWidgetManager.class);
            if (widgets != null && widgets.isRequestPinAppWidgetSupported()) {
                here.addView(Ui.divider(activity));
                here.addView(
                        Ui.row(
                                activity,
                                0,
                                activity.getString(R.string.pin_status_widget),
                                activity.getString(R.string.pin_status_widget_sub),
                                view -> activity.requestPinStatusWidget()));
            }
            page.addView(here, Ui.wide());
            return screen(activity, activity.getString(R.string.notif_section_title), page);
        }

        /** Back from Android's own settings, where the answer may have changed. */
        @Override
        public void shown() {
            if (drawnWithAccess != null && drawnWithAccess != mayRead()) activity.screens.redraw();
        }
    }

    // --------------------------------------------------------------------------- home or away

    /** Whether the person is at home, told by the Wi-Fi or by the PC's Bluetooth. */
    static final class HomeAway implements ScreenStack.Screen {
        private final MainActivity activity;
        private Ui.Field wifi;
        private Ui.Field bluetooth;
        private TextView status;

        HomeAway(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public View draw() {
            LinearLayout page = Ui.column(activity);
            LinearLayout rows = Ui.rows(activity);
            rows.addView(
                    Ui.switchRow(
                            activity,
                            R.string.presence_toggle_label,
                            R.string.presence_toggle_sub,
                            CompanionStateStore.isPresenceEnabled(activity),
                            now -> save(now)));
            page.addView(rows, Ui.wide());

            LinearLayout home = Ui.card(activity);
            wifi =
                    new Ui.Field(
                            activity,
                            R.id.field_wifi,
                            R.string.presence_ssid_label,
                            activity.getString(R.string.presence_ssid_hint),
                            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            wifi.input.setText(
                    activity.prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_SSID, ""));
            home.addView(wifi, Ui.wide());
            Ui.add(
                    home,
                    Ui.button(
                            activity,
                            R.string.presence_use_this_wifi,
                            Ui.Level.QUIET,
                            view -> activity.useThisWifi(this::thisWifi)),
                    8f);
            bluetooth =
                    new Ui.Field(
                            activity,
                            R.id.field_bluetooth,
                            R.string.presence_bt_label,
                            activity.getString(R.string.presence_bt_hint),
                            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            bluetooth.input.setText(
                    activity.prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BT, ""));
            Ui.add(home, bluetooth, 20f);
            Ui.add(
                    home,
                    Ui.button(
                            activity,
                            R.string.save_settings,
                            Ui.Level.FILLED,
                            view -> {
                                save(CompanionStateStore.isPresenceEnabled(activity));
                                say(R.string.saved);
                            }),
                    20f);
            status = Ui.live(Ui.small(activity, whereNow()));
            Ui.add(home, status, 12f);
            home.addView(
                    Ui.button(
                            activity,
                            R.string.presence_check_now,
                            Ui.Level.TEXT,
                            view -> {
                                PresenceMonitorService.evaluateAsync(activity, true);
                                say(R.string.trying);
                                activity.root.postDelayed(
                                        () -> {
                                            if (activity.alive() && status != null) {
                                                status.setText(whereNow());
                                            }
                                        },
                                        2_500L);
                            }));
            Ui.add(page, home, 16f);
            Ui.add(page, under(activity, R.string.presence_bg_disclosure_inline), 16f);
            return screen(activity, activity.getString(R.string.presence_section_title), page);
        }

        private void say(int words) {
            status.setText(words);
        }

        private String whereNow() {
            String state = activity.prefs.getString(CompanionStateStore.KEY_PRESENCE_STATE, "unknown");
            int words =
                    "home".equalsIgnoreCase(state)
                            ? R.string.presence_now_home
                            : "away".equalsIgnoreCase(state)
                                    ? R.string.presence_now_away
                                    : R.string.presence_now_unknown;
            return activity.getString(words);
        }

        private void save(boolean on) {
            activity.applyPresenceConfigNow(on, wifi.value(), null, bluetooth.value());
        }

        private void thisWifi(String name) {
            if (activity.screens.top() != this) return;
            if (name == null || name.isEmpty()) {
                wifi.wrong(activity.getString(R.string.presence_no_wifi));
                return;
            }
            wifi.wrong(null);
            wifi.input.setText(name);
            save(CompanionStateStore.isPresenceEnabled(activity));
            say(R.string.saved);
        }
    }

    // ---------------------------------------------------------------------------------- voice

    static final class Voice implements ScreenStack.Screen {
        private final MainActivity activity;

        Voice(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public View draw() {
            LinearLayout page = Ui.column(activity);
            LinearLayout rows = Ui.rows(activity);
            rows.addView(
                    Ui.switchRow(
                            activity,
                            R.string.ptt_spoken_toggle_label,
                            R.string.ptt_spoken_toggle_sub,
                            CompanionStateStore.isPttSpokenReplyEnabled(activity),
                            activity::setSpokenReplies));
            rows.addView(Ui.divider(activity));
            rows.addView(
                    Ui.row(
                            activity,
                            0,
                            activity.getString(R.string.ptt_open_button),
                            activity.getString(R.string.ptt_open_sub),
                            view -> activity.showNativePtt(null)));
            page.addView(rows, Ui.wide());
            return screen(activity, activity.getString(R.string.ptt_section_title), page);
        }
    }

    // --------------------------------------------------------------------------- without the PC

    static final class WithoutPc implements ScreenStack.Screen {
        private final MainActivity activity;

        WithoutPc(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public View draw() {
            LinearLayout page = Ui.column(activity);
            boolean ready = OnDeviceLlmEngine.findModelFile(activity) != null;
            int waiting = activity.nativeOutbox().size() + OfflineTurnQueue.pendingCount(activity);
            LinearLayout rows = Ui.rows(activity);
            rows.addView(
                    Ui.row(
                            activity,
                            0,
                            activity.getString(
                                    ready ? R.string.offline_open_button : R.string.leave_message_button),
                            waiting == 0
                                    ? activity.getString(R.string.nothing_waiting)
                                    : activity
                                            .getResources()
                                            .getQuantityString(
                                                    R.plurals.messages_waiting, waiting, waiting),
                            view -> activity.showOfflineChat(null)));
            page.addView(rows, Ui.wide());
            Ui.add(page, under(activity, ready ? R.string.edge_ready_words : R.string.edge_missing_words), 12f);

            EdgeModelCatalog.HardwareSelection phone =
                    EdgeModelCatalog.probeDevice(activity, EdgeRuntimeBridge.isNativeEdgeAvailable());
            LinearLayout inside = Ui.column(activity);
            LinearLayout big = Ui.rows(activity);
            big.addView(
                    Ui.switchRow(
                            activity,
                            R.string.edge_flagship_toggle_label,
                            R.string.edge_flagship_toggle_sub,
                            CompanionStateStore.isEdgeFlagshipOptIn(activity),
                            now -> CompanionStateStore.setEdgeFlagshipOptIn(activity, now)));
            inside.addView(big, Ui.wide());
            TextView model =
                    Ui.small(
                            activity,
                            activity.getString(
                                    R.string.edge_model_line,
                                    phone.recommendedModel.displayName,
                                    phone.recommendedModel.license));
            model.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), 0);
            Ui.add(inside, model, 12f);
            Ui.add(page, Ui.fold(activity, R.string.technical_details, inside, false), 12f);
            return screen(activity, activity.getString(R.string.edge_section_title), page);
        }
    }

    // --------------------------------------------------------------------------- about, household

    /** Who else uses her is set on the PC: this phone has no say in it and does not pretend to. */
    static final class About implements ScreenStack.Screen {
        private final MainActivity activity;

        About(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public View draw() {
            LinearLayout page = Ui.column(activity);
            LinearLayout household = Ui.card(activity);
            household.addView(
                    Ui.title(activity, activity.getString(R.string.household_section_title)));
            Ui.add(household, Ui.body(activity, activity.getString(R.string.household_on_pc)), 8f);
            Ui.add(household, Ui.small(activity, activity.getString(R.string.household_voice_notice)), 8f);
            page.addView(household, Ui.wide());
            LinearLayout about = Ui.card(activity);
            about.addView(Ui.title(activity, activity.getString(R.string.app_name)));
            Ui.add(about, Ui.body(activity, activity.getString(R.string.notice)), 8f);
            Ui.add(about, Ui.small(activity, activity.getString(R.string.about_version, version())), 8f);
            Ui.add(page, about, 16f);
            return screen(activity, activity.getString(R.string.about_title), page);
        }

        private String version() {
            try {
                String name =
                        activity.getPackageManager()
                                .getPackageInfo(activity.getPackageName(), 0)
                                .versionName;
                return name == null ? "" : name;
            } catch (PackageManager.NameNotFoundException err) {
                return "";
            }
        }
    }
}
