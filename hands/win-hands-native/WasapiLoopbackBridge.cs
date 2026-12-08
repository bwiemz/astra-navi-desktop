using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace AstraNavi.WinHands;

internal sealed record WasapiCaptureOptions(
    int SampleRateHz,
    int Channels,
    string Format,
    uint? ExcludePid,
    uint? TargetPid,
    int? DurationMs,
    bool ShowHelp)
{
    public const int MinSampleRateHz = 8_000;
    public const int MaxSampleRateHz = 48_000;
    public const int DefaultSampleRateHz = 16_000;
    public const int MinChannels = 1;
    public const int MaxChannels = 2;
    public const int DefaultChannels = 1;
    public const string DefaultFormat = "f32le";
    public const int MaxDurationMs = 600_000;

    public bool IsFloat => string.Equals(Format, "f32le", StringComparison.Ordinal);
    public int BitsPerSample => IsFloat ? 32 : 16;
    public int BytesPerSample => IsFloat ? 4 : 2;
    public int BlockAlign => Channels * BytesPerSample;
}

internal static class WasapiCaptureCli
{
    public const string UsageText =
        "Usage: win-hands wasapi-capture [--exclude-pid <pid> | --target-pid <pid>] [--rate 8000..48000] [--channels 1|2] [--format f32le|s16le] [--duration-ms <ms>] [--help]";

