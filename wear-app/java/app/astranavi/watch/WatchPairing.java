package app.astranavi.watch;

import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.Locale;

/**
 * Introduces the watch to a PC. A link never changes anything by itself: where it leads and the
 * end of the fingerprint are shown first, and only a tap goes on.
 */
final class WatchPairing {
    private static final String TAG = "AstraWatchUi";

    private final WatchMainActivity watch;

    WatchPairing(WatchMainActivity watch) {
        this.watch = watch;
    }

    void openLink(Uri data) {
        String scheme = data.getScheme();
        String host = data.getHost();
        boolean mesh = "pair-mesh".equals(host);
        boolean ours =
                ("astranavi-watch".equals(scheme) || "astranavi".equals(scheme))
                        && (mesh || "station".equals(host));
        if (!ours) return;
        String at = data.getQueryParameter(mesh ? "addr" : "at");
        String code = data.getQueryParameter(mesh ? "token" : "code");
        if (code == null || code.trim().isEmpty()) code = data.getQueryParameter("token");
        code = code == null ? "" : code.replaceAll("\\s+", "");
        String fp = fingerprint(data.getQueryParameter("fp"));
        if (!WatchPinnedTls.isHomeAddress(at) || !fp.matches("^[0-9A-F]{64}$")) {
            Log.w(TAG, "Rejected disallowed watch deep-link station address or pin");
            showManualPairPage(watch.getString(R.string.pair_wrong_place));
            return;
        }
        SharedPreferences p = WatchStationClient.prefs(watch);
        boolean known =
                at.equals(p.getString(WatchStationClient.KEY_ADDRESS, ""))
                        && fp.equals(p.getString(WatchStationClient.KEY_FINGERPRINT, ""));
        boolean hasCode = code.matches("^[A-Za-z0-9_-]{6,64}$");
        if (!known || hasCode) showTrustPage(at, fp, hasCode ? code : "");
    }

    /** Security: any app can send a link, so credentials are never pointed elsewhere silently. */
    private void showTrustPage(String at, String fp, String code) {
        LinearLayout col = watch.open(WatchMainActivity.Page.PAIR, watch::showHome);
        WatchUi.add(col, WatchUi.title(watch, watch.getString(R.string.trust_title)), 0f);
        WatchUi.add(
                col, WatchUi.small(watch, watch.getString(R.string.trust_before, at)), 4f);
        String end16 = fp.substring(fp.length() - 16);
        String tail =
                (end16.substring(0, 8) + "\n" + end16.substring(8))
                        .replaceAll("([0-9A-F]{2})(?=[0-9A-F])", "$1:");
        TextView end = WatchUi.command(watch, tail);
        end.setGravity(Gravity.CENTER_HORIZONTAL);
        WatchUi.add(col, end, 6f);
        WatchUi.add(col, WatchUi.small(watch, watch.getString(R.string.trust_after)), 6f);
        WatchUi.add(
                col,
                WatchUi.button(
                        watch, R.string.cancel, WatchUi.Level.QUIET, v -> watch.showHome()),
                10f);
        WatchUi.add(
                col,
                WatchUi.button(
                        watch,
                        R.string.trust_yes,
                        WatchUi.Level.FILLED,
                        v -> {
                            if (!code.isEmpty()) {
                                performPairingAsync(at, fp, code);
                                return;
                            }
                            SharedPreferences p = WatchStationClient.prefs(watch);
                            WatchTokenVault.clearToken(p, WatchStationClient.KEY_TOKEN);
                            WatchTokenVault.clearToken(p, WatchStationClient.KEY_SESSION);
                            WatchTalk.forget(p);
                            p.edit()
                                    .putString(WatchStationClient.KEY_ADDRESS, at)
                                    .putString(WatchStationClient.KEY_FINGERPRINT, fp)
                                    .remove(WatchStationClient.KEY_TOKEN)
                                    .remove(WatchStationClient.KEY_SESSION)
                                    .apply();
                            showManualPairPage(null);
                        }),
                6f);
    }

    /** Address, fingerprint and code by hand. What is known already stands in the fields. */
    void showManualPairPage(String problem) {
        SharedPreferences p = WatchStationClient.prefs(watch);
        LinearLayout col = watch.open(WatchMainActivity.Page.PAIR, watch::showHome);
        WatchUi.add(col, WatchUi.title(watch, watch.getString(R.string.pair)), 0f);
        WatchUi.add(col, WatchUi.small(watch, watch.getString(R.string.pair_where)), 4f);
        TextView line = WatchUi.live(WatchUi.small(watch, problem == null ? "" : problem));
        line.setTextColor(watch.getColor(R.color.watch_sun));
        line.setVisibility(problem == null ? View.GONE : View.VISIBLE);
        WatchUi.add(col, line, 6f);
        EditText address = WatchUi.field(watch, col, R.string.pair_address, R.id.watch_address);
        address.setText(p.getString(WatchStationClient.KEY_ADDRESS, ""));
        EditText print =
                WatchUi.field(watch, col, R.string.pair_fingerprint, R.id.watch_fingerprint);
        print.setText(p.getString(WatchStationClient.KEY_FINGERPRINT, ""));
        EditText code = WatchUi.field(watch, col, R.string.pair_code, R.id.watch_code);
        WatchUi.add(
                col,
                WatchUi.button(
                        watch,
                        R.string.pair_now,
                        WatchUi.Level.FILLED,
                        v -> {
                            String at = address.getText().toString().trim();
                            if (at.startsWith("astranavi-watch://") || at.startsWith("astranavi://")) {
                                openLink(Uri.parse(at));
                                return;
                            }
                            performPairingAsync(
                                    at,
                                    fingerprint(print.getText().toString()),
                                    code.getText().toString().trim());
                        }),
                10f);
        WatchUi.add(
                col,
                WatchUi.button(watch, R.string.back, WatchUi.Level.TEXT, v -> watch.showHome()),
                2f);
    }

    private void performPairingAsync(String at, String fp, String code) {
        LinearLayout col = watch.open(WatchMainActivity.Page.PAIR, watch::showHome);
        col.setGravity(Gravity.CENTER);
        WatchUi.add(
                col,
                WatchUi.live(WatchUi.title(watch, watch.getString(R.string.pair_working))),
                0f);
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.PairResult res =
                                    WatchStationClient.pairWithCode(
                                            watch, at, fp, code, model.isEmpty() ? "Watch" : model);
                            watch.runOnUiThread(() -> finished(res));
                        },
                        "astra-watch-pair");
        t.setDaemon(true);
        t.start();
    }

    private void finished(WatchStationClient.PairResult res) {
        boolean here = watch.page() == WatchMainActivity.Page.PAIR;
        if (!res.ok) {
            if (here) showManualPairPage(res.detail);
            return;
        }
        if (!here && watch.page() != WatchMainActivity.Page.HOME) return;
        watch.tellOnHome(res.detail);
        watch.refreshStateAsync();
    }

    private static String fingerprint(String raw) {
        return raw == null
                ? ""
                : raw.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
    }
}
