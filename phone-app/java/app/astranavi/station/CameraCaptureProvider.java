package app.astranavi.station;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Zero-dependency private ContentProvider for single-use full-resolution camera capture via
 * {@link android.provider.MediaStore#EXTRA_OUTPUT}. Only exposes randomly named JPEG temp files
 * inside app cache directory {@code camera_capture/} to the granted system camera intent.
 */
public final class CameraCaptureProvider extends ContentProvider {
    static final String AUTHORITY = "app.astranavi.station.camera.provider";
    private static final String CAPTURE_DIR = "camera_capture";
    private static final String MIME_JPEG = "image/jpeg";
    private static final long STALE_FILE_MS = 15L * 60L * 1000L;
    private static final Pattern SAFE_NAME = Pattern.compile("^capture-[0-9a-f]{32}\\.jpg$");
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private static final int[] JPEG_QUALITIES = {88, 80, 72, 60, 48};

    static final class CaptureTarget {
        final File file;
        final Uri uri;

        CaptureTarget(File file, Uri uri) {
            this.file = file;
            this.uri = uri;
        }
    }

    static CaptureTarget createTempTarget(Context context) {
        if (context == null) return null;
        File dir = captureDir(context);
        if (!dir.exists() && !dir.mkdirs()) {
            return null;
        }
        cleanupStale(dir);
        byte[] bytes = new byte[16];
        SECURE_RANDOM.nextBytes(bytes);
        StringBuilder hex = new StringBuilder(32);
        for (byte b : bytes) {
            hex.append(String.format(Locale.ROOT, "%02x", b));
        }
        String name = "capture-" + hex + ".jpg";
        File file = new File(dir, name);
        Uri uri = Uri.parse("content://" + AUTHORITY + "/" + name);
        return new CaptureTarget(file, uri);
    }

    static void deleteQuietly(File file) {
        if (file == null) return;
        try {
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        } catch (SecurityException ignored) {
            // Best-effort cleanup of temp cache capture file.
        }
    }

    static byte[] decodeAndCompressForUpload(File file, int maxEdgePx, int maxBytes) {
        if (file == null || !file.isFile() || file.length() <= 0 || maxEdgePx <= 0) {
            return null;
        }
        String path = file.getAbsolutePath();
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null;
        }

        int sample = 1;
        int longest = Math.max(bounds.outWidth, bounds.outHeight);
        while (longest / sample > maxEdgePx * 2) {
            sample *= 2;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        Bitmap raw = BitmapFactory.decodeFile(path, opts);
        if (raw == null) {
            return null;
        }

        Bitmap oriented = null;
        try {
            Matrix matrix = exifOrientationMatrix(path);
            int width = raw.getWidth();
            int height = raw.getHeight();
            int curLongest = Math.max(width, height);
            if (curLongest > maxEdgePx) {
                float scale = (float) maxEdgePx / (float) curLongest;
                matrix.postScale(scale, scale);
            }
            if (!matrix.isIdentity()) {
                oriented = Bitmap.createBitmap(raw, 0, 0, width, height, matrix, true);
            } else {
                oriented = raw;
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            for (int quality : JPEG_QUALITIES) {
                baos.reset();
                oriented.compress(Bitmap.CompressFormat.JPEG, quality, baos);
                if (baos.size() <= maxBytes) {
                    return baos.toByteArray();
                }
            }
            return baos.toByteArray();
        } catch (OutOfMemoryError err) {
            return null;
        } finally {
            if (oriented != null && oriented != raw) {
                oriented.recycle();
            }
            raw.recycle();
        }
    }

    private static Matrix exifOrientationMatrix(String path) {
        Matrix matrix = new Matrix();
        try {
            ExifInterface exif = new ExifInterface(path);
            int orientation =
                    exif.getAttributeInt(
                            ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            switch (orientation) {
                case ExifInterface.ORIENTATION_ROTATE_90:
                    matrix.postRotate(90f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_180:
                    matrix.postRotate(180f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_270:
                    matrix.postRotate(270f);
                    break;
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                    matrix.postScale(1f, -1f);
                    break;
                case ExifInterface.ORIENTATION_TRANSPOSE:
                    matrix.postRotate(90f);
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_TRANSVERSE:
                    matrix.postRotate(270f);
                    matrix.postScale(-1f, 1f);
                    break;
                default:
                    break;
            }
        } catch (IOException ignored) {
            // Proceed without orientation transform if EXIF cannot be read.
        }
        return matrix;
    }

    private static File captureDir(Context context) {
        return new File(context.getCacheDir(), CAPTURE_DIR);
    }

    private static void cleanupStale(File dir) {
        File[] children = dir.listFiles();
        if (children == null) return;
        long cutoff = System.currentTimeMillis() - STALE_FILE_MS;
        for (File child : children) {
            if (child.isFile() && child.lastModified() < cutoff) {
                deleteQuietly(child);
            }
        }
    }

    private File resolveSafeFile(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null || uri == null || !AUTHORITY.equals(uri.getAuthority())) {
            throw new FileNotFoundException("Invalid capture URI.");
        }
        String segment = uri.getLastPathSegment();
        if (segment == null
                || uri.getPathSegments() == null
                || uri.getPathSegments().size() != 1
                || !SAFE_NAME.matcher(segment).matches()) {
            throw new FileNotFoundException("Disallowed capture filename.");
        }
        try {
            File dir = captureDir(context);
            if (!dir.exists() && !dir.mkdirs()) {
                throw new FileNotFoundException("Capture directory unavailable.");
            }
            File canonicalDir = dir.getCanonicalFile();
            File target = new File(canonicalDir, segment).getCanonicalFile();
            String prefix = canonicalDir.getPath() + File.separator;
            if (!target.getPath().startsWith(prefix)) {
                throw new SecurityException("Capture path escape blocked.");
            }
            return target;
        } catch (IOException err) {
            throw new FileNotFoundException("Could not resolve capture file.");
        }
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode == null
                || (!"r".equals(mode)
                        && !"w".equals(mode)
                        && !"rw".equals(mode)
                        && !"wt".equals(mode)
                        && !"rwt".equals(mode))) {
            throw new FileNotFoundException("Unsupported capture file mode.");
        }
        File target = resolveSafeFile(uri);
        return ParcelFileDescriptor.open(target, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public String getType(Uri uri) {
        return MIME_JPEG;
    }

    @Override
    public Cursor query(
            Uri uri,
            String[] projection,
            String selection,
            String[] selectionArgs,
            String sortOrder) {
        String[] cols =
                projection != null && projection.length > 0
                        ? projection
                        : new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        try {
            File target = resolveSafeFile(uri);
            Object[] row = new Object[cols.length];
            for (int i = 0; i < cols.length; i++) {
                if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) {
                    row[i] = target.getName();
                } else if (OpenableColumns.SIZE.equals(cols[i])) {
                    row[i] = target.exists() ? target.length() : 0L;
                }
            }
            cursor.addRow(row);
        } catch (FileNotFoundException | SecurityException ignored) {
            // Return empty cursor on invalid URI.
        }
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        try {
            File target = resolveSafeFile(uri);
            return target.exists() && target.delete() ? 1 : 0;
        } catch (FileNotFoundException | SecurityException ignored) {
            return 0;
        }
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