    public static bool TryParse(string[] args, out WasapiCaptureOptions? options, out string? error)
    {
        options = null;
        error = null;

        int rate = WasapiCaptureOptions.DefaultSampleRateHz;
        int channels = WasapiCaptureOptions.DefaultChannels;
        string format = WasapiCaptureOptions.DefaultFormat;
        uint? excludePid = null;
        uint? targetPid = null;
        int? durationMs = null;
        bool showHelp = false;

        int idx = 0;
        while (idx < args.Length)
        {
            string raw = args[idx];
            if (raw is "--help" or "-h" or "/?")
            {
                showHelp = true;
                idx++;
                continue;
            }

            string flag;
            string? inlineValue;
            int eqIdx = raw.IndexOf('=');
            if (eqIdx >= 0)
            {
                flag = raw[..eqIdx];
                inlineValue = raw[(eqIdx + 1)..];
            }
            else
            {
                flag = raw;
                inlineValue = null;
            }

            bool TryReadValue(out string val)
            {
                if (inlineValue is not null)
                {
                    if (inlineValue.Length == 0)
                    {
                        val = "";
                        return false;
                    }
                    idx++;
                    val = inlineValue;
                    return true;
                }
                if (idx + 1 >= args.Length)
                {
                    val = "";
                    return false;
                }
                val = args[idx + 1];
                idx += 2;
                return true;
            }

            switch (flag)
            {
                case "--exclude-pid":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --exclude-pid.";
                        return false;
                    }
                    if (!TryParsePositivePid(val, out uint pid))
                    {
                        error = $"Invalid --exclude-pid value '{val}': expected a positive integer PID.";
                        return false;
                    }
                    excludePid = pid;
                    break;
                }
                case "--target-pid":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --target-pid.";
                        return false;
                    }
                    if (!TryParsePositivePid(val, out uint pid))
                    {
                        error = $"Invalid --target-pid value '{val}': expected a positive integer PID.";
                        return false;
                    }
                    targetPid = pid;
                    break;
                }
                case "--rate":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --rate.";
                        return false;
                    }
                    if (!int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsedRate)
                        || parsedRate < WasapiCaptureOptions.MinSampleRateHz
                        || parsedRate > WasapiCaptureOptions.MaxSampleRateHz)
                    {
                        error = $"Invalid --rate value '{val}': must be between {WasapiCaptureOptions.MinSampleRateHz} and {WasapiCaptureOptions.MaxSampleRateHz} Hz.";
                        return false;
                    }
                    rate = parsedRate;
                    break;
                }
                case "--channels":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --channels.";
                        return false;
                    }
                    if (!int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsedCh)
                        || parsedCh < WasapiCaptureOptions.MinChannels
                        || parsedCh > WasapiCaptureOptions.MaxChannels)
                    {
                        error = $"Invalid --channels value '{val}': must be {WasapiCaptureOptions.MinChannels} or {WasapiCaptureOptions.MaxChannels}.";
                        return false;
                    }
                    channels = parsedCh;
                    break;
                }
                case "--format":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --format.";
                        return false;
                    }
                    string norm = val.Trim().ToLowerInvariant();
                    if (norm is not ("s16le" or "f32le"))
                    {
                        error = $"Invalid --format value '{val}': expected 's16le' or 'f32le'.";
                        return false;
                    }
                    format = norm;
                    break;
                }
                case "--duration-ms":
                {
                    if (!TryReadValue(out string val))
                    {
                        error = "Missing value for --duration-ms.";
                        return false;
                    }
                    if (!int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsedDur)
                        || parsedDur < 1
                        || parsedDur > WasapiCaptureOptions.MaxDurationMs)
                    {
                        error = $"Invalid --duration-ms value '{val}': must be between 1 and {WasapiCaptureOptions.MaxDurationMs}.";
                        return false;
                    }
                    durationMs = parsedDur;
                    break;
                }
                default:
                    error = $"Unknown wasapi-capture argument: '{raw}'.";
                    return false;
            }
        }

        if (!showHelp && excludePid.HasValue && targetPid.HasValue)
        {
            error = "Cannot specify both --exclude-pid and --target-pid at the same time.";
            return false;
        }

        options = new WasapiCaptureOptions(rate, channels, format, excludePid, targetPid, durationMs, showHelp);
        return true;
    }

    private static bool TryParsePositivePid(string raw, out uint pid)
    {
        pid = 0;
        if (!int.TryParse(raw.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int signed)
            || signed <= 0)
        {
            return false;
        }
        pid = unchecked((uint)signed);
        return true;
    }

    public static int Run(string[] args)
    {
        if (!TryParse(args, out WasapiCaptureOptions? opts, out string? error) || opts is null)
        {
            Console.Error.WriteLine(error ?? "Invalid wasapi-capture arguments.");
            Console.Error.WriteLine(UsageText);
            return 2;
        }

        if (opts.ShowHelp)
        {
            Console.Out.WriteLine(UsageText);
            return 0;
        }

        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("WASAPI process loopback capture requires Windows.");
            return 1;
        }

        return Win32Bridge.RunWasapiProcessLoopbackCapture(opts);
    }

    /// <summary>
    /// Converts interleaved PCM (float32 or int16 little-endian) to the requested target rate,
    /// channel count, and sample encoding (`f32le` or `s16le`). Used when WASAPI initializes at
    /// a device fallback format different from the requested output format.
    /// </summary>
    public static byte[] ConvertInterleavedPcm(
        ReadOnlySpan<byte> srcBytes,
        int srcRate,
        int srcChannels,
        int srcBitsPerSample,
        bool srcIsFloat,
        WasapiCaptureOptions target)
    {
        if (srcBytes.Length == 0 || srcRate <= 0 || srcChannels <= 0)
        {
            return Array.Empty<byte>();
        }

        int srcBytesPerSample = srcBitsPerSample / 8;
        if (srcBytesPerSample is not (2 or 4))
        {
            return Array.Empty<byte>();
        }
        int srcBlockAlign = srcChannels * srcBytesPerSample;
        int srcFrames = srcBytes.Length / srcBlockAlign;
        if (srcFrames <= 0)
        {
            return Array.Empty<byte>();
        }

        // Fast path: source format already matches target exactly.
        if (srcRate == target.SampleRateHz
            && srcChannels == target.Channels
            && srcBitsPerSample == target.BitsPerSample
            && srcIsFloat == target.IsFloat)
        {
            return srcBytes[..(srcFrames * srcBlockAlign)].ToArray();
        }

        // Decode source into interleaved float32 samples in [-1, 1].
        float[] decoded = new float[srcFrames * srcChannels];
        if (srcIsFloat && srcBytesPerSample == 4)
        {
            for (int i = 0; i < decoded.Length; i++)
            {
                float s = BinaryPrimitives.ReadSingleLittleEndian(srcBytes.Slice(i * 4, 4));
                decoded[i] = ClampUnit(s);
            }
        }
        else if (!srcIsFloat && srcBytesPerSample == 2)
        {
            for (int i = 0; i < decoded.Length; i++)
            {
                short s = BinaryPrimitives.ReadInt16LittleEndian(srcBytes.Slice(i * 2, 2));
                decoded[i] = ClampUnit(s / 32_768.0f);
            }
        }
        else if (!srcIsFloat && srcBytesPerSample == 4)
        {
            for (int i = 0; i < decoded.Length; i++)
            {
                int s = BinaryPrimitives.ReadInt32LittleEndian(srcBytes.Slice(i * 4, 4));
                decoded[i] = ClampUnit(s / 2_147_483_648.0f);
            }
        }
        else
        {
            return Array.Empty<byte>();
        }

        // Adapt channel count.
        float[] chAdapted;
        if (srcChannels == target.Channels)
        {
            chAdapted = decoded;
        }
        else if (target.Channels == 1)
        {
            chAdapted = new float[srcFrames];
            float inv = 1.0f / srcChannels;
            for (int f = 0; f < srcFrames; f++)
            {
                int baseIdx = f * srcChannels;
                float sum = 0.0f;
                for (int c = 0; c < srcChannels; c++)
                {
                    sum += decoded[baseIdx + c];
                }
                chAdapted[f] = ClampUnit(sum * inv);
            }
        }
        else
        {
            chAdapted = new float[srcFrames * target.Channels];
            for (int f = 0; f < srcFrames; f++)
            {
                int srcBase = f * srcChannels;
                int dstBase = f * target.Channels;
                for (int c = 0; c < target.Channels; c++)
                {
                    int srcCol = Math.Min(c, srcChannels - 1);
                    chAdapted[dstBase + c] = decoded[srcBase + srcCol];
                }
            }
        }

        // Linear resample when sample rate differs.
        float[] resampled;
        int outFrames;
        if (srcRate == target.SampleRateHz)
        {
            resampled = chAdapted;
            outFrames = srcFrames;
        }
        else
        {
            double ratio = (double)srcRate / target.SampleRateHz;
            outFrames = Math.Max(1, (int)Math.Floor(srcFrames / ratio));
            resampled = new float[outFrames * target.Channels];
            for (int o = 0; o < outFrames; o++)
            {
                double srcPos = o * ratio;
                int i0 = Math.Min(srcFrames - 1, (int)srcPos);
                int i1 = Math.Min(srcFrames - 1, i0 + 1);
                float frac = (float)(srcPos - i0);
                int base0 = i0 * target.Channels;
                int base1 = i1 * target.Channels;
                int dstBase = o * target.Channels;
                for (int c = 0; c < target.Channels; c++)
                {
                    float s0 = chAdapted[base0 + c];
                    float s1 = chAdapted[base1 + c];
                    resampled[dstBase + c] = ClampUnit(s0 + ((s1 - s0) * frac));
                }
            }
        }

        // Encode into target f32le or s16le.
        byte[] output = new byte[outFrames * target.BlockAlign];
        if (target.IsFloat)
        {
            for (int i = 0; i < resampled.Length; i++)
            {
                BinaryPrimitives.WriteSingleLittleEndian(output.AsSpan(i * 4, 4), ClampUnit(resampled[i]));
            }
        }
        else
        {
            for (int i = 0; i < resampled.Length; i++)
            {
                short sample = FloatToInt16(resampled[i]);
                BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(i * 2, 2), sample);
            }
        }
        return output;
    }

    private static float ClampUnit(float sample)
    {
        if (!float.IsFinite(sample)) return 0.0f;
        if (sample >= 1.0f) return 1.0f;
        if (sample <= -1.0f) return -1.0f;
        return sample;
    }

    private static short FloatToInt16(float sample)
    {
        float clamped = ClampUnit(sample);
        if (clamped <= -1.0f) return short.MinValue;
        if (clamped >= 1.0f) return short.MaxValue;
        float scaled = MathF.Round(clamped * 32_767.0f);
        if (scaled >= short.MaxValue) return short.MaxValue;
        if (scaled <= short.MinValue) return short.MinValue;
        return (short)scaled;
    }
}

