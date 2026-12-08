package app.astranavi.station;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.graphics.drawable.GradientDrawable;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Zero-dependency Camera2 QR scanner activity ({@code android:exported="false"}).
 *
 * <p>Captures live {@code YUV_420_888} Y-plane frames via {@link CameraManager} +
 * {@link ImageReader}, decodes ISO/IEC 18004 QR payloads locally via {@link PureQrDecoder}, and
 * returns the raw QR string to {@link MainActivity} where it MUST pass
 * {@link PrivateMeshValidator#parsePairMeshDeepLink(String)} and explicit user confirmation before
 * any pinned network call.
 */
public final class QrScannerActivity extends Activity {
    private static final String TAG = "AstraQrScanner";
    static final String EXTRA_QR_PAYLOAD = "app.astranavi.station.QR_PAYLOAD";
    static final String EXTRA_QR_NONCE = "app.astranavi.station.QR_NONCE";
    static final String EXTRA_DECODE_CACHE_FILE = "app.astranavi.station.QR_DECODE_CACHE_FILE";
    static final String ACTION_DECODE_LOCAL_QR = "app.astranavi.station.DECODE_LOCAL_QR";
    static final String KEY_PENDING_QR_NONCE = "pending_qr_scan_nonce";
    static final String KEY_PENDING_QR_EXPIRES_AT = "pending_qr_scan_expires_at";
    private static final long QR_NONCE_TTL_MS = 60_000L;
    private static final int REQ_CAMERA_PERM = 201;
    private static final int ANALYZE_WIDTH = 640;
    private static final int ANALYZE_HEIGHT = 480;
    private static final long MIN_DECODE_INTERVAL_MS = 140L;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private TextureView previewView;
    private TextView statusLabel;
    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private ImageReader imageReader;
    private Surface previewSurface;
    private HandlerThread cameraThread;
    private Handler cameraHandler;
    private final AtomicBoolean delivered = new AtomicBoolean(false);
    private volatile long lastAnalyzeMs;

    /** Safe local bitmap QR decode helper for deterministic testing and file verification. */
    static String decodeQrBitmap(Bitmap bitmap) {
        return PureQrDecoder.decodeBitmap(bitmap);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SharedPreferences prefs = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
        if (!prefs.getBoolean("allow_capture_for_debug", false)) {
            getWindow().setFlags(
                    WindowManager.LayoutParams.FLAG_SECURE,
                    WindowManager.LayoutParams.FLAG_SECURE);
        }

        // Handle safe local cache-dir bitmap decode (internal/non-exported activity only).
        if (maybeHandleLocalBitmapDecode(getIntent())) {
            return;
        }

        buildScannerUi();
    }

    private boolean maybeHandleLocalBitmapDecode(Intent intent) {
        if (intent == null) return false;
        String fileName = intent.getStringExtra(EXTRA_DECODE_CACHE_FILE);
        if (fileName == null || fileName.trim().isEmpty()) return false;
        String cleanName = fileName.trim();
        if (cleanName.contains("/") || cleanName.contains("\\") || cleanName.contains("..")) {
            Log.w(TAG, "Rejected unsafe local QR image filename");
            setResult(RESULT_CANCELED);
            finish();
            return true;
        }
        try {
            File cacheDir = getCacheDir().getCanonicalFile();
            File target = new File(cacheDir, cleanName).getCanonicalFile();
            if (!target.getPath().startsWith(cacheDir.getPath() + File.separator)
                    || !target.isFile()) {
                Log.w(TAG, "Local QR image not found inside private cache directory");
                setResult(RESULT_CANCELED);
                finish();
                return true;
            }
            Bitmap bmp = BitmapFactory.decodeFile(target.getAbsolutePath());
            String decoded = bmp != null ? decodeQrBitmap(bmp) : null;
            if (bmp != null) bmp.recycle();
            if (decoded == null || decoded.isEmpty()) {
                Log.w(TAG, "PureQrDecoder found no valid QR symbol in local bitmap");
                setResult(RESULT_CANCELED);
                finish();
                return true;
            }
            Log.i(TAG, "PureQrDecoder decoded local QR payloadLen=" + decoded.length());
            deliverDecodedPayload(decoded);
            return true;
        } catch (IOException err) {
            Log.w(TAG, "Local QR decode failed err=" + err.getClass().getSimpleName());
            setResult(RESULT_CANCELED);
            finish();
            return true;
        }
    }

    private void buildScannerUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        previewView = new TextureView(this);
        root.addView(
                previewView,
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER_HORIZONTAL);
        overlay.setPadding(dp(20), dp(36), dp(20), dp(28));

        TextView title = new TextView(this);
        title.setText(R.string.qr_scanner_title);
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f);
        title.setGravity(Gravity.CENTER);
        overlay.addView(title);

        statusLabel = new TextView(this);
        statusLabel.setText(R.string.qr_scanner_hint);
        statusLabel.setTextColor(0xFFE5E9FF);
        statusLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        statusLabel.setGravity(Gravity.CENTER);
        statusLabel.setPadding(0, dp(8), 0, dp(12));
        overlay.addView(statusLabel);

        // Passive, zero-packet local VPN hint when Tailscale/WireGuard VPN is not active.
        if (!PrivateMeshValidator.isActiveVpnTransport(this)) {
            TextView vpnHint = new TextView(this);
            vpnHint.setText(R.string.mesh_vpn_hint);
            vpnHint.setTextColor(0xFF1B1F3B);
            vpnHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
            vpnHint.setGravity(Gravity.CENTER);
            GradientDrawable pill = new GradientDrawable();
            pill.setColor(0xFFFFE27A);
            pill.setCornerRadius(dp(10));
            vpnHint.setBackground(pill);
            vpnHint.setPadding(dp(12), dp(8), dp(12), dp(8));
            LinearLayout.LayoutParams hintLp =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.WRAP_CONTENT);
            hintLp.setMargins(0, 0, 0, dp(16));
            overlay.addView(vpnHint, hintLp);
        }

        // Centered QR finder reticle
        View spacerTop = new View(this);
        overlay.addView(spacerTop, new LinearLayout.LayoutParams(1, 0, 1f));

        View reticle = new View(this);
        GradientDrawable frame = new GradientDrawable();
        frame.setColor(Color.TRANSPARENT);
        frame.setStroke(dp(3), 0xFF59C8F5);
        frame.setCornerRadius(dp(16));
        reticle.setBackground(frame);
        overlay.addView(reticle, new LinearLayout.LayoutParams(dp(240), dp(240)));

        View spacerBottom = new View(this);
        overlay.addView(spacerBottom, new LinearLayout.LayoutParams(1, 0, 1f));

        Button cancelBtn = new Button(this);
        cancelBtn.setText(R.string.trust_no);
        cancelBtn.setAllCaps(false);
        cancelBtn.setOnClickListener(
                (View v) -> {
                    setResult(RESULT_CANCELED);
                    finish();
                });
        overlay.addView(
                cancelBtn,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(
                overlay,
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (previewView == null || delivered.get()) return;
        startCameraThread();
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.CAMERA}, REQ_CAMERA_PERM);
            return;
        }
        if (previewView.isAvailable()) {
            openBackCamera();
        } else {
            previewView.setSurfaceTextureListener(
                    new TextureView.SurfaceTextureListener() {
                        @Override
                        public void onSurfaceTextureAvailable(
                                SurfaceTexture surface, int width, int height) {
                            openBackCamera();
                        }

                        @Override
                        public void onSurfaceTextureSizeChanged(
                                SurfaceTexture surface, int width, int height) {}

                        @Override
                        public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
                            return true;
                        }

                        @Override
                        public void onSurfaceTextureUpdated(SurfaceTexture surface) {}
                    });
        }
    }

    @Override
    protected void onPause() {
        closeCamera();
        stopCameraThread();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA_PERM) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                if (previewView != null && previewView.isAvailable()) {
                    openBackCamera();
                }
            } else {
                if (statusLabel != null) {
                    statusLabel.setText(R.string.qr_scanner_no_camera);
                }
            }
        }
    }

    private void startCameraThread() {
        if (cameraThread != null) return;
        cameraThread = new HandlerThread("astra-qr-cam");
        cameraThread.start();
        cameraHandler = new Handler(cameraThread.getLooper());
    }

    private void stopCameraThread() {
        HandlerThread ht = cameraThread;
        cameraThread = null;
        cameraHandler = null;
        if (ht != null) {
            ht.quitSafely();
            try {
                ht.join(400L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void openBackCamera() {
        if (cameraDevice != null || delivered.get()) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        CameraManager mgr = getSystemService(CameraManager.class);
        if (mgr == null) return;
        try {
            String chosenId = null;
            for (String id : mgr.getCameraIdList()) {
                CameraCharacteristics chars = mgr.getCameraCharacteristics(id);
                Integer facing = chars.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    chosenId = id;
                    break;
                }
                if (chosenId == null) chosenId = id;
            }
            if (chosenId == null) {
                if (statusLabel != null) statusLabel.setText(R.string.qr_scanner_no_camera);
                return;
            }
            mgr.openCamera(
                    chosenId,
                    new CameraDevice.StateCallback() {
                        @Override
                        public void onOpened(CameraDevice camera) {
                            cameraDevice = camera;
                            startPreviewAndAnalyzer(camera);
                        }

                        @Override
                        public void onDisconnected(CameraDevice camera) {
                            camera.close();
                            if (cameraDevice == camera) cameraDevice = null;
                        }

                        @Override
                        public void onError(CameraDevice camera, int error) {
                            camera.close();
                            if (cameraDevice == camera) cameraDevice = null;
                            runOnUiThread(
                                    () -> {
                                        if (statusLabel != null) {
                                            statusLabel.setText(R.string.qr_scanner_no_camera);
                                        }
                                    });
                        }
                    },
                    cameraHandler);
        } catch (CameraAccessException | SecurityException err) {
            Log.w(TAG, "Camera2 open failed err=" + err.getClass().getSimpleName());
            if (statusLabel != null) statusLabel.setText(R.string.qr_scanner_no_camera);
        }
    }

    private void startPreviewAndAnalyzer(final CameraDevice camera) {
        if (previewView == null || cameraHandler == null) return;
        SurfaceTexture texture = previewView.getSurfaceTexture();
        if (texture == null) return;
        texture.setDefaultBufferSize(ANALYZE_WIDTH, ANALYZE_HEIGHT);
        previewSurface = new Surface(texture);
        imageReader =
                ImageReader.newInstance(
                        ANALYZE_WIDTH, ANALYZE_HEIGHT, ImageFormat.YUV_420_888, 2);
        imageReader.setOnImageAvailableListener(this::onCameraFrameAvailable, cameraHandler);

        try {
            final CaptureRequest.Builder reqBuilder =
                    camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            reqBuilder.addTarget(previewSurface);
            reqBuilder.addTarget(imageReader.getSurface());
            reqBuilder.set(
                    CaptureRequest.CONTROL_AF_MODE,
                    CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);

            List<OutputConfiguration> outputs =
                    Arrays.asList(
                            new OutputConfiguration(previewSurface),
                            new OutputConfiguration(imageReader.getSurface()));
            Executor handlerExec =
                    command -> {
                        Handler h = cameraHandler;
                        if (h != null) h.post(command);
                    };
            SessionConfiguration sessionConfig =
                    new SessionConfiguration(
                            SessionConfiguration.SESSION_REGULAR,
                            outputs,
                            handlerExec,
                            new CameraCaptureSession.StateCallback() {
                                @Override
                                public void onConfigured(CameraCaptureSession session) {
                                    if (cameraDevice == null || delivered.get()) {
                                        session.close();
                                        return;
                                    }
                                    captureSession = session;
                                    try {
                                        session.setRepeatingRequest(
                                                reqBuilder.build(), null, cameraHandler);
                                    } catch (CameraAccessException | IllegalStateException err) {
                                        Log.w(
                                                TAG,
                                                "Repeating preview failed err="
                                                        + err.getClass().getSimpleName());
                                    }
                                }

                                @Override
                                public void onConfigureFailed(CameraCaptureSession session) {
                                    Log.w(TAG, "Camera2 capture session configuration failed");
                                }
                            });
            camera.createCaptureSession(sessionConfig);
        } catch (CameraAccessException | IllegalStateException err) {
            Log.w(TAG, "Camera2 preview setup failed err=" + err.getClass().getSimpleName());
        }
    }

    private void onCameraFrameAvailable(ImageReader reader) {
        Image image = null;
        try {
            image = reader.acquireLatestImage();
            if (image == null || delivered.get()) return;
            long now = System.currentTimeMillis();
            if (now - lastAnalyzeMs < MIN_DECODE_INTERVAL_MS) return;
            lastAnalyzeMs = now;

            Image.Plane[] planes = image.getPlanes();
            if (planes == null || planes.length == 0) return;
            Image.Plane yPlane = planes[0];
            ByteBuffer buf = yPlane.getBuffer();
            if (buf == null) return;
            int width = image.getWidth();
            int height = image.getHeight();
            int rowStride = yPlane.getRowStride();
            int pixelStride = yPlane.getPixelStride();

            byte[] yBytes;
            int effectiveStride;
            if (pixelStride == 1) {
                yBytes = new byte[buf.remaining()];
                buf.get(yBytes);
                effectiveStride = rowStride;
            } else {
                yBytes = new byte[width * height];
                int limit = buf.limit();
                for (int r = 0; r < height; r++) {
                    int srcRow = r * rowStride;
                    int dstRow = r * width;
                    for (int c = 0; c < width; c++) {
                        int idx = srcRow + c * pixelStride;
                        if (idx < limit) yBytes[dstRow + c] = buf.get(idx);
                    }
                }
                effectiveStride = width;
            }

            String decoded = PureQrDecoder.decodeLuma(yBytes, width, height, effectiveStride);
            if (decoded != null && !decoded.isEmpty()) {
                Log.i(TAG, "Camera2 PureQrDecoder decoded QR payloadLen=" + decoded.length());
                deliverDecodedPayload(decoded);
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "Camera2 frame analyze skipped err=" + err.getClass().getSimpleName());
        } finally {
            if (image != null) image.close();
        }
    }

    private void deliverDecodedPayload(final String payload) {
        if (!delivered.compareAndSet(false, true)) return;
        runOnUiThread(
                () -> {
                    closeCamera();
                    if (getCallingActivity() != null) {
                        Intent res = new Intent();
                        res.putExtra(EXTRA_QR_PAYLOAD, payload);
                        setResult(RESULT_OK, res);
                        finish();
                        return;
                    }
                    // Direct internal invocation (non-exported activity): mint single-use nonce
                    // and hand payload to MainActivity for strict PrivateMeshValidator + confirm UI.
                    byte[] nonceBytes = new byte[24];
                    SECURE_RANDOM.nextBytes(nonceBytes);
                    String nonce = Base64.encodeToString(nonceBytes, Base64.URL_SAFE | Base64.NO_WRAP);
                    SharedPreferences prefs =
                            getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
                    prefs.edit()
                            .putString(KEY_PENDING_QR_NONCE, nonce)
                            .putLong(
                                    KEY_PENDING_QR_EXPIRES_AT,
                                    System.currentTimeMillis() + QR_NONCE_TTL_MS)
                            .commit();
                    Intent fwd = new Intent(this, MainActivity.class);
                    fwd.setAction(MainActivity.ACTION_QR_PAIR_RESULT);
                    fwd.putExtra(EXTRA_QR_PAYLOAD, payload);
                    fwd.putExtra(EXTRA_QR_NONCE, nonce);
                    fwd.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                    startActivity(fwd);
                    finish();
                });
    }

    private void closeCamera() {
        CameraCaptureSession session = captureSession;
        captureSession = null;
        if (session != null) {
            try {
                session.close();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
        CameraDevice dev = cameraDevice;
        cameraDevice = null;
        if (dev != null) {
            try {
                dev.close();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
        ImageReader reader = imageReader;
        imageReader = null;
        if (reader != null) {
            try {
                reader.close();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
        Surface surface = previewSurface;
        previewSurface = null;
        if (surface != null) {
            try {
                surface.release();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
    }

    private int dp(int value) {
        return Math.round(
                TypedValue.applyDimension(
                        TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }
}
