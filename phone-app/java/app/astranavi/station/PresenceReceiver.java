package app.astranavi.station;

import android.Manifest;
import android.bluetooth.BluetoothDevice;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

/**
 * Receives Bluetooth ACL connect/disconnect events and internal presence refresh triggers,
 * feeding PresenceMonitorService without requiring any foreground service.
 */
public final class PresenceReceiver extends BroadcastReceiver {
    static final String ACTION_EVALUATE_PRESENCE = "app.astranavi.station.EVALUATE_PRESENCE";
    static final String EXTRA_IMMEDIATE = "immediate";

    @Override
    @SuppressWarnings("deprecation")
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (action == null) return;

        if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(action)
                || BluetoothDevice.ACTION_ACL_DISCONNECTED.equals(action)) {
            boolean connected = BluetoothDevice.ACTION_ACL_CONNECTED.equals(action);
            BluetoothDevice device =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                            ? intent.getParcelableExtra(
                                    BluetoothDevice.EXTRA_DEVICE, BluetoothDevice.class)
                            : intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
            if (device != null) {
                String name = safeDeviceName(context, device);
                String addr = safeDeviceAddress(context, device);
                PresenceMonitorService.noteBluetoothAcl(name, addr, connected);
            }
            if (CompanionStateStore.isPresenceEnabled(context)) {
                PresenceMonitorService.evaluateAsync(context, false);
            }
            return;
        }

        if (ACTION_EVALUATE_PRESENCE.equals(action)) {
            if (CompanionStateStore.isPresenceEnabled(context)) {
                boolean immediate = intent.getBooleanExtra(EXTRA_IMMEDIATE, false);
                PresenceMonitorService.evaluateAsync(context, immediate);
            }
        }
    }

    private static String safeDeviceName(Context context, BluetoothDevice device) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return "";
        }
        try {
            String n = device.getName();
            return n == null ? "" : n;
        } catch (SecurityException ignored) {
            return "";
        }
    }

    private static String safeDeviceAddress(Context context, BluetoothDevice device) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return "";
        }
        try {
            String a = device.getAddress();
            return a == null ? "" : a;
        } catch (SecurityException ignored) {
            return "";
        }
    }
}
