package app.astranavi.station;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Paint;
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
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.Log;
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
    /** The person would rather type what the code says. */
    static final int RESULT_TYPE = RESULT_FIRST_USER;
    /** Set when the code is for a PC outside the home network, which a VPN has to reach. */
    static final String EXTRA_AWAY = "app.astranavi.station.QR_AWAY";
    private static final int PLATE = 0xC20C1424;
    private static final int SOFT_WHITE = 0xFFDCE6F2;
    private static final int CORNER = 0xFF7CC4F0;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private TextureView previewView;
    private TextView statusLabel;
    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private CaptureRequest.Builder previewRequest;
    private Button torchButton;
    private boolean torchOn;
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

    /**
     * The camera fills the display, whatever the phone's mode, with a frame to aim with. All words
     * and buttons sit on dark plates of their own, so they can be read over any picture.
     */
    @SuppressWarnings("deprecation")
    private void buildScannerUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.setFilterTouchesWhenObscured(true);
        previewView = new TextureView(this);
        previewView.addOnLayoutChangeListener(
                (view, l, t, r, b, ol, ot, or, ob) -> fillWithoutStretching(r - l, b - t));
        root.addView(previewView, everywhere());

        LinearLayout overlay = Ui.column(this);
        overlay.setGravity(Gravity.CENTER_HORIZONTAL);
        overlay.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 16));
        LinearLayout top = Ui.column(this);
        top.setBackground(plate());
        top.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 14));
        TextView title = Ui.title(this, getString(R.string.qr_scanner_title));
        title.setTextColor(Color.WHITE);
        top.addView(title);
        statusLabel = Ui.live(Ui.small(this, getString(R.string.qr_scanner_hint)));
        statusLabel.setTextColor(SOFT_WHITE);
        Ui.add(top, statusLabel, 4f);
        // Whether a private network is on is read off this phone; nothing is sent to find out.
        if (getIntent().getBooleanExtra(EXTRA_AWAY, false)
                && !PrivateMeshValidator.isActiveVpnTransport(this)) {
            Ui.add(top, Ui.notice(this, Ui.Tone.WARN, getString(R.string.mesh_vpn_hint)), 12f);
        }
        overlay.addView(top, Ui.wide());

        FrameLayout middle = new FrameLayout(this);
        middle.addView(
                new Finder(this),
                new FrameLayout.LayoutParams(Ui.dp(this, 248), Ui.dp(this, 248), Gravity.CENTER));
        overlay.addView(
                middle, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        torchButton =
                Ui.button(this, R.string.qr_torch_on, Ui.Level.TEXT, view -> torch(!torchOn));
        torchButton.setBackground(plate());
        torchButton.setTextColor(Color.WHITE);
        torchButton.setVisibility(View.GONE);
        overlay.addView(
                torchButton,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        Button typed =
                Ui.button(this, R.string.qr_type_instead, Ui.Level.TEXT, view -> leave(RESULT_TYPE));
        typed.setBackground(plate());
        typed.setTextColor(Color.WHITE);
        Button cancel =
                Ui.button(this, R.string.cancel, Ui.Level.TEXT, view -> leave(RESULT_CANCELED));
        cancel.setBackground(plate());
        cancel.setTextColor(Color.WHITE);
        Ui.add(overlay, Ui.pair(this, cancel, typed), 12f);
        root.addView(overlay, everywhere());
        overlay.setOnApplyWindowInsetsListener(
                (view, insets) -> {
                    int side = Ui.dp(this, 16);
                    int left = insets.getSystemWindowInsetLeft();
                    int above = insets.getSystemWindowInsetTop();
                    int right = insets.getSystemWindowInsetRight();
                    int below = insets.getSystemWindowInsetBottom();
                    view.setPadding(side + left, side + above, side + right, side + below);
                    return insets;
                });
        setContentView(root);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) getWindow().setDecorFitsSystemWindows(false);
        Ui.barSigns(getWindow(), false);
    }

    private static FrameLayout.LayoutParams everywhere() {
        return new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    /** The picture is 3:4 and is stretched over the view: this scales it back and lets it run over. */
    private void fillWithoutStretching(int width, int height) {
        if (width <= 0 || height <= 0) return;
        float shape = (float) ANALYZE_HEIGHT / ANALYZE_WIDTH;
        Matrix fill = new Matrix();
        fill.setScale(
                Math.max(1f, height * shape / width),
                Math.max(1f, width / shape / height),
                width / 2f,
                height / 2f);
        previewView.setTransform(fill);
    }

    private GradientDrawable plate() {
        GradientDrawable plate = new GradientDrawable();
        plate.setColor(PLATE);
        plate.setCornerRadius(Ui.dp(this, 16));
        return plate;
    }

    private void leave(int how) {
        setResult(how);
        finish();
    }

    private void torch(boolean on) {
        CaptureRequest.Builder request = previewRequest;
        CameraCaptureSession session = captureSession;
        if (request == null || session == null) return;
        try {
            request.set(
                    CaptureRequest.FLASH_MODE,
                    on ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
            session.setRepeatingRequest(request.build(), null, cameraHandler);
            torchOn = on;
            torchButton.setText(on ? R.string.qr_torch_off : R.string.qr_torch_on);
        } catch (CameraAccessException | IllegalStateException err) {
            Log.w(TAG, "Torch failed err=" + err.getClass().getSimpleName());
        }
    }

    /** Four corners to hold the code between. */
    private static final class Finder extends View {
        private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);

        Finder(Context context) {
            super(context);
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeCap(Paint.Cap.ROUND);
            line.setStrokeWidth(Ui.dp(context, 4));
            line.setColor(CORNER);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float in = line.getStrokeWidth();
            float round = getWidth() * 0.2f;
            float arm = getWidth() * 0.1f;
            for (int i = 0; i < 4; i++) {
                canvas.save();
                canvas.rotate(90f * i, getWidth() / 2f, getHeight() / 2f);
                canvas.drawArc(in, in, in + round, in + round, 180f, 90f, false, line);
                canvas.drawLine(in, in + round / 2f, in, in + round / 2f + arm, line);
                canvas.drawLine(in + round / 2f, in, in + round / 2f + arm, in, line);
                canvas.restore();
            }
        }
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
            Boolean light =
                    mgr.getCameraCharacteristics(chosenId)
                            .get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            torchButton.setVisibility(Boolean.TRUE.equals(light) ? View.VISIBLE : View.GONE);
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
                                    previewRequest = reqBuilder;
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
        previewRequest = null;
        torchOn = false;
        if (torchButton != null) torchButton.setText(R.string.qr_torch_on);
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

}
