package app.astranavi.station;

import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** The settings about which PC this phone belongs to, and how it gets there. */
final class ConnectionScreens {
    private ConnectionScreens() {}

    /** The way to her PC, in the words people know it by. */
    static String way(MainActivity activity) {
        String kind = activity.prefs.getString(CompanionStateStore.KEY_MESH_TYPE, "lan");
        if ("tailscale".equalsIgnoreCase(kind)) return "Tailscale";
        if ("wireguard".equalsIgnoreCase(kind)) return "WireGuard";
        return activity.getString(R.string.connection_home);
    }

    /** Which PC, whether it answers, another code, from away, and the way out. */
    static final class Overview implements ScreenStack.Screen {
        private final MainActivity activity;
        private Boolean there;
        private boolean asking;
        private TextView status;

        Overview(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public View draw() {
            String at = activity.address();
            String print = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
            boolean paired = at != null && print != null;
            LinearLayout page = Ui.column(activity);

            LinearLayout who = Ui.card(activity);
            LinearLayout line = new LinearLayout(activity);
            line.setGravity(Gravity.CENTER_VERTICAL);
            Portrait face = new Portrait(activity);
            face.show(paired && !Boolean.FALSE.equals(there) ? Portrait.Mood.HERE : Portrait.Mood.AWAY);
            LinearLayout.LayoutParams facePlace =
                    new LinearLayout.LayoutParams(Ui.dp(activity, 56), Ui.dp(activity, 56));
            facePlace.setMarginEnd(Ui.dp(activity, 14));
            line.addView(face, facePlace);
            LinearLayout words = Ui.column(activity);
            status = Ui.live(Ui.strong(activity, sentence(paired)));
            words.addView(status);
            if (paired) {
                words.addView(
                        Ui.small(
                                activity,
                                activity.getString(R.string.connection_where, at, way(activity))));
            }
            line.addView(words, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
            who.addView(line);
            if (paired) {
                Button check =
                        Ui.button(
                                activity,
                                asking ? R.string.trying : R.string.mesh_test_button,
                                Ui.Level.QUIET,
                                view -> check(at, print));
                check.setEnabled(!asking);
                Ui.add(who, check, 14f);
            }
            page.addView(who, Ui.wide());

            LinearLayout rows = Ui.rows(activity);
            rows.addView(
                    Ui.row(
                            activity,
                            R.drawable.ic_scan,
                            activity.getString(R.string.mesh_scan_qr_button),
                            activity.getString(
                                    paired ? R.string.scan_row_sub_paired : R.string.scan_row_sub),
                            view -> activity.launchQrScanner()));
            rows.addView(Ui.divider(activity));
            rows.addView(
                    Ui.row(
                            activity,
                            R.drawable.ic_link,
                            activity.getString(R.string.mesh_section_title),
                            activity.getString(R.string.away_row_sub),
                            view -> activity.screens.push(new Away(activity))));
            Ui.add(page, rows, 16f);

            if (paired) {
                TextView whole = Ui.print(activity, print);
                LinearLayout inside = Ui.column(activity);
                inside.addView(Ui.small(activity, activity.getString(R.string.connection_print)));
                Ui.add(inside, whole, 8f);
                Ui.add(page, Ui.fold(activity, R.string.technical_details, inside, false), 12f);
                Ui.add(
                        page,
                        Ui.button(
                                activity,
                                R.string.unpair,
                                Ui.Level.DANGER_TEXT,
                                view -> ProblemScreen.confirmUnpair(activity)),
                        16f);
            }
            String title = activity.getString(R.string.connection_title);
            return Ui.screen(
                    activity, title, Ui.bar(activity, title, null, null, null, activity::goUp), page, null);
        }

        private String sentence(boolean paired) {
            if (!paired) return activity.getString(R.string.connection_none);
            if (there == null) return activity.getString(R.string.connection_paired);
            return activity.getString(there ? R.string.connection_good : R.string.connection_bad);
        }

        private void check(String at, String print) {
            if (asking) return;
            asking = true;
            activity.screens.redraw();
            String token = TokenVault.getToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN);
            Thread t =
                    new Thread(
                            () -> {
                                boolean good = PinnedTls.probeReachability(at, print, token).tlsPinned;
                                activity.root.post(
                                        () -> {
                                            asking = false;
                                            there = good;
                                            if (activity.alive() && activity.screens.top() == this) {
                                                activity.screens.redraw();
                                                Ui.announce(status, sentence(true));
                                            }
                                        });
                            },
                            "astra-mesh-test");
            t.setDaemon(true);
            t.start();
        }
    }

