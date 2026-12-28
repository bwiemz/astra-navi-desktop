package app.astranavi.station;

import android.graphics.Typeface;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * First contact: the PCs that say they are there on this network, then the code on the PC's
 * screen, then what most people never need.
 */
final class SetupScreen implements ScreenStack.Screen {
    private static final String SERVICE = "_astranavi._tcp.";
    private static final int MOST_FOUND = 12;

    private final MainActivity activity;
    /** The address of every PC that was found, and the name it goes by. */
    private final Map<String, String> found = new LinkedHashMap<>();
    private final Map<String, String> addressOf = new LinkedHashMap<>();
    private final ArrayDeque<NsdServiceInfo> waiting = new ArrayDeque<>();
    private NsdManager network;
    private NsdManager.DiscoveryListener looking;
    private boolean asking;
    private String connecting;
    private String problem;
    private LinearLayout list;
    private Ui.Fold ways;
    private Ui.Field address;

    SetupScreen(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public View draw() {
        LinearLayout page = Ui.column(activity);
        Portrait face = new Portrait(activity);
        if (connecting != null) face.show(Portrait.Mood.THINKING);
        LinearLayout.LayoutParams facePlace =
                new LinearLayout.LayoutParams(Ui.dp(activity, 88), Ui.dp(activity, 88));
        facePlace.gravity = Gravity.CENTER_HORIZONTAL;
        facePlace.topMargin = Ui.dp(activity, 16);
        page.addView(face, facePlace);
        centred(Ui.add(page, Ui.pageTitle(activity, activity.getString(R.string.setup_title)), 16f));
        CharSequence below =
                connecting == null
                        ? activity.getString(R.string.setup_intro)
                        : activity.getString(R.string.setup_connecting, connecting);
        centred(Ui.live(Ui.add(page, Ui.small(activity, below), 6f)));

        if (problem != null) {
            Ui.add(page, Ui.notice(activity, Ui.Tone.WARN, problem), 16f);
        }
        list = Ui.column(activity);
        Ui.add(page, list, 0f);
        drawFound();

        Button scan =
                Ui.button(
                        activity,
                        R.string.mesh_scan_qr_button,
                        Ui.Level.FILLED,
                        view -> activity.launchQrScanner());
        Ui.withIcon(scan, R.drawable.ic_scan, R.color.on_sky);
        scan.setMinimumHeight(Ui.dp(activity, 56));
        Ui.add(page, scan, 24f);
        LinearLayout steps = Ui.column(activity);
        steps.addView(step(1, R.string.setup_step_1));
        steps.addView(step(2, R.string.setup_step_2));
        steps.addView(step(3, R.string.setup_step_3));
        Ui.add(page, steps, 12f);

        ways = Ui.fold(activity, R.string.setup_other_ways, otherWays(), false);
        Ui.add(page, ways, 16f);
        return Ui.screen(activity, activity.getString(R.string.setup_title), null, page, null);
    }

    private static void centred(TextView view) {
        view.setGravity(Gravity.CENTER_HORIZONTAL);
    }

    private View step(int number, int words) {
        LinearLayout row = new LinearLayout(activity);
        row.setPadding(Ui.dp(activity, 4), Ui.dp(activity, 6), 0, Ui.dp(activity, 6));
        TextView count = Ui.small(activity, String.valueOf(number));
        count.setTypeface(Typeface.create(Typeface.SANS_SERIF, 700, false));
        count.setTextColor(activity.getColor(R.color.sky_text));
        row.addView(
                count,
                new LinearLayout.LayoutParams(
                        Ui.dp(activity, 24), ViewGroup.LayoutParams.WRAP_CONTENT));
        TextView line = Ui.small(activity, activity.getString(words));
        line.setTextColor(activity.getColor(R.color.text));
        row.addView(line, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    private View otherWays() {
        LinearLayout ways = Ui.column(activity);
        LinearLayout typed = Ui.card(activity);
        address =
                new Ui.Field(
                        activity,
                        R.id.field_address,
                        R.string.setup_label,
                        activity.getString(R.string.setup_network),
                        InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.input.setHint(R.string.setup_hint);
        address.input.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.input.setOnEditorActionListener(
                (view, action, event) -> {
                    connect(address.value());
                    return true;
                });
        typed.addView(address);
        Ui.add(
                typed,
                Ui.button(
                        activity,
                        R.string.setup_connect,
                        Ui.Level.QUIET,
                        view -> connect(address.value())),
                12f);
        ways.addView(typed, Ui.wide());
        LinearLayout more = Ui.rows(activity);
        more.addView(
                Ui.row(
                        activity,
                        R.drawable.ic_link,
                        activity.getString(R.string.setup_open_mesh),
                        activity.getString(R.string.away_row_sub),
                        view -> activity.screens.push(new ConnectionScreens.Away(activity))));
        if (OnDeviceLlmEngine.findModelFile(activity) != null) {
            more.addView(Ui.divider(activity));
            more.addView(
                    Ui.row(
                            activity,
                            R.drawable.ic_chat,
                            activity.getString(R.string.offline_open_button),
                            null,
                            view -> activity.showOfflineChat(null)));
        }
        Ui.add(ways, more, 12f);
        TextView browser = Ui.small(activity, activity.getString(R.string.setup_browser));
        browser.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), 0);
        Ui.add(ways, browser, 12f);
        return ways;
    }

    /** Opens the field for the address and puts the cursor there. */
    void type() {
        ways.open(true);
        Ui.type(address.input);
    }

    /** Goes to a PC that was found. One behind a VPN is not believed by its address alone. */
    private void pick(String at) {
        if (PrivateMeshValidator.requiresExplicitPinAuthority(at)) activity.pairing.askForCode();
        else connect(at);
    }

    /** Goes to an address that was typed or picked. Whether it is hers is asked once it answers. */
    private void connect(String typed) {
        String at = typed.trim().replaceFirst("^https?://", "").replaceFirst("/.*$", "");
        if (PrivateMeshValidator.requiresExplicitPinAuthority(at)) {
            address.wrong(activity.getString(R.string.mesh_pin_required_setup));
            return;
        }
        if (!MainActivity.isHomeAddress(at)) {
            address.wrong(activity.getString(R.string.setup_bad_address));
            return;
        }
        // The last one asked for counts: whoever corrects an address need not wait for the wrong one.
        if (!at.equals(connecting)) activity.connectUnpinned(at);
    }

    /** An address has been asked and has not answered yet; null when none is. */
    void connecting(String at) {
        if (at == null ? connecting == null && problem == null : at.equals(connecting)) return;
        connecting = at;
        problem = null;
        redraw();
    }

    void nothingAt(String at) {
        connecting = null;
        problem = activity.getString(R.string.setup_nothing_there, at);
        redraw();
    }

    /** Under another page this one is drawn when the person comes back to it. */
    private void redraw() {
        if (activity.screens.top() == this) activity.screens.redraw();
    }

    private void drawFound() {
        list.removeAllViews();
        if (found.isEmpty()) return;
        TextView heading = Ui.section(activity, activity.getString(R.string.setup_discovered));
        list.addView(heading);
        LinearLayout cards = Ui.rows(activity);
        for (Map.Entry<String, String> pc : found.entrySet()) {
            if (cards.getChildCount() > 0) cards.addView(Ui.divider(activity));
            LinearLayout row =
                    Ui.row(
                            activity,
                            R.drawable.ic_pc,
                            pc.getValue(),
                            pc.getKey(),
                            view -> pick(pc.getKey()));
            cards.addView(row);
        }
        list.addView(cards, Ui.wide());
    }

    /** One more PC. Drawn at once; whoever is reading the page does not lose their place. */
    void add(String at, String name, String service) {
        if (found.size() >= MOST_FOUND || found.containsKey(at)) return;
        found.put(at, name);
        if (service != null) addressOf.put(service, at);
        if (list != null) drawFound();
    }

    @Override
    public void shown() {
        look();
    }

    @Override
    public void hidden() {
        stopLooking();
    }

    // ------------------------------------------------------------------------ on the network

    private void look() {
        // Once a PC is paired, nothing the network says may offer another one.
        if (looking != null
                || activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null) != null) {
            return;
        }
        network = activity.getSystemService(NsdManager.class);
        if (network == null) return;
        looking =
                new NsdManager.DiscoveryListener() {
                    @Override
                    public void onStartDiscoveryFailed(String serviceType, int errorCode) {}

                    @Override
                    public void onStopDiscoveryFailed(String serviceType, int errorCode) {}

                    @Override
                    public void onDiscoveryStarted(String serviceType) {}

                    @Override
                    public void onDiscoveryStopped(String serviceType) {}

                    @Override
                    public void onServiceFound(NsdServiceInfo service) {
                        activity.root.post(
                                () -> {
                                    if (looking == null) return;
                                    waiting.add(service);
                                    askNext();
                                });
                    }

                    @Override
                    public void onServiceLost(NsdServiceInfo service) {
                        activity.root.post(
                                () -> {
                                    String at = addressOf.remove(service.getServiceName());
                                    if (at == null || found.remove(at) == null) return;
                                    if (list != null) drawFound();
                                });
                    }
                };
        try {
            network.discoverServices(SERVICE, NsdManager.PROTOCOL_DNS_SD, looking);
        } catch (RuntimeException err) {
            looking = null;
        }
    }

    /** The phone answers one of these questions at a time and refuses a second one meanwhile. */
    @SuppressWarnings("deprecation")
    private void askNext() {
        NsdServiceInfo next = asking ? null : waiting.poll();
        if (next == null || network == null) return;
        asking = true;
        network.resolveService(
                next,
                new NsdManager.ResolveListener() {
                    @Override
                    public void onResolveFailed(NsdServiceInfo service, int errorCode) {
                        activity.root.post(() -> answered(null));
                    }

                    @Override
                    public void onServiceResolved(NsdServiceInfo service) {
                        activity.root.post(() -> answered(service));
                    }
                });
    }

    private void answered(NsdServiceInfo service) {
        asking = false;
        if (activity.alive() && service != null) {
            Map<String, byte[]> says = service.getAttributes();
            byte[] proto = says == null ? null : says.get("proto");
            boolean secure =
                    proto == null
                            || "https".equalsIgnoreCase(new String(proto, StandardCharsets.UTF_8));
            String at = whereIs(service);
            if (secure && at != null) {
                add(at, StationUiKit.sanitizeNsdLabel(service.getServiceName()), service.getServiceName());
            }
        }
        askNext();
    }

    /**
     * A PC with Tailscale says two addresses. The one on the home network is taken, because there a
     * tap is enough; one of a VPN is only shown when there is no other. Null when none may be used.
     */
    @SuppressWarnings("deprecation")
    private static String whereIs(NsdServiceInfo service) {
        List<InetAddress> hosts =
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                        ? service.getHostAddresses()
                        : Collections.singletonList(service.getHost());
        String behindVpn = null;
        for (InetAddress host : hosts) {
            String at = host == null ? null : host.getHostAddress() + ":" + service.getPort();
            if (!MainActivity.isHomeAddress(at)) continue;
            if (!PrivateMeshValidator.requiresExplicitPinAuthority(at)) return at;
            if (behindVpn == null) behindVpn = at;
        }
        return behindVpn;
    }

    private void stopLooking() {
        NsdManager.DiscoveryListener listener = looking;
        looking = null;
        waiting.clear();
        if (network == null || listener == null) return;
        try {
            network.stopServiceDiscovery(listener);
        } catch (RuntimeException ignored) {
            // it had already stopped by itself
        }
    }
}
