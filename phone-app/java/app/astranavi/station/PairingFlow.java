package app.astranavi.station;

import android.app.Dialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import android.view.View;
import android.webkit.WebStorage;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Every way this phone can be pointed at a PC, and the question each of them has to pass. The app
 * is only ever pointed at a PC, the first time or any other, with a yes from whoever holds it.
 *
 * <p>The end of the certificate's fingerprint is part of every question. It is shown openly when
 * the person has to compare it: for an address typed by hand and for a link, which any page or app
 * can fire. A code read with this app's own camera from the PC's screen carries the fingerprint
 * itself, so there it waits under "Technical details".
 */
final class PairingFlow {
    /** A SHA-256 fingerprint as 64 hex digits. */
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");
    /** The one-time code that carries a pairing over from the browser. */
    private static final Pattern CODE = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");

    private final MainActivity activity;

    PairingFlow(MainActivity activity) {
        this.activity = activity;
    }

    /**
     * Handles astranavi://station?at=…&fp=…&code=… and astranavi://pair-mesh?addr=…&fp=…&token=…&mesh=….
     * Returns true when the link was handled (or a question or refusal about it is showing), so the
     * caller does not also draw the ordinary screen on top of it.
     */
    boolean takeLink(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (link == null || !isOurs(link)) return false;
        String host = link.getHost();
        if ("pair-mesh".equals(host)) {
            // The link has been read; it must not be acted on again if the screen is rebuilt.
            intent.setData(null);
            PrivateMeshValidator.ParseResult parsed = PrivateMeshValidator.parsePairMeshUri(link);
            if (!parsed.ok) {
                Log.w("AstraMesh", "Rejected invalid pair-mesh link: " + parsed.error);
                activity.render();
                showMeshRejectedDialog(parsed.error);
                return true;
            }
            confirmMeshPairing(parsed.target, false, null);
            return true;
        }
        if (!"station".equals(host)) return false;
        intent.setData(null);
        return handleStationUri(link, false);
    }

    void handleScannedQrPayload(String payload) {
        if (!activity.hasScreen()) activity.render();
        String trimmed = payload == null ? "" : payload.trim();
        Uri scanned = trimmed.isEmpty() ? null : Uri.parse(trimmed);
        if (scanned != null && isOurs(scanned) && "station".equals(scanned.getHost())) {
            if (handleStationUri(scanned, true)) return;
            Log.w("AstraQrScanner", "Rejected invalid station QR pairing link");
            showMeshRejectedDialog("Invalid station QR pairing link.");
            return;
        }
        PrivateMeshValidator.ParseResult parsed =
                PrivateMeshValidator.parsePairMeshDeepLink(payload);
        if (!parsed.ok) {
            Log.w("AstraMesh", "Rejected scanned QR pair-mesh payload: " + parsed.error);
            showMeshRejectedDialog(parsed.error);
            return;
        }
        confirmMeshPairing(parsed.target, true, null);
    }

    private static boolean isOurs(Uri link) {
        String scheme = link.getScheme();
        return "astranavi".equals(scheme) || "aichan".equals(scheme);
    }

    private boolean handleStationUri(Uri link, boolean byCamera) {
        final String at = link.getQueryParameter("at");
        final String print = StationUiKit.upper(link.getQueryParameter("fp"));
        final String code = link.getQueryParameter("code");
        if (!MainActivity.isHomeAddress(at)
                || print == null
                || !FINGERPRINT.matcher(print).matches()) {
            return false;
        }
        final String carried = code != null && CODE.matcher(code).matches() ? code : null;
        if (activity.isPairedWith(at, print)) {
            // The PC this app already knows: nothing to decide.
            activity.adopt(at, print, carried);
            return true;
        }
        if (!activity.hasScreen()) activity.render();
        ask(
                byCamera ? R.string.scan_before : R.string.link_before,
                byCamera ? 0 : R.string.link_after,
                at,
                print,
                () -> {
                    WebStorage.getInstance().deleteAllData();
                    if (!PrivateMeshValidator.requiresExplicitPinAuthority(at)) {
                        activity.prefs
                                .edit()
                                .putString(CompanionStateStore.KEY_MESH_TYPE, "lan")
                                .apply();
                    }
                    activity.adopt(at, print, carried);
                },
                () -> {});
        return true;
    }