    /** Reaching her from outside the home network, through a private network the person already has. */
    static final class Away implements ScreenStack.Screen {
        private final MainActivity activity;
        private boolean tailscale;
        private Ui.Fold byHandFold;
        private Ui.Field addressField;

        Away(MainActivity activity) {
            this.activity = activity;
            String kind = activity.prefs.getString(CompanionStateStore.KEY_MESH_TYPE, "lan");
            tailscale = !"wireguard".equalsIgnoreCase(kind);
        }

        /** Opens the fields and puts the cursor into the first one. */
        void type() {
            byHandFold.open(true);
            Ui.type(addressField.input);
        }

        @Override
        public View draw() {
            LinearLayout page = Ui.column(activity);
            TextView intro = Ui.body(activity, activity.getString(R.string.away_intro));
            page.addView(intro);
            LinearLayout vpn =
                    Ui.notice(activity, Ui.Tone.WARN, activity.getString(R.string.mesh_vpn_hint));
            boolean missing = tailscale && !PrivateMeshValidator.isActiveVpnTransport(activity);
            vpn.setVisibility(missing ? View.VISIBLE : View.GONE);
            Ui.add(page, vpn, 16f);
            Button scan =
                    Ui.button(
                            activity,
                            R.string.mesh_scan_qr_button,
                            Ui.Level.FILLED,
                            view -> activity.launchQrScanner(true));
            Ui.add(page, scan, 16f);

            LinearLayout byHand = Ui.card(activity);
            LinearLayout kind =
                    Ui.switchRow(
                            activity,
                            R.string.mesh_type_tailscale,
                            R.string.mesh_type_tailscale_sub,
                            tailscale,
                            on -> {
                                tailscale = on;
                                boolean off = on && !PrivateMeshValidator.isActiveVpnTransport(activity);
                                vpn.setVisibility(off ? View.VISIBLE : View.GONE);
                            });
            byHand.setPadding(0, 0, 0, Ui.dp(activity, 16));
            byHand.addView(kind);
            LinearLayout fields = Ui.column(activity);
            fields.setPadding(Ui.dp(activity, 16), 0, Ui.dp(activity, 16), 0);
            int web = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI;
            int plain = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
            Ui.Field address =
                    new Ui.Field(activity, R.id.field_address, R.string.setup_label, null, web);
            address.input.setHint(R.string.mesh_addr_hint);
            addressField = address;
            Ui.Field print =
                    new Ui.Field(
                            activity,
                            R.id.field_print,
                            R.string.mesh_fp_label,
                            activity.getString(R.string.mesh_fp_hint),
                            plain | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS);
            Ui.Field code =
                    new Ui.Field(
                            activity,
                            R.id.field_code,
                            R.string.mesh_token_label,
                            activity.getString(R.string.mesh_token_hint),
                            plain);
            String at = activity.address();
            String known = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
            if (at != null && !at.isEmpty()) address.input.setText("https://" + at);
            if (known != null) print.input.setText(known);
            Ui.add(fields, address, 8f);
            Ui.add(fields, print, 16f);
            Ui.add(fields, code, 16f);
            TextView status = Ui.live(Ui.small(activity, ""));
            status.setVisibility(View.GONE);
            Ui.add(fields, status, 12f);
            Ui.add(
                    fields,
                    Ui.button(
                            activity,
                            R.string.mesh_save_verify,
                            Ui.Level.QUIET,
                            view -> check(address, print, code, status)),
                    16f);
            byHand.addView(fields, Ui.wide());
            byHandFold = Ui.fold(activity, R.string.away_by_hand, byHand, false);
            Ui.add(page, byHandFold, 12f);
            String title = activity.getString(R.string.mesh_section_title);
            return Ui.screen(
                    activity, title, Ui.bar(activity, title, null, null, null, activity::goUp), page, null);
        }

        private void check(Ui.Field address, Ui.Field print, Ui.Field code, TextView status) {
            address.wrong(null);
            print.wrong(null);
            status.setVisibility(View.GONE);
            PrivateMeshValidator.ParseResult parsed =
                    PrivateMeshValidator.validateMeshConfig(
                            address.value(),
                            print.value(),
                            tailscale ? "tailscale" : "wireguard",
                            code.value());
            if (parsed.ok) {
                activity.pairing.confirmMeshPairing(parsed.target, false, status);
                return;
            }
            Log.w("AstraMesh", "Rejected manual mesh config: " + parsed.error);
            String clean = StationUiKit.upper(print.value().replace(" ", ""));
            if (!clean.matches("^[0-9A-F]{64}$")) {
                print.wrong(activity.getString(R.string.mesh_fp_wrong));
            } else {
                address.wrong(activity.getString(R.string.mesh_addr_wrong));
            }
        }
    }
}
