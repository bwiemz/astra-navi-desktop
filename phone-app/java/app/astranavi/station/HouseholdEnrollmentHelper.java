package app.astranavi.station;

import android.content.SharedPreferences;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Phase v6.3 Track 1 Android Companion helper for Multi-User Household Enrollment and
 * Instant Guest Mode.
 *
 * <p>Security invariants:
 *
 * <ul>
 *   <li>Member IDs are strictly validated against traversal, separator, and reserved names.
 *   <li>Phone-enrolled household members are strictly scoped to {@code member:<id>} + {@code
 *       household_shared} and NEVER silently elevate to Owner or unlock {@code owner_vault}.
 *   <li>Voiceprints (CAM++ CPU) remain AAL0 routing hints only; Instant Guest Mode fails closed to
 *       ephemeral RAM-only guest context with zero persistent writes.
 * </ul>
 */
final class HouseholdEnrollmentHelper {
    static final String KEY_HOUSEHOLD_GUEST_MODE = "household_guest_mode_enabled";
    static final String KEY_HOUSEHOLD_MEMBERS_JSON = "household_members_v1";

    private static final int MAX_MEMBERS = 32;
    private static final Set<String> RESERVED_IDS =
            new HashSet<>(
                    Arrays.asList(
                            "guest",
                            "owner",
                            "owner_vault",
                            "owner_work",
                            "owner_projects",
                            "household_shared",
                            "shared",
                            "system",
                            "admin",
                            "__proto__",
                            "constructor",
                            "prototype"));

    private HouseholdEnrollmentHelper() {}

    static final class MemberEntry {
        final String userId;
        final String displayName;
        final String role;
        final String partition;

        MemberEntry(String userId, String displayName, String role) {
            this.userId = userId;
            this.displayName = displayName;
            this.role = role;
            this.partition = "member:" + userId;
        }
    }

    /** Returns true when Instant Guest Mode is toggled on locally in Companion prefs. */
    static boolean isGuestModeEnabled(SharedPreferences prefs) {
        return prefs.getBoolean(KEY_HOUSEHOLD_GUEST_MODE, false);
    }

    static void setGuestModeEnabled(SharedPreferences prefs, boolean enabled) {
        prefs.edit().putBoolean(KEY_HOUSEHOLD_GUEST_MODE, enabled).apply();
    }

    /**
     * Validates a household member ID, matching the desktop vault rule: lowercase alphanumeric
     * starting with [a-z0-9], up to 48 chars of [a-z0-9_-], rejecting traversal/reserved names.
     */
    static String validateMemberId(String raw) {
        if (raw == null) return null;
        String id = raw.trim().toLowerCase(Locale.ROOT);
        if (id.isEmpty() || id.length() > 48) return null;
        if (id.contains("..")
                || id.contains("/")
                || id.contains("\\")
                || id.contains(":")
                || id.indexOf('\0') >= 0) {
            return null;
        }
        char first = id.charAt(0);
        boolean firstValid = (first >= 'a' && first <= 'z') || (first >= '0' && first <= '9');
        if (!firstValid) return null;
        for (int i = 1; i < id.length(); i++) {
            char c = id.charAt(i);
            boolean ok =
                    (c >= 'a' && c <= 'z')
                            || (c >= '0' && c <= '9')
                            || c == '_'
                            || c == '-';
            if (!ok) return null;
        }
        if (RESERVED_IDS.contains(id)) return null;
        return id;
    }