[SupportedOSPlatform("windows")]
internal static partial class Win32Bridge
{
    // Windows SDK mmdeviceapi.h / audioclientactivationparams.h / audioclient.h constants
    private const string VirtualAudioDeviceProcessLoopback = "VAD\\Process_Loopback";
    private const int AudioClientActivationTypeProcessLoopback = 1;
    private const int ProcessLoopbackModeIncludeTargetProcessTree = 0;
    private const int ProcessLoopbackModeExcludeTargetProcessTree = 1;
    private const ushort PropVariantTypeBlob = 65; // VT_BLOB

    private const uint AudioClientStreamFlagsEventCallback = 0x00040000;
    private const uint AudioClientStreamFlagsAutoConvertPcm = 0x80000000;
    private const uint AudioClientStreamFlagsSrcDefaultQuality = 0x08000000;

    private const ushort WaveFormatTagPcm = 1;
    private const ushort WaveFormatTagIeeeFloat = 3;
    private const ushort WaveFormatTagExtensible = 0xFFFE;

    private const int StdInputHandle = -10;
    private const uint FileTypePipe = 3;
    private const uint WaitObject0 = 0x00000000;
    private const int HrAudclntDeviceInvalidated = unchecked((int)0x88890004);
    private const int HrENoInterface = unchecked((int)0x80004002);
    private const int HrENotImpl = unchecked((int)0x80004001);
    private const int HrEInvalidArg = unchecked((int)0x80070057);
    private const int HrErrorNotFound = unchecked((int)0x80070490);

    // IUnknown = {00000000-0000-0000-C000-000000000046}
    private static readonly Guid IidIUnknown = new("00000000-0000-0000-c000-000000000046");
    // IActivateAudioInterfaceCompletionHandler = {41D949AB-9862-444A-80F6-C261334DA5EB}
    private static readonly Guid IidActivateAudioInterfaceCompletionHandler = new("41d949ab-9862-444a-80f6-c261334da5eb");
    // IAgileObject = {94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90}
    private static readonly Guid IidAgileObject = new("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90");
    // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {00000003-0000-0010-8000-00aa00389b71}
    private static readonly Guid KsDataFormatSubtypeIeeeFloat = new("00000003-0000-0010-8000-00aa00389b71");

