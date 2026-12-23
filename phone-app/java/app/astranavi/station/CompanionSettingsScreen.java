package app.astranavi.station;

import android.content.SharedPreferences;
import android.text.InputType;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Extracted Companion Settings, Edge AI Tier, Live Updates/Bubbles, Private Mesh, and Problem
 * screen builders to keep MainActivity modular and APK footprint lean.
 */
final class CompanionSettingsScreen {
    private CompanionSettingsScreen() {}

    static void renderProblem(
            MainActivity activity, int title, int explanation, String at, boolean mayRetry) {
        LinearLayout sheet = activity.sheet();
        SharedPreferences prefs = activity.prefs;
        sheet.addView(StationUiKit.words(activity, activity.getString(title), 24f, true));
        TextView told = StationUiKit.words(activity, activity.getString(explanation, at), 16f, false);
        told.setPadding(0, 0, 0, StationUiKit.dp(activity, 14));
        sheet.addView(told);
        if (mayRetry && prefs.getString(MainActivity.KEY_FINGERPRINT, null) != null) {
            CompanionStateStore.OfflineContextSummary summary =
                    CompanionStateStore.refreshOfflineCache(activity);
            TextView offlineBanner =
                    StationUiKit.words(activity, activity.formatOfflineBanner(summary), 13f, true);
            offlineBanner.setTextColor(activity.getColor(R.color.ink));
            offlineBanner.setBackground(StationUiKit.box(activity, activity.getColor(R.color.sun), 2f));
            offlineBanner.setPadding(
                    StationUiKit.dp(activity, 10),
                    StationUiKit.dp(activity, 8),
                    StationUiKit.dp(activity, 10),
                    StationUiKit.dp(activity, 8));
            LinearLayout.LayoutParams bannerLp =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bannerLp.setMargins(0, 0, 0, StationUiKit.dp(activity, 10));
            sheet.addView(offlineBanner, bannerLp);

            Button offlineChat = StationUiKit.button(activity, R.string.offline_open_button, true);
            offlineChat.setOnClickListener((View v) -> activity.showOfflineChat(null));
            sheet.addView(offlineChat);

            Button pttBtn = StationUiKit.button(activity, R.string.ptt_open_button, false);
            pttBtn.setOnClickListener((View v) -> activity.showNativePtt(null));
            sheet.addView(pttBtn);

            EditText draft = styledInput(activity, R.string.outbox_hint, false);
            draft.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            draft.setMinLines(2);
            sheet.addView(
                    draft,
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            final TextView countLabel = StationUiKit.words(activity, "", 13f, false);
            countLabel.setTextColor(activity.getColor(R.color.soft));
            activity.updateNativeOutboxLabel(countLabel);
            Button queue = StationUiKit.button(activity, R.string.outbox_queue, false);
            queue.setOnClickListener(
                    (View v) -> {
                        String text =
                                draft.getText() == null ? "" : draft.getText().toString().trim();
                        if (text.isEmpty()) return;
                        activity.enqueueNativeOutbox(text);
                        draft.setText("");
                        activity.updateNativeOutboxLabel(countLabel);
                    });
            sheet.addView(queue);
            sheet.addView(countLabel);
        }
        if (mayRetry) {
            Button again = StationUiKit.button(activity, R.string.try_again, false);
            again.setOnClickListener((View view) -> activity.showStation());
            sheet.addView(again);

            Button settingsBtn =
                    StationUiKit.button(activity, R.string.companion_settings_button, false);
            settingsBtn.setOnClickListener((View view) -> activity.showCompanionSettings());
            sheet.addView(settingsBtn);
        }
        Button over = StationUiKit.button(activity, R.string.start_over, !mayRetry);
        over.setOnClickListener((View view) -> activity.startOver());
        sheet.addView(over);
    }

    static void renderSettings(MainActivity activity) {
        LinearLayout panel = activity.sheet();
        SharedPreferences prefs = activity.prefs;
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.companion_settings_title), 22f, true));

        // 1. Notification Forwarding (opt-in, OFF by default)
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.notif_section_title), 17f, true));
        final CheckBox notifToggle = new CheckBox(activity);
        notifToggle.setText(R.string.notif_toggle_label);
        notifToggle.setTextColor(activity.getColor(R.color.text));
        notifToggle.setChecked(CompanionStateStore.isNotifForwardEnabled(activity));
        panel.addView(notifToggle);

        TextView listenerStatus =
                StationUiKit.words(
                        activity,
                        "Notification Listener: "
                                + (AstraNotificationListenerService.isListenerConnected()
                                        ? "Connected"
                                        : "Not granted yet"),
                        13f,
                        false);
        listenerStatus.setTextColor(activity.getColor(R.color.soft));
        panel.addView(listenerStatus);

        final EditText allowlistInput = styledInput(activity, R.string.notif_allowlist_hint, false);
        allowlistInput.setText(prefs.getString(CompanionStateStore.KEY_NOTIF_ALLOWLIST, ""));
        panel.addView(allowlistInput);

        Button openNotifAccess = StationUiKit.button(activity, R.string.notif_access_button, false);
        openNotifAccess.setOnClickListener((View v) -> activity.launchNotificationAccessSettings());
        panel.addView(openNotifAccess);

        // 2. Home / Away Presence (opt-in, OFF by default)
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.presence_section_title), 17f, true));
        final CheckBox presenceToggle = new CheckBox(activity);
        presenceToggle.setText(R.string.presence_toggle_label);
        presenceToggle.setTextColor(activity.getColor(R.color.text));
        presenceToggle.setChecked(CompanionStateStore.isPresenceEnabled(activity));
        panel.addView(presenceToggle);

        TextView bgLocationNotice =
                StationUiKit.words(
                        activity,
                        activity.getString(R.string.presence_bg_disclosure_inline),
                        12f,
                        false);
        bgLocationNotice.setTextColor(activity.getColor(R.color.soft));
        bgLocationNotice.setPadding(0, StationUiKit.dp(activity, 2), 0, StationUiKit.dp(activity, 6));
        panel.addView(bgLocationNotice);

        final EditText ssidInput = styledInput(activity, R.string.presence_ssid_hint, false);
        ssidInput.setText(prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_SSID, ""));
        panel.addView(ssidInput);

        final EditText btInput = styledInput(activity, R.string.presence_bt_hint, false);
        btInput.setText(prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BT, ""));
        LinearLayout.LayoutParams btLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        btLp.setMargins(0, StationUiKit.dp(activity, 8), 0, StationUiKit.dp(activity, 8));
        panel.addView(btInput, btLp);

        // 2b. Push-to-Talk & Spoken Replies
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.ptt_section_title), 17f, true));
        final CheckBox pttSpokenToggle = new CheckBox(activity);
        pttSpokenToggle.setText(R.string.ptt_spoken_toggle_label);
        pttSpokenToggle.setTextColor(activity.getColor(R.color.text));
        pttSpokenToggle.setChecked(CompanionStateStore.isPttSpokenReplyEnabled(activity));
        panel.addView(pttSpokenToggle);

        // 2c. Edge AI Tier & Android 16 Live Updates / Opt-In Bubbles
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.edge_section_title), 17f, true));
        EdgeModelCatalog.HardwareSelection hw =
                EdgeModelCatalog.probeDevice(activity, EdgeRuntimeBridge.isNativeEdgeAvailable());
        TextView edgeSummary =
                StationUiKit.words(
                        activity,
                        "Hardware tier: "
                                + hw.tier.name()
                                + " · "
                                + hw.recommendedModel.displayName
                                + " ("
                                + hw.recommendedModel.license
                                + ")",
                        13f,
                        false);
        edgeSummary.setTextColor(activity.getColor(R.color.soft));
        panel.addView(edgeSummary);

        final CheckBox flagshipToggle = new CheckBox(activity);
        flagshipToggle.setText(R.string.edge_flagship_toggle_label);
        flagshipToggle.setTextColor(activity.getColor(R.color.text));
        flagshipToggle.setChecked(CompanionStateStore.isEdgeFlagshipOptIn(activity));
        panel.addView(flagshipToggle);

        final CheckBox liveBubbleToggle = new CheckBox(activity);
        liveBubbleToggle.setText(R.string.live_bubble_toggle_label);
        liveBubbleToggle.setTextColor(activity.getColor(R.color.text));
        liveBubbleToggle.setChecked(CompanionStateStore.isLiveBubbleEnabled(activity));
        panel.addView(liveBubbleToggle);

        final TextView savedStatus =
                StationUiKit.words(
                        activity,
                        "Presence state: "
                                + prefs.getString(CompanionStateStore.KEY_PRESENCE_STATE, "unknown")
                                + " · "
                                + activity.formatOfflineBanner(
                                        CompanionStateStore.refreshOfflineCache(activity)),
                        13f,
                        false);
        savedStatus.setTextColor(activity.getColor(R.color.soft));
        panel.addView(savedStatus);

        Button saveBtn = StationUiKit.button(activity, R.string.save_settings, true);
        saveBtn.setOnClickListener(
                (View v) -> {
                    CompanionStateStore.setNotifForwardConfig(
                            activity,
                            notifToggle.isChecked(),
                            allowlistInput.getText() == null
                                    ? ""
                                    : allowlistInput.getText().toString(),
                            null);
                    activity.applyPresenceConfigNow(
                            presenceToggle.isChecked(),
                            ssidInput.getText() == null ? "" : ssidInput.getText().toString(),
                            null,
                            btInput.getText() == null ? "" : btInput.getText().toString());
                    CompanionStateStore.setPttSpokenReplyEnabled(
                            activity, pttSpokenToggle.isChecked());
                    CompanionStateStore.setEdgeFlagshipOptIn(activity, flagshipToggle.isChecked());
                    CompanionStateStore.setLiveBubbleEnabled(activity, liveBubbleToggle.isChecked());
                    if (!pttSpokenToggle.isChecked()) activity.pttSpeechHelper.stop();
                    activity.refreshPttOverlaySpeakChip();
                    savedStatus.setText("Saved opt-in senses, edge AI & PTT configuration.");
                });
        panel.addView(saveBtn);

        Button checkPresenceBtn = StationUiKit.button(activity, R.string.presence_check_now, false);
        checkPresenceBtn.setOnClickListener(
                (View v) -> {
                    PresenceMonitorService.evaluateAsync(activity, true);
                    savedStatus.setText("Triggered presence evaluation.");
                });
        panel.addView(checkPresenceBtn);

        // 3. Household Enrollment & Instant Guest Mode (Phase v6.3)
        HouseholdEnrollmentHelper.appendSection(activity, panel);

        // 4. Guided Tailscale / WireGuard Private Mesh Pairing
        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.mesh_section_title), 17f, true));
        String currentAddr = activity.address();
        String currentFp = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String currentMesh = prefs.getString(CompanionStateStore.KEY_MESH_TYPE, "lan");
        final TextView meshStatus =
                StationUiKit.words(
                        activity,
                        "Current: "
                                + (currentAddr == null ? "Not paired" : ("https://" + currentAddr))
                                + " · Mode: "
                                + currentMesh
                                + (currentFp != null && currentFp.length() >= 12
                                        ? (" · Pin: "
                                                + currentFp.substring(0, 8)
                                                + "…"
                                                + currentFp.substring(currentFp.length() - 8))
                                        : " · Unpinned"),
                        13f,
                        false);
        meshStatus.setTextColor(activity.getColor(R.color.soft));
        panel.addView(meshStatus);

        final CheckBox meshTailscaleToggle = new CheckBox(activity);
        meshTailscaleToggle.setText(R.string.mesh_type_tailscale);
        meshTailscaleToggle.setTextColor(activity.getColor(R.color.text));
        meshTailscaleToggle.setChecked(!"wireguard".equalsIgnoreCase(currentMesh));
        panel.addView(meshTailscaleToggle);

        final TextView meshVpnHint =
                StationUiKit.words(activity, activity.getString(R.string.mesh_vpn_hint), 13f, true);
        meshVpnHint.setTextColor(activity.getColor(R.color.ink));
        meshVpnHint.setBackground(StationUiKit.box(activity, activity.getColor(R.color.sun), 2f));
        meshVpnHint.setPadding(
                StationUiKit.dp(activity, 10),
                StationUiKit.dp(activity, 8),
                StationUiKit.dp(activity, 10),
                StationUiKit.dp(activity, 8));
        LinearLayout.LayoutParams vpnHintLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        vpnHintLp.setMargins(0, StationUiKit.dp(activity, 4), 0, StationUiKit.dp(activity, 8));
        meshVpnHint.setVisibility(
                meshTailscaleToggle.isChecked()
                                && !PrivateMeshValidator.isActiveVpnTransport(activity)
                        ? View.VISIBLE
                        : View.GONE);
        meshTailscaleToggle.setOnCheckedChangeListener(
                (btn, isChecked) ->
                        meshVpnHint.setVisibility(
                                isChecked && !PrivateMeshValidator.isActiveVpnTransport(activity)
                                        ? View.VISIBLE
                                        : View.GONE));
        panel.addView(meshVpnHint, vpnHintLp);

        Button scanMeshQrBtn = StationUiKit.button(activity, R.string.mesh_scan_qr_button, false);
        scanMeshQrBtn.setOnClickListener((View v) -> activity.launchQrScanner());
        panel.addView(scanMeshQrBtn);

        final EditText meshAddrInput = styledInput(activity, R.string.mesh_addr_hint, true);
        meshAddrInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        if (currentAddr != null && !currentAddr.isEmpty()) {
            meshAddrInput.setText("https://" + currentAddr);
        }
        panel.addView(meshAddrInput);

        LinearLayout.LayoutParams meshFieldLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        meshFieldLp.setMargins(0, StationUiKit.dp(activity, 8), 0, 0);

        final EditText meshFpInput = styledInput(activity, R.string.mesh_fp_hint, true);
        if (currentFp != null && !currentFp.isEmpty()) meshFpInput.setText(currentFp);
        panel.addView(meshFpInput, meshFieldLp);

        final EditText meshTokenInput = styledInput(activity, R.string.mesh_token_hint, true);
        panel.addView(meshTokenInput, new LinearLayout.LayoutParams(meshFieldLp));

        Button saveMeshBtn = StationUiKit.button(activity, R.string.mesh_save_verify, true);
        saveMeshBtn.setOnClickListener(
                (View v) -> {
                    String rawAddr =
                            meshAddrInput.getText() == null
                                    ? ""
                                    : meshAddrInput.getText().toString();
                    String rawFp =
                            meshFpInput.getText() == null ? "" : meshFpInput.getText().toString();
                    String rawToken =
                            meshTokenInput.getText() == null
                                    ? ""
                                    : meshTokenInput.getText().toString();
                    String meshType = meshTailscaleToggle.isChecked() ? "tailscale" : "wireguard";
                    PrivateMeshValidator.ParseResult parsed =
                            PrivateMeshValidator.validateMeshConfig(
                                    rawAddr, rawFp, meshType, rawToken);
                    if (!parsed.ok) {
                        Log.w("AstraMesh", "Rejected manual mesh config: " + parsed.error);
                        meshStatus.setText("Rejected: " + parsed.error);
                        return;
                    }
                    activity.confirmMeshPairing(parsed.target, meshStatus);
                });
        panel.addView(saveMeshBtn);

        Button testMeshBtn = StationUiKit.button(activity, R.string.mesh_test_button, false);
        testMeshBtn.setOnClickListener(
                (View v) -> {
                    final String savedAt = activity.address();
                    final String savedFp = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
                    final String savedBearer =
                            TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
                    if (savedAt == null || savedFp == null) {
                        meshStatus.setText("No pinned Station configured yet.");
                        return;
                    }
                    meshStatus.setText(
                            "Testing pinned TLS reachability to https://" + savedAt + "…");
                    Thread probeThread =
                            new Thread(
                                    () -> {
                                        PinnedTls.ProbeResult probe =
                                                PinnedTls.probeReachability(
                                                        savedAt, savedFp, savedBearer);
                                        activity.root.post(
                                                () -> {
                                                    if (!activity.alive()) return;
                                                    meshStatus.setText(
                                                            probe.reachable
                                                                    ? ("Mesh OK: " + probe.detail)
                                                                    : ("Mesh unreachable: "
                                                                            + probe.detail));
                                                });
                                    },
                                    "astra-mesh-test");
                    probeThread.setDaemon(true);
                    probeThread.start();
                });
        panel.addView(testMeshBtn);

        Button offlineBtn = StationUiKit.button(activity, R.string.offline_open_button, false);
        offlineBtn.setOnClickListener((View v) -> activity.showOfflineChat(null));
        panel.addView(offlineBtn);

        Button pinWidgetBtn = StationUiKit.button(activity, R.string.pin_status_widget, false);
        pinWidgetBtn.setOnClickListener((View v) -> activity.requestPinStatusWidget());
        panel.addView(pinWidgetBtn);

        Button backBtn = StationUiKit.button(activity, R.string.offline_back_station, false);
        backBtn.setOnClickListener((View v) -> activity.showStation());
        panel.addView(backBtn);
    }

    private static EditText styledInput(MainActivity activity, int hintRes, boolean singleLine) {
        EditText input = new EditText(activity);
        input.setHint(hintRes);
        if (singleLine) input.setSingleLine(true);
        input.setTextColor(activity.getColor(R.color.text));
        input.setHintTextColor(activity.getColor(R.color.soft));
        input.setBackground(StationUiKit.box(activity, activity.getColor(R.color.page), 2f));
        input.setPadding(
                StationUiKit.dp(activity, 10),
                StationUiKit.dp(activity, 8),
                StationUiKit.dp(activity, 10),
                StationUiKit.dp(activity, 8));
        return input;
    }
}