    /** What is wrong with a code or link, in one plain line, with the exact reason for who wants it. */
    void showMeshRejectedDialog(final String reason) {
        if (!activity.alive()) return;
        LinearLayout sheet = Ui.column(activity);
        sheet.addView(Ui.title(activity, activity.getString(R.string.mesh_rejected_title)));
        Ui.add(sheet, Ui.body(activity, activity.getString(R.string.mesh_rejected_words)), 8f);
        if (reason != null) {
            Ui.add(
                    sheet,
                    Ui.fold(
                            activity,
                            R.string.technical_details,
                            Ui.small(activity, reason),
                            false),
                    8f);
        }
        Button again = Ui.button(activity, R.string.scan_again, Ui.Level.FILLED, null);
        Button close = Ui.button(activity, R.string.close, Ui.Level.QUIET, null);
        Ui.add(sheet, Ui.pair(activity, close, again), 20f);
        final Dialog notice = activity.showSheet(sheet, true);
        close.setOnClickListener(view -> notice.dismiss());
        again.setOnClickListener(
                view -> {
                    notice.dismiss();
                    activity.launchQrScanner();
                });
    }

    /**
     * The scanner is left for typing. On the home network the address is enough for a first pairing;
     * a phone that is paired already, or a PC behind a VPN, needs the fingerprint typed as well.
     */
    void typeInstead() {
        ScreenStack.Screen top = activity.screens.top();
        if (top instanceof ConnectionScreens.Away) {
            ((ConnectionScreens.Away) top).type();
        } else if (activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null) == null) {
            SetupScreen setup = activity.setupScreen();
            while (activity.screens.top() != setup) activity.screens.back();
            setup.type();
        } else {
            ConnectionScreens.Away away = new ConnectionScreens.Away(activity);
            activity.screens.push(away);
            away.type();
        }
    }

    /** A PC was found, but at an address where only its code can say whose it is. */
    void askForCode() {
        LinearLayout sheet = Ui.column(activity);
        sheet.addView(Ui.title(activity, activity.getString(R.string.code_needed_title)));
        Ui.add(sheet, Ui.body(activity, activity.getString(R.string.code_needed_words)), 8f);
        Button scan = Ui.button(activity, R.string.mesh_scan_qr_button, Ui.Level.FILLED, null);
        Button cancel = Ui.button(activity, R.string.cancel, Ui.Level.QUIET, null);
        Ui.add(sheet, Ui.pair(activity, cancel, scan), 20f);
        final Dialog notice = activity.showSheet(sheet, true);
        cancel.setOnClickListener(view -> notice.dismiss());
        scan.setOnClickListener(
                view -> {
                    notice.dismiss();
                    activity.launchQrScanner();
                });
    }

    /** Is this her? Two answers, neither of them given twice. */
    void ask(int before, int after, String at, String print, Runnable yes, Runnable no) {
        if (!activity.alive()) return;
        LinearLayout sheet = Ui.column(activity);
        sheet.addView(Ui.title(activity, activity.getString(R.string.trust_title)));
        Ui.add(sheet, Ui.body(activity, activity.getString(before, at)), 8f);
        sayWhatChanges(sheet, at, print);
        boolean compare = after != 0;
        if (compare) {
            Ui.add(sheet, Ui.print(activity, print), 12f);
            Ui.add(sheet, Ui.body(activity, activity.getString(after)), 12f);
        } else {
            Ui.add(
                    sheet,
                    Ui.fold(activity, R.string.technical_details, Ui.print(activity, print), false),
                    8f);
        }
        Button match =
                Ui.button(
                        activity,
                        compare ? R.string.trust_yes : R.string.connect_yes,
                        Ui.Level.FILLED,
                        null);
        Button cancel = Ui.button(activity, R.string.trust_no, Ui.Level.QUIET, null);
        Ui.add(sheet, Ui.pair(activity, cancel, match), 20f);
        final boolean[] answered = {false};
        final Dialog question = activity.showSheet(sheet, false);
        match.setOnClickListener(
                view -> {
                    if (answered[0]) return;
                    answered[0] = true;
                    question.dismiss();
                    yes.run();
                });
        cancel.setOnClickListener(
                view -> {
                    if (answered[0]) return;
                    answered[0] = true;
                    question.dismiss();
                    no.run();
                });
    }

    /** What a yes does to the pairing there is, and to the words that still wait here for that PC. */
    private void sayWhatChanges(LinearLayout sheet, String at, String print) {
        String existing = activity.address();
        if (existing == null || existing.isEmpty()) return;
        if (activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null) == null) return;
        if (activity.isPairedWith(at, print)) return;
        boolean other = activity.belongsToAnother(print);
        String words =
                other
                        ? activity.getString(R.string.mesh_confirm_replace, existing)
                        : activity.getString(R.string.mesh_confirm_same);
        int waiting = activity.waitingForPc();
        if (waiting > 0) {
            int then = other ? R.plurals.messages_lost : R.plurals.messages_kept;
            words += "\n" + activity.getResources().getQuantityString(then, waiting, waiting);
        }
        if (other && ForPc.underway() > 0) {
            words += "\n" + activity.getString(R.string.message_underway);
        }
        Ui.add(sheet, Ui.notice(activity, other ? Ui.Tone.WARN : Ui.Tone.PLAIN, words), 12f);
    }

    /**
     * The question for a PC that is reached through Tailscale or WireGuard. After the yes the PC is
     * asked for its certificate; nothing is kept until it has shown the right one.
     *
     * @param inlineStatus a line on the screen below that also says how it went, or null
     */
    void confirmMeshPairing(
            final PrivateMeshValidator.MeshTarget target,
            boolean byCamera,
            final TextView inlineStatus) {
        if (!activity.alive() || target == null) return;
        if (!activity.hasScreen()) activity.render();
        String way = "tailscale".equals(target.meshType) ? "Tailscale" : "WireGuard";
        LinearLayout sheet = Ui.column(activity);
        sheet.addView(Ui.title(activity, activity.getString(R.string.mesh_confirm_title)));
        Ui.add(
                sheet,
                Ui.body(activity, activity.getString(R.string.mesh_confirm_before, way, target.httpsUrl)),
                8f);
        sayWhatChanges(sheet, target.authority, target.fingerprint);
        if (byCamera) {
            Ui.add(
                    sheet,
                    Ui.fold(
                            activity,
                            R.string.technical_details,
                            Ui.print(activity, target.fingerprint),
                            false),
                    8f);
        } else {
            Ui.add(sheet, Ui.print(activity, target.fingerprint), 12f);
            Ui.add(sheet, Ui.body(activity, activity.getString(R.string.mesh_confirm_after)), 12f);
        }
        if ("tailscale".equals(target.meshType)
                && !PrivateMeshValidator.isActiveVpnTransport(activity)) {
            Ui.add(
                    sheet,
                    Ui.notice(activity, Ui.Tone.WARN, activity.getString(R.string.mesh_vpn_hint)),
                    12f);
        }
        final TextView status = Ui.live(Ui.small(activity, ""));
        status.setVisibility(View.GONE);
        Ui.add(sheet, status, 12f);
        final Button yes = Ui.button(activity, R.string.mesh_confirm_yes, Ui.Level.FILLED, null);
        final Button no = Ui.button(activity, R.string.trust_no, Ui.Level.QUIET, null);
        Ui.add(sheet, Ui.pair(activity, no, yes), 20f);
        final Dialog question = activity.showSheet(sheet, false);
        no.setOnClickListener(view -> question.dismiss());
        yes.setOnClickListener(
                view -> {
                    if (!yes.isEnabled()) return;
                    yes.setEnabled(false);
                    status.setText(R.string.connection_checking);
                    status.setVisibility(View.VISIBLE);
                    Thread t =
                            new Thread(
                                    () -> {
                                        Answer answer = reach(target);
                                        activity.root.post(
                                                () -> {
                                                    if (!activity.alive() || !question.isShowing()) return;
                                                    if (answer.trusted()) {
                                                        question.dismiss();
                                                        keep(target, answer.token);
                                                        return;
                                                    }
                                                    yes.setEnabled(true);
                                                    status.setText(R.string.connection_failed);
                                                    if (inlineStatus != null) {
                                                        inlineStatus.setText(R.string.connection_failed);
                                                        inlineStatus.setVisibility(View.VISIBLE);
                                                    }
                                                });
                                    },
                                    "astra-mesh-probe");
                    t.setDaemon(true);
                    t.start();
                });
    }

    private static final class Answer {
        final PinnedTls.ProbeResult probe;
        /** The token this phone was given for the one-time code, or null. */
        final String token;

        Answer(PinnedTls.ProbeResult probe, String token) {
            this.probe = probe;
            this.token = token;
        }

        boolean trusted() {
            return probe.reachable && probe.tlsPinned;
        }
    }

    /** Asks the PC, over a connection only its own certificate can open. Not on the main thread. */
    private Answer reach(PrivateMeshValidator.MeshTarget target) {
        String token = null;
        PinnedTls.ProbeResult probe = null;
        if (target.token != null && !target.token.isEmpty()) {
            HttpsURLConnection conn = null;
            try {
                conn = PinnedTls.openPinned(target.authority, target.fingerprint, "/pair");
                conn.setConnectTimeout(5_000);
                conn.setReadTimeout(7_000);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json");
                String model = Build.MODEL == null ? "" : Build.MODEL.trim();
                byte[] body =
                        new JSONObject()
                                .put("code", target.token)
                                .put("name", model.isEmpty() ? "Android Phone" : model)
                                .toString()
                                .getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body);
                }
                int status = conn.getResponseCode();
                if (status >= 200 && status < 300) {
                    JSONObject resp =
                            new JSONObject(StationUiKit.readStreamFully(conn.getInputStream()));
                    String candidate = resp.optString("token", "").trim();
                    if (MainActivity.DEVICE_TOKEN.matcher(candidate).matches()) {
                        token = candidate;
                        probe =
                                new PinnedTls.ProbeResult(
                                        true, true, status, "Pinned TLS paired (HTTP " + status + ")");
                    }
                }
            } catch (Exception err) {
                Log.w(
                        "AstraMesh",
                        "Pinned /pair attempt fell back to probe err=" + err.getClass().getSimpleName());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        if (probe == null) {
            String known =
                    activity.isPairedWith(target.authority, target.fingerprint)
                            ? TokenVault.getToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN)
                            : null;
            probe = PinnedTls.probeReachability(target.authority, target.fingerprint, known);
        }
        Log.i(
                "AstraMesh",
                "Mesh probe endpoint="
                        + target.authority
                        + " mesh="
                        + target.meshType
                        + " reachable="
                        + probe.reachable
                        + " tlsPinned="
                        + probe.tlsPinned
                        + " paired="
                        + (token != null)
                        + " status="
                        + probe.httpStatus);
        return new Answer(probe, token);
    }

    private void keep(PrivateMeshValidator.MeshTarget target, String token) {
        if (!activity.isPairedWith(target.authority, target.fingerprint)) {
            WebStorage.getInstance().deleteAllData();
        }
        activity.prefs
                .edit()
                .putString(CompanionStateStore.KEY_MESH_TYPE, target.meshType)
                .apply();
        activity.adopt(target.authority, target.fingerprint, token != null ? null : target.token);
        if (token != null
                && TokenVault.putToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN, token)) {
            activity.prefs.edit().putBoolean(MainActivity.KEY_ALERT_ENABLED, true).apply();
            AlertPollerService.schedule(activity);
            Log.i("AstraMesh", "Sealed paired mesh bearer token into TokenVault");
        }
    }
}