    [StructLayout(LayoutKind.Sequential)]
    private struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
    {
        public uint TargetProcessId;
        public int ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public int ActivationType;
        public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPVARIANT_BLOB_DATA
    {
        public uint cbSize;
        public IntPtr pBlobData;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPVARIANT_BLOB
    {
        public ushort vt;
        public ushort wReserved1;
        public ushort wReserved2;
        public ushort wReserved3;
        public PROPVARIANT_BLOB_DATA blob;
    }

    // NativeAOT-safe COM vtable delegates for ActivateAudioInterfaceAsync & IAudioClient::SetEventHandle
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ComQueryInterfaceRawDelegate(IntPtr self, IntPtr riidPtr, IntPtr ppvObjectPtr);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint ComAddRefRawDelegate(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint ComReleaseRawDelegate(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ActivateCompletedRawDelegate(IntPtr self, IntPtr activateOperation);

    // IActivateAudioInterfaceAsyncOperation::GetActivateResult -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetActivateResultDelegate(
        IntPtr self,
        out int activateResult,
        out IntPtr activatedInterface);

    // IAudioClient::SetEventHandle -> slot 13
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioClientSetEventHandleDelegate(IntPtr self, IntPtr eventHandle);

    [DllImport("mmdevapi.dll", ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(
        IntPtr deviceInterfacePath,
        in Guid riid,
        IntPtr activationParams,
        IntPtr completionHandler,
        out IntPtr activationOperation);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateEventW(
        IntPtr lpEventAttributes,
        int bManualReset,
        int bInitialState,
        IntPtr lpName);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern int SetEvent(IntPtr hEvent);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint WaitForMultipleObjects(
        uint nCount,
        IntPtr lpHandles,
        int bWaitAll,
        uint dwMilliseconds);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern int CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern uint GetFileType(IntPtr hFile);

    /// <summary>
    /// Zero-unsafe, NativeAOT-safe agile COM completion handler implementing
    /// <c>IUnknown</c>, <c>IActivateAudioInterfaceCompletionHandler</c>, and <c>IAgileObject</c>
    /// via a pinned manual vtable so <c>ActivateAudioInterfaceAsync</c> can invoke
    /// <c>ActivateCompleted</c> from any MTA thread without dynamic COM reflection.
    /// </summary>
    private sealed class AgileAudioActivationHandler : IDisposable
    {
        // Keep delegates strongly rooted for the lifetime of the unmanaged vtable.
        private readonly ComQueryInterfaceRawDelegate _qiDelegate;
        private readonly ComAddRefRawDelegate _addRefDelegate;
        private readonly ComReleaseRawDelegate _releaseDelegate;
        private readonly ActivateCompletedRawDelegate _completedDelegate;

        private IntPtr _vtablePtr;
        private IntPtr _comObjPtr;
        private int _refCount = 1;
        private int _disposed;

        public ManualResetEventSlim CompletedEvent { get; } = new(initialState: false);
        public int ActivateHResult { get; private set; } = unchecked((int)0x80004005); // E_FAIL
        public IntPtr AudioClientPtr { get; private set; } = IntPtr.Zero;
        public IntPtr ComPtr => _comObjPtr;

        public AgileAudioActivationHandler()
        {
            _qiDelegate = OnQueryInterface;
            _addRefDelegate = OnAddRef;
            _releaseDelegate = OnRelease;
            _completedDelegate = OnActivateCompleted;

            _vtablePtr = Marshal.AllocHGlobal(4 * IntPtr.Size);
            Marshal.WriteIntPtr(_vtablePtr, 0 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_qiDelegate));
            Marshal.WriteIntPtr(_vtablePtr, 1 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_addRefDelegate));
            Marshal.WriteIntPtr(_vtablePtr, 2 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_releaseDelegate));
            Marshal.WriteIntPtr(_vtablePtr, 3 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_completedDelegate));

            _comObjPtr = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(_comObjPtr, 0, _vtablePtr);
        }

        private int OnQueryInterface(IntPtr self, IntPtr riidPtr, IntPtr ppvObjectPtr)
        {
            if (ppvObjectPtr == IntPtr.Zero) return HrEInvalidArg;
            if (riidPtr == IntPtr.Zero)
            {
                Marshal.WriteIntPtr(ppvObjectPtr, IntPtr.Zero);
                return HrEInvalidArg;
            }

            byte[] guidBytes = new byte[16];
            Marshal.Copy(riidPtr, guidBytes, 0, 16);
            var riid = new Guid(guidBytes);

            if (riid == IidIUnknown
                || riid == IidActivateAudioInterfaceCompletionHandler
                || riid == IidAgileObject)
            {
                Interlocked.Increment(ref _refCount);
                Marshal.WriteIntPtr(ppvObjectPtr, self);
                return 0; // S_OK
            }

            Marshal.WriteIntPtr(ppvObjectPtr, IntPtr.Zero);
            return HrENoInterface;
        }

        private uint OnAddRef(IntPtr self)
        {
            return unchecked((uint)Interlocked.Increment(ref _refCount));
        }

        private uint OnRelease(IntPtr self)
        {
            int next = Interlocked.Decrement(ref _refCount);
            return next <= 0 ? 0u : unchecked((uint)next);
        }

        private int OnActivateCompleted(IntPtr self, IntPtr activateOperation)
        {
            IntPtr activatedUnk = IntPtr.Zero;
            try
            {
                if (activateOperation == IntPtr.Zero)
                {
                    ActivateHResult = HrEInvalidArg;
                    return 0;
                }

                var getResult = GetComMethod<GetActivateResultDelegate>(activateOperation, 3);
                int opHr = getResult(activateOperation, out int innerHr, out activatedUnk);
                if (opHr < 0)
                {
                    ActivateHResult = opHr;
                    return 0;
                }
                ActivateHResult = innerHr;
                if (innerHr >= 0 && activatedUnk != IntPtr.Zero)
                {
                    var qi = GetComMethod<ComQueryInterfaceDelegate>(activatedUnk, 0);
                    int qiHr = qi(activatedUnk, in IidAudioClient, out IntPtr clientPtr);
                    if (qiHr >= 0 && clientPtr != IntPtr.Zero)
                    {
                        AudioClientPtr = clientPtr;
                    }
                    else
                    {
                        ActivateHResult = qiHr < 0 ? qiHr : HrENoInterface;
                    }
                }
            }
            catch
            {
                ActivateHResult = unchecked((int)0x80004005);
            }
            finally
            {
                ReleaseComObject(activatedUnk);
                try
                {
                    CompletedEvent.Set();
                }
                catch
                {
                    // Event already disposed on timeout/teardown.
                }
            }
            return 0; // S_OK
        }

        public IntPtr DetachAudioClient()
        {
            IntPtr ptr = AudioClientPtr;
            AudioClientPtr = IntPtr.Zero;
            return ptr;
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

            ReleaseComObject(AudioClientPtr);
            AudioClientPtr = IntPtr.Zero;

            // Release our own caller reference, then allow WASAPI callback thread to unwind.
            _ = Interlocked.Decrement(ref _refCount);
            for (int i = 0; i < 40 && Volatile.Read(ref _refCount) > 0; i++)
            {
                Thread.Sleep(5);
            }

            if (Volatile.Read(ref _refCount) <= 0)
            {
                FreeIfAllocated(_comObjPtr);
                FreeIfAllocated(_vtablePtr);
                _comObjPtr = IntPtr.Zero;
                _vtablePtr = IntPtr.Zero;
            }

            CompletedEvent.Dispose();
            GC.KeepAlive(_qiDelegate);
            GC.KeepAlive(_addRefDelegate);
            GC.KeepAlive(_releaseDelegate);
            GC.KeepAlive(_completedDelegate);
        }
    }

    private sealed record ActiveCaptureFormat(
        int SampleRateHz,
        int Channels,
        int BitsPerSample,
        bool IsFloat,
        int BlockAlign,
        bool UsesEventCallback);

    public static int RunWasapiProcessLoopbackCapture(WasapiCaptureOptions options)
    {
        EnsureComInitialized();

        using var stopEvent = new ManualResetEventSlim(initialState: false);
        IntPtr winStopEvent = CreateEventW(IntPtr.Zero, bManualReset: 1, bInitialState: 0, IntPtr.Zero);
        IntPtr sampleReadyEvent = CreateEventW(IntPtr.Zero, bManualReset: 0, bInitialState: 0, IntPtr.Zero);
        IntPtr waitHandlesBuf = IntPtr.Zero;
        IntPtr audioClient = IntPtr.Zero;
        IntPtr captureClient = IntPtr.Zero;
        bool started = false;

        void SignalStop()
        {
            try
            {
                stopEvent.Set();
            }
            catch
            {
                // Already disposed during shutdown.
            }
            if (winStopEvent != IntPtr.Zero)
            {
                _ = SetEvent(winStopEvent);
            }
        }

        ConsoleCancelEventHandler cancelHandler = (_, e) =>
        {
            e.Cancel = true;
            SignalStop();
        };
        EventHandler processExitHandler = (_, _) => SignalStop();

        Console.CancelKeyPress += cancelHandler;
        AppDomain.CurrentDomain.ProcessExit += processExitHandler;

        try
        {
            // When stdin is a real pipe (e.g. parent opened stdio pipe to signal EOF teardown),
            // watch for clean EOF without interfering with NUL (`FILE_TYPE_CHAR`) or consoles.
            IntPtr stdInHandle = GetStdHandle(StdInputHandle);
            if (stdInHandle != IntPtr.Zero && GetFileType(stdInHandle) == FileTypePipe)
            {
                var eofWatcher = new Thread(() =>
                {
                    try
                    {
                        using Stream inStream = Console.OpenStandardInput();
                        byte[] sink = new byte[64];
                        while (!stopEvent.IsSet)
                        {
                            int n = inStream.Read(sink, 0, sink.Length);
                            if (n <= 0)
                            {
                                SignalStop();
                                break;
                            }
                        }
                    }
                    catch
                    {
                        SignalStop();
                    }
                })
                {
                    IsBackground = true,
                    Name = "wasapi-capture-eof-watcher",
                };
                eofWatcher.Start();
            }

            if (!TryActivateProcessLoopbackClient(options, stopEvent, out audioClient, out bool isProcessLoopback, out int activateHr))
            {
                if (stopEvent.IsSet) return 0;
                Console.Error.WriteLine(
                    $"Failed to activate WASAPI process loopback audio client (HRESULT 0x{unchecked((uint)activateHr):X8}).");
                return 1;
            }

            if (!TryInitializeLoopbackAudioClient(
                audioClient,
                options,
                isProcessLoopback,
                sampleReadyEvent,
                out ActiveCaptureFormat? activeFmt,
                out int initHr) || activeFmt is null)
            {
                Console.Error.WriteLine(
                    $"Failed to initialize WASAPI loopback audio client (HRESULT 0x{unchecked((uint)initHr):X8}).");
                return 1;
            }

            var getSvc = GetComMethod<AudioClientGetServiceDelegate>(audioClient, 14);
            int svcHr = getSvc(audioClient, in IidAudioCaptureClient, out captureClient);
            if (svcHr < 0 || captureClient == IntPtr.Zero)
            {
                Console.Error.WriteLine(
                    $"Failed to acquire IAudioCaptureClient (HRESULT 0x{unchecked((uint)svcHr):X8}).");
                return 1;
            }

            var startFn = GetComMethod<AudioClientSimpleDelegate>(audioClient, 10);
            int startHr = startFn(audioClient);
            if (startHr < 0)
            {
                Console.Error.WriteLine(
                    $"Failed to start WASAPI loopback stream (HRESULT 0x{unchecked((uint)startHr):X8}).");
                return 1;
            }
            started = true;

            if (activeFmt.UsesEventCallback && winStopEvent != IntPtr.Zero && sampleReadyEvent != IntPtr.Zero)
            {
                waitHandlesBuf = AllocZeroed(2 * IntPtr.Size);
                Marshal.WriteIntPtr(waitHandlesBuf, 0, winStopEvent);
                Marshal.WriteIntPtr(waitHandlesBuf, IntPtr.Size, sampleReadyEvent);
            }

            var nextPkt = GetComMethod<AudioCaptureGetNextPacketSizeDelegate>(captureClient, 5);
            var getBuf = GetComMethod<AudioCaptureGetBufferDelegate>(captureClient, 3);
            var relBuf = GetComMethod<AudioCaptureReleaseBufferDelegate>(captureClient, 4);

            using Stream stdout = Console.OpenStandardOutput();
            Stopwatch? durationTimer = options.DurationMs.HasValue ? Stopwatch.StartNew() : null;
            byte[] rawScratch = Array.Empty<byte>();
            byte[] silentScratch = Array.Empty<byte>();

            while (!stopEvent.IsSet)
            {
                if (durationTimer is not null && durationTimer.ElapsedMilliseconds >= options.DurationMs!.Value)
                {
                    break;
                }

                if (waitHandlesBuf != IntPtr.Zero)
                {
                    uint waitMs = 50;
                    if (durationTimer is not null)
                    {
                        long remaining = options.DurationMs!.Value - durationTimer.ElapsedMilliseconds;
                        if (remaining <= 0) break;
                        waitMs = (uint)Math.Min(50, Math.Max(1, remaining));
                    }
                    uint waitRes = WaitForMultipleObjects(2, waitHandlesBuf, bWaitAll: 0, dwMilliseconds: waitMs);
                    if (waitRes == WaitObject0 || stopEvent.IsSet)
                    {
                        break;
                    }
                }
                else
                {
                    int sleepMs = 15;
                    if (durationTimer is not null)
                    {
                        long remaining = options.DurationMs!.Value - durationTimer.ElapsedMilliseconds;
                        if (remaining <= 0) break;
                        sleepMs = (int)Math.Min(15, Math.Max(1, remaining));
                    }
                    if (stopEvent.Wait(sleepMs)) break;
                }

                while (!stopEvent.IsSet)
                {
                    int pktHr = nextPkt(captureClient, out uint packetFrames);
                    if (pktHr == HrAudclntDeviceInvalidated)
                    {
                        Console.Error.WriteLine("WASAPI loopback device invalidated.");
                        return 1;
                    }
                    if (pktHr < 0 || packetFrames == 0)
                    {
                        break;
                    }

                    int bufHr = getBuf(
                        captureClient,
                        out IntPtr dataPtr,
                        out uint numFrames,
                        out uint bufFlags,
                        out _,
                        out _);
                    if (bufHr == HrAudclntDeviceInvalidated)
                    {
                        Console.Error.WriteLine("WASAPI loopback device invalidated during GetBuffer.");
                        return 1;
                    }
                    if (bufHr < 0)
                    {
                        break;
                    }

                    byte[]? outBytes = null;
                    int outLen = 0;
                    try
                    {
                        int srcByteLen = checked((int)Math.Min((ulong)numFrames * (uint)activeFmt.BlockAlign, 1024ul * 1024ul));
                        if (srcByteLen > 0)
                        {
                            bool isSilent = (bufFlags & AudioClientBufferFlagsSilent) != 0 || dataPtr == IntPtr.Zero;
                            if (isSilent)
                            {
                                // Emit zero-filled PCM matching target frame count so downstream ring buffers stay time-aligned.
                                int targetFrames = activeFmt.SampleRateHz == options.SampleRateHz
                                    ? checked((int)numFrames)
                                    : Math.Max(1, (int)Math.Floor(numFrames * ((double)options.SampleRateHz / activeFmt.SampleRateHz)));
                                outLen = checked(targetFrames * options.BlockAlign);
                                if (silentScratch.Length < outLen)
                                {
                                    silentScratch = new byte[outLen];
                                }
                                else
                                {
                                    Array.Clear(silentScratch, 0, outLen);
                                }
                                outBytes = silentScratch;
                            }
                            else
                            {
                                if (rawScratch.Length < srcByteLen)
                                {
                                    rawScratch = new byte[srcByteLen];
                                }
                                Marshal.Copy(dataPtr, rawScratch, 0, srcByteLen);
                                outBytes = WasapiCaptureCli.ConvertInterleavedPcm(
                                    rawScratch.AsSpan(0, srcByteLen),
                                    activeFmt.SampleRateHz,
                                    activeFmt.Channels,
                                    activeFmt.BitsPerSample,
                                    activeFmt.IsFloat,
                                    options);
                                outLen = outBytes.Length;
                            }
                        }
                    }
                    finally
                    {
                        _ = relBuf(captureClient, numFrames);
                    }

                    if (outBytes is not null && outLen > 0)
                    {
                        try
                        {
                            stdout.Write(outBytes, 0, outLen);
                            stdout.Flush();
                        }
                        catch (IOException)
                        {
                            // Parent closed stdout pipe (clean EOF / broken pipe teardown).
                            return 0;
                        }
                        catch (ObjectDisposedException)
                        {
                            return 0;
                        }
                    }

                    if (durationTimer is not null && durationTimer.ElapsedMilliseconds >= options.DurationMs!.Value)
                    {
                        break;
                    }
                }
            }

            return 0;
        }
        finally
        {
            Console.CancelKeyPress -= cancelHandler;
            AppDomain.CurrentDomain.ProcessExit -= processExitHandler;

            if (started && audioClient != IntPtr.Zero)
            {
                try
                {
                    var stopFn = GetComMethod<AudioClientSimpleDelegate>(audioClient, 11);
                    _ = stopFn(audioClient);
                }
                catch
                {
                    // Ignore COM teardown errors during exit.
                }
            }

            ReleaseComObject(captureClient);
            ReleaseComObject(audioClient);
            FreeIfAllocated(waitHandlesBuf);
            if (sampleReadyEvent != IntPtr.Zero) _ = CloseHandle(sampleReadyEvent);
            if (winStopEvent != IntPtr.Zero) _ = CloseHandle(winStopEvent);
        }
    }

    private static bool TryActivateProcessLoopbackClient(
        WasapiCaptureOptions options,
        ManualResetEventSlim stopEvent,
        out IntPtr audioClient,
        out bool isProcessLoopback,
        out int lastHr)
    {
        audioClient = IntPtr.Zero;
        isProcessLoopback = true;
        lastHr = 0;

        uint targetPid = options.TargetPid ?? options.ExcludePid ?? unchecked((uint)Environment.ProcessId);
        int loopbackMode = options.TargetPid.HasValue
            ? ProcessLoopbackModeIncludeTargetProcessTree
            : ProcessLoopbackModeExcludeTargetProcessTree;

        IntPtr deviceIdPtr = IntPtr.Zero;
        IntPtr paramsPtr = IntPtr.Zero;
        IntPtr propVariantPtr = IntPtr.Zero;
        IntPtr operationPtr = IntPtr.Zero;

        using var handler = new AgileAudioActivationHandler();
        try
        {
            var activationParams = new AUDIOCLIENT_ACTIVATION_PARAMS
            {
                ActivationType = AudioClientActivationTypeProcessLoopback,
                ProcessLoopbackParams = new AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
                {
                    TargetProcessId = targetPid,
                    ProcessLoopbackMode = loopbackMode,
                },
            };

            int paramsSize = Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>();
            paramsPtr = AllocZeroed(paramsSize);
            Marshal.StructureToPtr(activationParams, paramsPtr, fDeleteOld: false);

            var propVariant = new PROPVARIANT_BLOB
            {
                vt = PropVariantTypeBlob,
                wReserved1 = 0,
                wReserved2 = 0,
                wReserved3 = 0,
                blob = new PROPVARIANT_BLOB_DATA
                {
                    cbSize = unchecked((uint)paramsSize),
                    pBlobData = paramsPtr,
                },
            };

            int propSize = Marshal.SizeOf<PROPVARIANT_BLOB>();
            propVariantPtr = AllocZeroed(propSize);
            Marshal.StructureToPtr(propVariant, propVariantPtr, fDeleteOld: false);

            deviceIdPtr = Marshal.StringToHGlobalUni(VirtualAudioDeviceProcessLoopback);

            int hr = ActivateAudioInterfaceAsync(
                deviceIdPtr,
                in IidAudioClient,
                propVariantPtr,
                handler.ComPtr,
                out operationPtr);

            if (hr >= 0)
            {
                var sw = Stopwatch.StartNew();
                while (!handler.CompletedEvent.IsSet && !stopEvent.IsSet && sw.ElapsedMilliseconds < 10_000)
                {
                    _ = handler.CompletedEvent.Wait(25);
                }

                if (stopEvent.IsSet)
                {
                    lastHr = 0;
                    return false;
                }

                if (!handler.CompletedEvent.IsSet)
                {
                    lastHr = unchecked((int)0x800705B4); // ERROR_TIMEOUT
                }
                else
                {
                    lastHr = handler.ActivateHResult;
                    IntPtr client = handler.DetachAudioClient();
                    if (lastHr >= 0 && client != IntPtr.Zero)
                    {
                        audioClient = client;
                        isProcessLoopback = true;
                        return true;
                    }
                    ReleaseComObject(client);
                }
            }
            else
            {
                lastHr = hr;
            }
        }
        finally
        {
            ReleaseComObject(operationPtr);
            FreeIfAllocated(propVariantPtr);
            FreeIfAllocated(paramsPtr);
            FreeIfAllocated(deviceIdPtr);
        }

        // Only fall back to default render-endpoint loopback on pre-20348 Windows builds when
        // --target-pid was NOT explicitly requested (never leak desktop audio for a targeted PID).
        if (!options.TargetPid.HasValue
            && lastHr is HrENotImpl or HrEInvalidArg or HrErrorNotFound)
        {
            Console.Error.WriteLine(
                $"Process loopback unavailable on this Windows build (HRESULT 0x{unchecked((uint)lastHr):X8}); falling back to default render loopback.");
            if (TryActivateDefaultRenderAudioClient(out audioClient, out int fallbackHr))
            {
                isProcessLoopback = false;
                lastHr = 0;
                return true;
            }
            lastHr = fallbackHr;
        }

        return false;
    }

    private static bool TryActivateDefaultRenderAudioClient(out IntPtr audioClient, out int hr)
    {
        audioClient = IntPtr.Zero;
        IntPtr enumerator = IntPtr.Zero;
        IntPtr device = IntPtr.Zero;
        try
        {
            hr = CoCreateInstance(in ClsidMmDeviceEnumerator, IntPtr.Zero, ClsCtxAll, in IidMmDeviceEnumerator, out enumerator);
            if (hr < 0 || enumerator == IntPtr.Zero) return false;

            var getDefault = GetComMethod<MmGetDefaultAudioEndpointDelegate>(enumerator, 4);
            hr = getDefault(enumerator, AudioFlowRender, AudioRoleConsole, out device);
            if (hr < 0 || device == IntPtr.Zero) return false;

            var activate = GetComMethod<MmDeviceActivateDelegate>(device, 3);
            hr = activate(device, in IidAudioClient, ClsCtxAll, IntPtr.Zero, out audioClient);
            return hr >= 0 && audioClient != IntPtr.Zero;
        }
        finally
        {
            ReleaseComObject(device);
            ReleaseComObject(enumerator);
        }
    }

    private static bool TryInitializeLoopbackAudioClient(
        IntPtr audioClient,
        WasapiCaptureOptions options,
        bool isProcessLoopback,
        IntPtr sampleReadyEvent,
        out ActiveCaptureFormat? activeFormat,
        out int lastHr)
    {
        activeFormat = null;
        lastHr = 0;

        var initFn = GetComMethod<AudioClientInitializeDelegate>(audioClient, 3);
        var setEventFn = GetComMethod<AudioClientSetEventHandleDelegate>(audioClient, 13);

        // Process loopback clients do NOT implement GetMixFormat() — initialize directly with
        // WAVEFORMATEX + AUTOCONVERTPCM, trying requested format first and standard 48kHz stereo fallback.
        if (isProcessLoopback)
        {
            (int rate, int ch, int bits, bool isFloat)[] attempts =
            [
                (options.SampleRateHz, options.Channels, options.BitsPerSample, options.IsFloat),
                (48_000, 2, 16, false),
                (44_100, 2, 16, false),
                (48_000, 2, 32, true),
            ];

            foreach (var (rate, ch, bits, isFloat) in attempts)
            {
                IntPtr wfPtr = AllocWaveFormatEx(rate, ch, bits, isFloat);
                try
                {
                    uint baseFlags = AudioClientStreamFlagsLoopback
                        | AudioClientStreamFlagsAutoConvertPcm
                        | AudioClientStreamFlagsSrcDefaultQuality;

                    if (sampleReadyEvent != IntPtr.Zero)
                    {
                        int hrEvent = initFn(
                            audioClient,
                            AudioClientShareModeShared,
                            baseFlags | AudioClientStreamFlagsEventCallback,
                            1_000_000, // 100 ms buffer
                            0,
                            wfPtr,
                            IntPtr.Zero);
                        if (hrEvent >= 0)
                        {
                            int setHr = setEventFn(audioClient, sampleReadyEvent);
                            if (setHr >= 0)
                            {
                                activeFormat = new ActiveCaptureFormat(rate, ch, bits, isFloat, ch * (bits / 8), UsesEventCallback: true);
                                lastHr = 0;
                                return true;
                            }
                            lastHr = setHr;
                            return false;
                        }
                        lastHr = hrEvent;
                    }

                    int hrPoll = initFn(
                        audioClient,
                        AudioClientShareModeShared,
                        baseFlags,
                        1_000_000,
                        0,
                        wfPtr,
                        IntPtr.Zero);
                    if (hrPoll >= 0)
                    {
                        activeFormat = new ActiveCaptureFormat(rate, ch, bits, isFloat, ch * (bits / 8), UsesEventCallback: false);
                        lastHr = 0;
                        return true;
                    }
                    lastHr = hrPoll;
                }
                finally
                {
                    FreeIfAllocated(wfPtr);
                }
            }
            return false;
        }

        // Standard render-endpoint loopback fallback: query device mix format via GetMixFormat.
        IntPtr mixFormat = IntPtr.Zero;
        try
        {
            var getMix = GetComMethod<AudioClientGetMixFormatDelegate>(audioClient, 8);
            lastHr = getMix(audioClient, out mixFormat);
            if (lastHr < 0 || mixFormat == IntPtr.Zero) return false;

            ushort formatTag = unchecked((ushort)Marshal.ReadInt16(mixFormat, 0));
            int ch = unchecked((ushort)Marshal.ReadInt16(mixFormat, 2));
            int rate = Marshal.ReadInt32(mixFormat, 4);
            int blockAlign = unchecked((ushort)Marshal.ReadInt16(mixFormat, 12));
            int bits = unchecked((ushort)Marshal.ReadInt16(mixFormat, 14));
            if (ch <= 0 || rate <= 0 || blockAlign <= 0 || bits is not (16 or 32))
            {
                lastHr = HrEInvalidArg;
                return false;
            }

            bool isFloat = formatTag == WaveFormatTagIeeeFloat;
            if (formatTag == WaveFormatTagExtensible)
            {
                ushort cbSize = unchecked((ushort)Marshal.ReadInt16(mixFormat, 16));
                if (cbSize >= 22)
                {
                    byte[] subBytes = new byte[16];
                    Marshal.Copy(mixFormat + 24, subBytes, 0, 16);
                    isFloat = new Guid(subBytes) == KsDataFormatSubtypeIeeeFloat;
                }
                else
                {
                    isFloat = bits == 32;
                }
            }

            lastHr = initFn(
                audioClient,
                AudioClientShareModeShared,
                AudioClientStreamFlagsLoopback,
                1_000_000,
                0,
                mixFormat,
                IntPtr.Zero);
            if (lastHr < 0) return false;

            activeFormat = new ActiveCaptureFormat(rate, ch, bits, isFloat, blockAlign, UsesEventCallback: false);
            return true;
        }
        finally
        {
            if (mixFormat != IntPtr.Zero) CoTaskMemFree(mixFormat);
        }
    }

    private static IntPtr AllocWaveFormatEx(int sampleRateHz, int channels, int bitsPerSample, bool isFloat)
    {
        // WAVEFORMATEX = 18 bytes:
        //   0: wFormatTag (2), 2: nChannels (2), 4: nSamplesPerSec (4),
        //   8: nAvgBytesPerSec (4), 12: nBlockAlign (2), 14: wBitsPerSample (2), 16: cbSize (2)
        IntPtr ptr = AllocZeroed(18);
        ushort tag = isFloat ? WaveFormatTagIeeeFloat : WaveFormatTagPcm;
        ushort blockAlign = unchecked((ushort)(channels * (bitsPerSample / 8)));
        uint avgBytesPerSec = unchecked((uint)(sampleRateHz * blockAlign));

        Marshal.WriteInt16(ptr, 0, unchecked((short)tag));
        Marshal.WriteInt16(ptr, 2, unchecked((short)channels));
        Marshal.WriteInt32(ptr, 4, sampleRateHz);
        Marshal.WriteInt32(ptr, 8, unchecked((int)avgBytesPerSec));
        Marshal.WriteInt16(ptr, 12, unchecked((short)blockAlign));
        Marshal.WriteInt16(ptr, 14, unchecked((short)bitsPerSample));
        Marshal.WriteInt16(ptr, 16, 0);
        return ptr;
    }
}