    static List<MemberEntry> loadMembers(SharedPreferences prefs) {
        List<MemberEntry> result = new ArrayList<>();
        String raw = prefs.getString(KEY_HOUSEHOLD_MEMBERS_JSON, "[]");
        if (raw == null || raw.trim().isEmpty()) return result;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length() && result.size() < MAX_MEMBERS; i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String safeId = validateMemberId(obj.optString("userId", ""));
                String displayName = obj.optString("displayName", "").trim();
                if (safeId == null || displayName.isEmpty()) continue;
                result.add(new MemberEntry(safeId, displayName, "member"));
            }
        } catch (JSONException ignored) {
            return new ArrayList<>();
        }
        return result;
    }

    private static void saveMembers(SharedPreferences prefs, List<MemberEntry> members) {
        JSONArray arr = new JSONArray();
        for (int i = 0; i < members.size() && i < MAX_MEMBERS; i++) {
            MemberEntry m = members.get(i);
            JSONObject obj = new JSONObject();
            try {
                obj.put("userId", m.userId);
                obj.put("displayName", m.displayName);
                obj.put("role", "member");
                obj.put("partition", m.partition);
                arr.put(obj);
            } catch (JSONException ignored) {
                // Skip malformed entry safely.
            }
        }
        prefs.edit().putString(KEY_HOUSEHOLD_MEMBERS_JSON, arr.toString()).apply();
    }

    /** Enrolls or updates a household member strictly with isolated {@code member:<id>} scope. */
    static String enrollMember(SharedPreferences prefs, String rawId, String rawDisplayName) {
        String safeId = validateMemberId(rawId);
        if (safeId == null) {
            return "Invalid member ID (use lowercase letters/numbers, no slashes or reserved names).";
        }
        String displayName = rawDisplayName == null ? "" : rawDisplayName.trim();
        if (displayName.isEmpty() || displayName.length() > 80) {
            return "Display name must be 1 to 80 characters.";
        }
        List<MemberEntry> list = loadMembers(prefs);
        boolean updated = false;
        for (int i = 0; i < list.size(); i++) {
            if (list.get(i).userId.equals(safeId)) {
                list.set(i, new MemberEntry(safeId, displayName, "member"));
                updated = true;
                break;
            }
        }
        if (!updated) {
            if (list.size() >= MAX_MEMBERS) {
                return "Household member limit reached (" + MAX_MEMBERS + ").";
            }
            list.add(new MemberEntry(safeId, displayName, "member"));
        }
        saveMembers(prefs, list);
        return null;
    }

    static boolean removeMember(SharedPreferences prefs, String userId) {
        String safeId = validateMemberId(userId);
        if (safeId == null) return false;
        List<MemberEntry> list = loadMembers(prefs);
        List<MemberEntry> next = new ArrayList<>();
        boolean removed = false;
        for (MemberEntry entry : list) {
            if (entry.userId.equals(safeId)) {
                removed = true;
            } else {
                next.add(entry);
            }
        }
        if (removed) saveMembers(prefs, next);
        return removed;
    }

    /** Appends the Household Enrollment & Instant Guest Mode section to CompanionSettingsScreen. */
    static void appendSection(MainActivity activity, LinearLayout panel) {
        final SharedPreferences prefs = activity.prefs;

        panel.addView(
                StationUiKit.words(
                        activity, activity.getString(R.string.household_section_title), 17f, true));

        TextView securityNotice =
                StationUiKit.words(
                        activity,
                        activity.getString(R.string.household_voice_aal0_notice),
                        13f,
                        false);
        securityNotice.setTextColor(activity.getColor(R.color.soft));
        panel.addView(securityNotice);

        final CheckBox guestModeToggle = new CheckBox(activity);
        guestModeToggle.setText(R.string.household_guest_mode_label);
        guestModeToggle.setTextColor(activity.getColor(R.color.text));
        guestModeToggle.setChecked(isGuestModeEnabled(prefs));
        panel.addView(guestModeToggle);

        final TextView householdStatus =
                StationUiKit.words(
                        activity,
                        formatStatusLine(prefs),
                        13f,
                        false);
        householdStatus.setTextColor(activity.getColor(R.color.soft));
        panel.addView(householdStatus);

        guestModeToggle.setOnCheckedChangeListener(
                (btn, isChecked) -> {
                    setGuestModeEnabled(prefs, isChecked);
                    householdStatus.setText(formatStatusLine(prefs));
                });

        final EditText memberIdInput = styledInput(activity, R.string.household_member_id_hint);
        panel.addView(memberIdInput);

        LinearLayout.LayoutParams fieldLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fieldLp.setMargins(0, StationUiKit.dp(activity, 8), 0, StationUiKit.dp(activity, 8));

        final EditText memberNameInput = styledInput(activity, R.string.household_member_name_hint);
        panel.addView(memberNameInput, fieldLp);

        final LinearLayout membersContainer = new LinearLayout(activity);
        membersContainer.setOrientation(LinearLayout.VERTICAL);

        Button enrollBtn = StationUiKit.button(activity, R.string.household_enroll_button, false);
        enrollBtn.setOnClickListener(
                (View v) -> {
                    String rawId =
                            memberIdInput.getText() == null
                                    ? ""
                                    : memberIdInput.getText().toString();
                    String rawName =
                            memberNameInput.getText() == null
                                    ? ""
                                    : memberNameInput.getText().toString();
                    String error = enrollMember(prefs, rawId, rawName);
                    if (error != null) {
                        householdStatus.setText("Rejected: " + error);
                        return;
                    }
                    memberIdInput.setText("");
                    memberNameInput.setText("");
                    householdStatus.setText(formatStatusLine(prefs));
                    renderMembersList(activity, prefs, membersContainer, householdStatus);
                });
        panel.addView(enrollBtn);

        renderMembersList(activity, prefs, membersContainer, householdStatus);
        panel.addView(membersContainer);
    }

    private static void renderMembersList(
            MainActivity activity,
            SharedPreferences prefs,
            LinearLayout container,
            TextView statusView) {
        container.removeAllViews();
        List<MemberEntry> members = loadMembers(prefs);
        if (members.isEmpty()) {
            TextView empty =
                    StationUiKit.words(
                            activity,
                            activity.getString(R.string.household_members_empty),
                            13f,
                            false);
            empty.setTextColor(activity.getColor(R.color.soft));
            container.addView(empty);
            return;
        }
        for (MemberEntry member : members) {
            final String targetId = member.userId;
            TextView rowText =
                    StationUiKit.words(
                            activity,
                            member.displayName
                                    + " ("
                                    + member.role
                                    + " · "
                                    + member.partition
                                    + ")",
                            14f,
                            true);
            container.addView(rowText);

            Button removeBtn =
                    StationUiKit.button(activity, R.string.household_remove_button, false);
            removeBtn.setOnClickListener(
                    (View v) -> {
                        removeMember(prefs, targetId);
                        statusView.setText(formatStatusLine(prefs));
                        renderMembersList(activity, prefs, container, statusView);
                    });
            container.addView(removeBtn);
        }
    }

    private static String formatStatusLine(SharedPreferences prefs) {
        boolean guest = isGuestModeEnabled(prefs);
        int count = loadMembers(prefs).size();
        return (guest
                        ? "Instant Guest Mode: ACTIVE (RAM-only, 0 persistent writes)"
                        : "Instant Guest Mode: Off")
                + " · Enrolled members: "
                + count;
    }

    private static EditText styledInput(MainActivity activity, int hintRes) {
        EditText input = new EditText(activity);
        input.setHint(hintRes);
        input.setSingleLine(true);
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
