using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AstraNavi.WinHands;

internal sealed record RpcRequest(string? id, string? verb, JsonElement? payload);

internal sealed record RpcResponse(string id, bool ok, string? data, string? error);

internal sealed record PingResult(bool alive, string platform, string arch, bool nativeAot);

internal sealed record VersionResult(string name, string version, string platform);

internal sealed record SubstrateHelloRequest(string? token, string? nonce, int? protocolVersion, string? client);

internal sealed record SubstrateHelloReply(
    bool ok,
    bool authenticated,
    string backend,
    string platform,
    string version,
    int protocolVersion,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? nonceEcho,
    string[] capabilities);

internal sealed record SubstrateRpcRequest(string? id, string? method, string? op, JsonElement? paramsObj)
{
    [JsonPropertyName("params")]
    public JsonElement? Params { get; init; } = paramsObj;
}

internal sealed record SubstrateErrorPayload(string code, string message);

internal sealed record SubstrateCapabilitiesResult(
    string platform,
    string backend,
    string version,
    int protocolVersion,
    string framing,
    bool nativeAot,
    bool dllSearchHardened,
    bool binaryAudioPcm,
    bool cursorAndWindow,
    bool uiaFocus,
    bool mediaState,
    bool wasapiMicProbe,
    int shmemProtocolVersion = 2,
    string shmemFraming = "ANHF/2",
    int shmemControlPlaneBytes = 64,
    int actionRingSlots = 64,
    bool dxgiOutputDuplication = true,
    bool wgcCreateFreeThreadedFallback = true,
    bool rawInputTakeover = true);

internal sealed record ShmemStatusResult(
    int protocolVersion,
    int controlPlaneBytes,
    int actionRingSlots,
    ulong controlEpoch,
    uint safetyFlags,
    uint leaseState,
    uint leaseTargetPid,
    uint activeCaptureFps,
    ulong lastTakeoverNs,
    uint takeoverTier,
    ulong lastRoiHash,
    bool dxgiDuplicationReady,
    bool wgcFreeThreadedFallback,
    bool rawInputMonitorActive);

internal sealed record ZeroCopyCaptureDescriptor(
    string transport,
    string fallbackTransport,
    bool moveRectsBeforeDirtyRects,
    bool sharedNtHandleReady,
    bool fastSkipZeroDamage,
    int width,
    int height,
    int moveRectCount,
    int dirtyRectCount,
    bool fastSkipped,
    ulong frameSeq);

internal sealed record CursorPointResult(int x, int y, bool available);

internal sealed record ActiveWindowInfoResult(string id, string app, string title, int pid);

internal sealed record FocusedElementInfoResult(
    string role,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? name,
    bool redacted);

internal sealed record CursorAndWindowResult(
    CursorPointResult cursor,
    ActiveWindowInfoResult? window,
    FocusedElementInfoResult? focusedElement,
    bool titleRedacted,
    string source);

internal sealed record MediaPlayerInfoResult(string player, string status);

internal sealed record MicActiveClientResult(int pid, string app, string streamName);

internal sealed record MediaStateResult(
    bool mediaPlaying,
    MediaPlayerInfoResult[] players,
    bool micActive,
    MicActiveClientResult[] micActiveClients,
    string source);

internal sealed record AudioPcmProbeResult(
    bool streamed,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? sampleRateHz = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? channels = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? bitsPerSample = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? bytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? reason = null);

internal sealed record SubstrateShutdownResult(bool shuttingDown);

internal sealed record SubstrateRestResult(bool rested);

internal sealed record WindowRectItem(
    string id,
    string title,
    string app,
    bool active,
    bool minimized,
    int pid,
    bool fullScreen,
    bool dialog,
    double dpiScale,
    int x,
    int y,
    int width,
    int height,
    bool seeThrough);

internal sealed record DesktopLayoutResult(
    WindowRectItem[] windows,
    int width,
    int height,
    int originX = 0,
    int originY = 0);

internal sealed record WindowAtResult(string id, string app, string title);

internal sealed record VramStatusResult(
    long totalBytes,
    long freeBytes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? utilizationPercent,
    string source,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? budgetBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? currentUsageBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? dedicatedVideoMemoryBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? adapterName = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? vendor = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? adapterLuid = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? luidMatched = null);

internal sealed record GameStateResult(
    int code,
    string state,
    string process,
    long? vramTotalBytes,
    long? vramFreeBytes,
    string? vramSource,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? vramBudgetBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? vramCurrentUsageBytes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? vramAdapterLuid = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? vramVendor = null);

internal sealed record VolumeStateResult(int percent, bool muted);

internal sealed record AudioStreamResult(string id, string app, string mediaName);

internal sealed record UiaControlRect(int x, int y, int width, int height);

internal sealed record UiaControlItem(
    int n,
    string kind,
    string name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? value,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? on,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? selected,
    bool greyed,
    bool focused,
    bool hidden,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] UiaControlRect? rect,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? isPassword = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? redacted = null);

internal sealed record UiaPressResult(
    string kind,
    string name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? on = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? method = null);

internal sealed record UiaFillResult(
    string field,
    string now,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? method = null);

[JsonSourceGenerationOptions(WriteIndented = false)]
[JsonSerializable(typeof(RpcRequest))]
[JsonSerializable(typeof(RpcResponse))]
[JsonSerializable(typeof(PingResult))]
[JsonSerializable(typeof(VersionResult))]
[JsonSerializable(typeof(SubstrateHelloRequest))]
[JsonSerializable(typeof(SubstrateHelloReply))]
[JsonSerializable(typeof(SubstrateRpcRequest))]
[JsonSerializable(typeof(SubstrateErrorPayload))]
[JsonSerializable(typeof(SubstrateCapabilitiesResult))]
[JsonSerializable(typeof(ShmemStatusResult))]
[JsonSerializable(typeof(ZeroCopyCaptureDescriptor))]
[JsonSerializable(typeof(CursorAndWindowResult))]
[JsonSerializable(typeof(MediaStateResult))]
[JsonSerializable(typeof(AudioPcmProbeResult))]
[JsonSerializable(typeof(SubstrateShutdownResult))]
[JsonSerializable(typeof(SubstrateRestResult))]
[JsonSerializable(typeof(DesktopLayoutResult))]
[JsonSerializable(typeof(WindowAtResult))]
[JsonSerializable(typeof(VramStatusResult))]
[JsonSerializable(typeof(GameStateResult))]
[JsonSerializable(typeof(VolumeStateResult))]
[JsonSerializable(typeof(AudioStreamResult[]))]
[JsonSerializable(typeof(UiaControlRect))]
[JsonSerializable(typeof(UiaControlItem))]
[JsonSerializable(typeof(UiaControlItem[]))]
[JsonSerializable(typeof(UiaPressResult))]
[JsonSerializable(typeof(UiaFillResult))]
[JsonSerializable(typeof(string))]
internal partial class WinHandsJsonContext : JsonSerializerContext;

internal static class Program
{
    private const uint LOAD_LIBRARY_SEARCH_SYSTEM32 = 0x00000800;
    private const string HelperVersion = "1.0.0";
    private const byte ProtocolVersion = 1;
    private const byte ProtocolVersionV2 = 2;
    private const int FrameHeaderBytes = 12;
    private const int MaxFrameBytes = 4 * 1024 * 1024;
    private const int PcmHeaderBytes = 12;

    private const byte FrameHello = 0x01;
    private const byte FrameJsonRpcReq = 0x02;
    private const byte FrameJsonRpcRes = 0x03;
    private const byte FrameBinaryAudioPcm = 0x04;
    private const byte FrameEvent = 0x05;
    private const byte FramePing = 0x06;
    private const byte FramePong = 0x07;
    private const byte FrameShmemControl = 0x08;
    private const byte FrameActionRingCmd = 0x09;
    private const byte FrameCaptureDamageMeta = 0x0A;
    private const byte FrameTakeoverSignal = 0x0B;
    private const byte FrameError = 0x7F;

    private const ushort FlagNone = 0x0000;
    private const ushort FlagPrivacyRedacted = 0x0002;

    private const uint PcmFlagPcm16Le = 0x00000000;
    private const uint PcmFlagF32Le = 0x00000001;
    private const uint PcmFlagLoopback = 0x00000002;
    private const uint PcmFlagMicrophone = 0x00000004;

    private static readonly byte[] FrameMagic = "ANHF"u8.ToArray();
    private static bool _dllSearchHardened;

    [SupportedOSPlatform("windows")]
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetDefaultDllDirectories(uint directoryFlags);

    private static void HardenDllSearchOrder()
    {
        if (!OperatingSystem.IsWindows()) return;
        try
        {
            _dllSearchHardened = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
        }
        catch
        {
            _dllSearchHardened = false;
        }
    }

    public static int Main(string[] args)
    {
        // DLL side-load defense: restrict default DLL search order to System32 immediately at entry.
        HardenDllSearchOrder();

        if (args.Length > 0 && args[0] == "serve")
        {
            return RunBinaryServeLoop();
        }

        if (args.Length > 0 && args[0] == "wasapi-capture")
        {
            return WasapiCaptureCli.Run(args.Length > 1 ? args[1..] : Array.Empty<string>());
        }

        // Use BOM-free UTF-8 stream readers/writers without mutating the parent Windows console's
        // shared codepage (SetConsoleCP(65001) causes .NET Framework hosts to emit a stdin UTF-8 BOM).
        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        Console.SetIn(new StreamReader(Console.OpenStandardInput(), utf8NoBom, detectEncodingFromByteOrderMarks: false));
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), utf8NoBom) { AutoFlush = true });

        if (args.Length > 0 && args[0] == "--serve")
        {
            return RunServeLoop();
        }

        if (args.Length == 0)
        {
            Console.Error.WriteLine("Usage: win-hands [serve | --serve | wasapi-capture [options] | <verb>]");
            return 2;
        }

        var verb = args[0];
        var rawStdin = SkipsStdinRead(verb) ? string.Empty : Console.In.ReadToEnd();
        if (string.IsNullOrWhiteSpace(rawStdin) && args.Length >= 3 && args[1] == "--luid")
        {
            rawStdin = $"{{\"adapterLuid\":{JsonSerializer.Serialize(args[2], WinHandsJsonContext.Default.String)}}}";
        }
        using var doc = ParsePayloadDocument(rawStdin);
        try
        {
            var data = DispatchVerb(verb, doc.RootElement);
            Console.Write(data);
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }

    private static bool IsValidHexToken(string? token)
    {
        if (string.IsNullOrEmpty(token) || token.Length < 32 || token.Length > 128) return false;
        foreach (char c in token)
        {
            bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!hex) return false;
        }
        return true;
    }

    private static bool ConstantTimeTokenEquals(string a, string b)
    {
        byte[] bytesA = Encoding.UTF8.GetBytes(a);
        byte[] bytesB = Encoding.UTF8.GetBytes(b);
        byte[] hashA = SHA256.HashData(bytesA);
        byte[] hashB = SHA256.HashData(bytesB);
        bool hashesMatch = CryptographicOperations.FixedTimeEquals(hashA, hashB);
        bool lengthsMatch = bytesA.Length == bytesB.Length;
        bool rawMatch = lengthsMatch && CryptographicOperations.FixedTimeEquals(bytesA, bytesB);
        return hashesMatch && lengthsMatch && rawMatch;
    }

    private static int RunBinaryServeLoop()
    {
        string? expectedToken = Environment.GetEnvironmentVariable("ASTRA_HANDS_AUTH_TOKEN");
        if (expectedToken is not null)
        {
            // Wipe ephemeral session token from process environment immediately before serving.
            Environment.SetEnvironmentVariable("ASTRA_HANDS_AUTH_TOKEN", null);
            expectedToken = expectedToken.Trim();
            if (!IsValidHexToken(expectedToken))
            {
                Console.Error.WriteLine("ASTRA_HANDS_AUTH_TOKEN is malformed.");
                return 1;
            }
        }

        using var input = Console.OpenStandardInput();
        using var output = Console.OpenStandardOutput();
        bool authenticated = false;
        string platformName = OperatingSystem.IsWindows()
            ? "win32"
            : Environment.OSVersion.Platform.ToString().ToLowerInvariant();

        while (true)
        {
            if (!TryReadBinaryFrame(input, out byte msgType, out ushort _, out byte[] payload, out string? frameErrCode, out string? frameErrMsg, out bool cleanEof))
            {
                if (cleanEof) return 0;
                TryWriteErrorFrame(output, frameErrCode ?? "FRAMING_ERROR", frameErrMsg ?? "Invalid ANHF frame.");
                return 1;
            }

            if (!authenticated)
            {
                if (msgType != FrameHello)
                {
                    TryWriteErrorFrame(output, "UNAUTHENTICATED", "Authenticate with HELLO frame first.");
                    return 1;
                }

                SubstrateHelloRequest? helloReq;
                try
                {
                    helloReq = JsonSerializer.Deserialize(payload, WinHandsJsonContext.Default.SubstrateHelloRequest);
                }
                catch
                {
                    TryWriteErrorFrame(output, "AUTH_FAILED", "HELLO payload is invalid JSON.");
                    return 1;
                }

                string provided = helloReq?.token?.Trim() ?? "";
                bool authOk = expectedToken is not null
                    ? IsValidHexToken(provided) && ConstantTimeTokenEquals(provided, expectedToken)
                    : IsValidHexToken(provided);

                if (!authOk)
                {
                    TryWriteErrorFrame(output, "AUTH_FAILED", "Session authentication token rejected.");
                    return 1;
                }

                authenticated = true;
                var reply = new SubstrateHelloReply(
                    ok: true,
                    authenticated: true,
                    backend: "win-hands-native",
                    platform: platformName,
                    version: HelperVersion,
                    protocolVersion: ProtocolVersion,
                    nonceEcho: string.IsNullOrEmpty(helloReq?.nonce) ? null : helloReq.nonce,
                    capabilities:
                    [
                        "hello",
                        "ping",
                        "capabilities",
                        "cursor_and_window",
                        "media_state",
                        "audio_pcm_probe",
                        "controls",
                        "press",
                        "fill",
                        "shm_status",
                        "shm_control",
                        "zero_copy_capture_status",
                        "shutdown",
                    ]);
                byte[] replyBytes = JsonSerializer.SerializeToUtf8Bytes(reply, WinHandsJsonContext.Default.SubstrateHelloReply);
                if (!TryWriteBinaryFrame(output, FrameHello, FlagNone, replyBytes)) return 0;
                continue;
            }

            if (msgType == FramePing)
            {
                if (!TryWriteBinaryFrame(output, FramePong, FlagNone, payload)) return 0;
                continue;
            }

            if (msgType == FrameHello)
            {
                TryWriteErrorFrame(output, "ALREADY_AUTHENTICATED", "Session already authenticated.");
                continue;
            }

            if (msgType == FrameShmemControl)
            {
                if (!ShmemControlPlaneV2.TryApplyBytes(payload, out byte[] snapBytes, out string? shmErr))
                {
                    TryWriteErrorFrame(output, "SHMEM_INVALID", shmErr ?? "Invalid SHM control plane.");
                    continue;
                }
                if (OperatingSystem.IsWindows() && ShmemControlPlaneV2.IsHalted())
                {
                    Win32Bridge.ReleaseAllModifiers();
                }
                if (!TryWriteBinaryFrameVersioned(output, ProtocolVersionV2, FrameShmemControl, FlagNone, snapBytes)) return 0;
                continue;
            }

            if (msgType == FrameTakeoverSignal)
            {
                byte[] snapBytes = ShmemControlPlaneV2.TriggerTakeover(ShmemControlPlaneV2.TakeoverTierWinWmInputRaw);
                if (OperatingSystem.IsWindows())
                {
                    Win32Bridge.ReleaseAllModifiers();
                }
                if (!TryWriteBinaryFrameVersioned(output, ProtocolVersionV2, FrameTakeoverSignal, FlagNone, snapBytes)) return 0;
                continue;
            }

            if (msgType != FrameJsonRpcReq)
            {
                TryWriteErrorFrame(output, "UNEXPECTED_FRAME", "Unexpected frame type received from client.");
                continue;
            }

            string reqId = "";
            try
            {
                var rpcReq = JsonSerializer.Deserialize(payload, WinHandsJsonContext.Default.SubstrateRpcRequest);
                reqId = rpcReq?.id ?? "";
                string method = !string.IsNullOrWhiteSpace(rpcReq?.method)
                    ? rpcReq.method
                    : (rpcReq?.op ?? "");
                using var emptyDoc = JsonDocument.Parse("{}");
                JsonElement paramEl = rpcReq?.Params is { ValueKind: JsonValueKind.Object } objEl
                    ? objEl
                    : emptyDoc.RootElement;

                if (string.IsNullOrWhiteSpace(method))
                {
                    TryWriteRpcError(output, reqId, "Missing RPC method.");
                    continue;
                }

                switch (method)
                {
                    case "hello":
                    case "ping":
                    {
                        string pingJson = DispatchVerb("ping", paramEl);
                        if (!TryWriteRpcOk(output, reqId, pingJson, FlagNone)) return 0;
                        break;
                    }
                    case "capabilities":
                    {
                        var caps = new SubstrateCapabilitiesResult(
                            platform: platformName,
                            backend: "win-hands-native",
                            version: HelperVersion,
                            protocolVersion: ProtocolVersion,
                            framing: "ANHF/1",
                            nativeAot: true,
                            dllSearchHardened: _dllSearchHardened,
                            binaryAudioPcm: true,
                            cursorAndWindow: OperatingSystem.IsWindows(),
                            uiaFocus: OperatingSystem.IsWindows(),
                            mediaState: OperatingSystem.IsWindows(),
                            wasapiMicProbe: OperatingSystem.IsWindows());
                        string json = JsonSerializer.Serialize(caps, WinHandsJsonContext.Default.SubstrateCapabilitiesResult);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    case "cursor_and_window":
                    {
                        CursorAndWindowResult cw = OperatingSystem.IsWindows()
                            ? Win32Bridge.QueryCursorAndWindow()
                            : new CursorAndWindowResult(
                                new CursorPointResult(0, 0, false),
                                null,
                                null,
                                false,
                                "unavailable");
                        ushort flags = cw.titleRedacted ? FlagPrivacyRedacted : FlagNone;
                        string json = JsonSerializer.Serialize(cw, WinHandsJsonContext.Default.CursorAndWindowResult);
                        if (!TryWriteRpcOk(output, reqId, json, flags)) return 0;
                        break;
                    }
                    case "media_state":
                    {
                        var excludePids = ReadExcludePids(paramEl);
                        MediaStateResult media = OperatingSystem.IsWindows()
                            ? Win32Bridge.QueryMediaAndMicState(excludePids)
                            : new MediaStateResult(false, [], false, [], "unavailable");
                        string json = JsonSerializer.Serialize(media, WinHandsJsonContext.Default.MediaStateResult);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    case "audio_pcm_probe":
                    {
                        int testToneFrames = ReadOptionalInt(paramEl, "testToneFrames", 0);
                        if (testToneFrames > 0)
                        {
                            int count = Math.Clamp(testToneFrames, 1, 48_000);
                            byte[] pcm = new byte[count * 2];
                            for (int i = 0; i < count; i++)
                            {
                                short sample = (short)(((i * 257) % 16_384) - 8_192);
                                BinaryPrimitives.WriteInt16LittleEndian(pcm.AsSpan(i * 2, 2), sample);
                            }
                            byte[] binPayload = EncodeBinaryAudioPcmPayload(
                                16_000,
                                1,
                                16,
                                PcmFlagPcm16Le | PcmFlagLoopback,
                                pcm);
                            if (!TryWriteBinaryFrame(output, FrameBinaryAudioPcm, FlagNone, binPayload)) return 0;
                            var probeRes = new AudioPcmProbeResult(true, 16_000, 1, 16, pcm.Length, null);
                            string json = JsonSerializer.Serialize(probeRes, WinHandsJsonContext.Default.AudioPcmProbeResult);
                            if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        }
                        else if (OperatingSystem.IsWindows())
                        {
                            string src = ReadOptionalString(paramEl, "source");
                            bool loopback = !string.Equals(src, "mic", StringComparison.OrdinalIgnoreCase);
                            if (Win32Bridge.TryCaptureWasapiPcmChunk(loopback, out int rate, out int ch, out int bits, out uint sflags, out byte[] pcmBytes) && pcmBytes.Length > 0)
                            {
                                byte[] binPayload = EncodeBinaryAudioPcmPayload((uint)rate, (ushort)ch, (ushort)bits, sflags, pcmBytes);
                                if (!TryWriteBinaryFrame(output, FrameBinaryAudioPcm, FlagNone, binPayload)) return 0;
                                var probeRes = new AudioPcmProbeResult(true, rate, ch, bits, pcmBytes.Length, null);
                                string json = JsonSerializer.Serialize(probeRes, WinHandsJsonContext.Default.AudioPcmProbeResult);
                                if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                            }
                            else
                            {
                                var probeRes = new AudioPcmProbeResult(false, reason: "No active WASAPI audio packet available.");
                                string json = JsonSerializer.Serialize(probeRes, WinHandsJsonContext.Default.AudioPcmProbeResult);
                                if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                            }
                        }
                        else
                        {
                            var probeRes = new AudioPcmProbeResult(false, reason: "WASAPI capture requires Windows.");
                            string json = JsonSerializer.Serialize(probeRes, WinHandsJsonContext.Default.AudioPcmProbeResult);
                            if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        }
                        break;
                    }
                    case "shutdown":
                    {
                        string json = JsonSerializer.Serialize(
                            new SubstrateShutdownResult(true),
                            WinHandsJsonContext.Default.SubstrateShutdownResult);
                        _ = TryWriteRpcOk(output, reqId, json, FlagNone);
                        return 0;
                    }
                    case "rest":
                    {
                        if (OperatingSystem.IsWindows()) Win32Bridge.ReleaseAllModifiers();
                        string json = JsonSerializer.Serialize(
                            new SubstrateRestResult(true),
                            WinHandsJsonContext.Default.SubstrateRestResult);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    case "shm_status":
                    {
                        var status = ShmemControlPlaneV2.QueryStatus();
                        string json = JsonSerializer.Serialize(status, WinHandsJsonContext.Default.ShmemStatusResult);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    case "shm_control":
                    {
                        string action = ReadOptionalString(paramEl, "action");
                        var status = ShmemControlPlaneV2.ApplyAction(action, paramEl);
                        if (OperatingSystem.IsWindows() && ShmemControlPlaneV2.IsHalted())
                        {
                            Win32Bridge.ReleaseAllModifiers();
                        }
                        string json = JsonSerializer.Serialize(status, WinHandsJsonContext.Default.ShmemStatusResult);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    case "zero_copy_capture_status":
                    {
                        var desc = OperatingSystem.IsWindows()
                            ? Win32Bridge.QueryZeroCopyCaptureDescriptor()
                            : ShmemControlPlaneV2.QueryZeroCopyCaptureDescriptor(1920, 1080, false);
                        string json = JsonSerializer.Serialize(desc, WinHandsJsonContext.Default.ZeroCopyCaptureDescriptor);
                        if (!TryWriteRpcOk(output, reqId, json, FlagNone)) return 0;
                        break;
                    }
                    default:
                    {
                        string data = DispatchVerb(method, paramEl);
                        if (!TryWriteRpcOk(output, reqId, data, FlagNone)) return 0;
                        break;
                    }
                }
            }
            catch (Exception ex)
            {
                if (!TryWriteRpcError(output, reqId, ex.Message)) return 0;
            }
        }
    }

    private static HashSet<int> ReadExcludePids(JsonElement obj)
    {
        var set = new HashSet<int>();
        if (obj.ValueKind == JsonValueKind.Object
            && obj.TryGetProperty("excludePids", out var arr)
            && arr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in arr.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out int p))
                {
                    set.Add(p);
                }
            }
        }
        return set;
    }

    private static int ReadOptionalInt(JsonElement obj, string prop, int fallback)
    {
        if (obj.ValueKind == JsonValueKind.Object
            && obj.TryGetProperty(prop, out var val)
            && val.ValueKind == JsonValueKind.Number
            && val.TryGetInt32(out int num))
        {
            return num;
        }
        return fallback;
    }

    private static string ReadOptionalString(JsonElement obj, string prop)
    {
        if (obj.ValueKind == JsonValueKind.Object
            && obj.TryGetProperty(prop, out var val)
            && val.ValueKind == JsonValueKind.String)
        {
            return val.GetString() ?? "";
        }
        return "";
    }

    private static byte[] EncodeBinaryAudioPcmPayload(
        uint sampleRateHz,
        ushort channels,
        ushort bitsPerSample,
        uint streamFlags,
        byte[] pcm)
    {
        byte[] outBuf = new byte[PcmHeaderBytes + pcm.Length];
        BinaryPrimitives.WriteUInt32BigEndian(outBuf.AsSpan(0, 4), sampleRateHz);
        BinaryPrimitives.WriteUInt16BigEndian(outBuf.AsSpan(4, 2), channels);
        BinaryPrimitives.WriteUInt16BigEndian(outBuf.AsSpan(6, 2), bitsPerSample);
        BinaryPrimitives.WriteUInt32BigEndian(outBuf.AsSpan(8, 4), streamFlags);
        if (pcm.Length > 0)
        {
            Buffer.BlockCopy(pcm, 0, outBuf, PcmHeaderBytes, pcm.Length);
        }
        return outBuf;
    }

    private static bool TryReadBinaryFrame(
        Stream stream,
        out byte msgType,
        out ushort flags,
        out byte[] payload,
        out string? errorCode,
        out string? errorMessage,
        out bool cleanEof)
    {
        msgType = 0;
        flags = 0;
        payload = Array.Empty<byte>();
        errorCode = null;
        errorMessage = null;
        cleanEof = false;

        byte[] header = new byte[FrameHeaderBytes];
        int got = 0;
        while (got < FrameHeaderBytes)
        {
            int n = stream.Read(header, got, FrameHeaderBytes - got);
            if (n <= 0)
            {
                if (got == 0)
                {
                    cleanEof = true;
                    return false;
                }
                errorCode = "TRUNCATED_FRAME";
                errorMessage = "Unexpected EOF inside binary frame header.";
                return false;
            }
            got += n;
        }

        if (header[0] != FrameMagic[0] || header[1] != FrameMagic[1]
            || header[2] != FrameMagic[2] || header[3] != FrameMagic[3])
        {
            errorCode = "BAD_MAGIC";
            errorMessage = "Invalid ANHF frame magic header.";
            return false;
        }

        byte ver = header[4];
        if (ver != ProtocolVersion && ver != ProtocolVersionV2)
        {
            errorCode = "UNSUPPORTED_VERSION";
            errorMessage = $"Unsupported ANHF protocol version: {ver}.";
            return false;
        }

        msgType = header[5];
        if (msgType is not (FrameHello or FrameJsonRpcReq or FrameJsonRpcRes
            or FrameBinaryAudioPcm or FrameEvent or FramePing or FramePong
            or FrameShmemControl or FrameActionRingCmd or FrameCaptureDamageMeta
            or FrameTakeoverSignal or FrameError))
        {
            errorCode = "INVALID_TYPE";
            errorMessage = $"Unsupported ANHF frame type: 0x{msgType:x2}.";
            return false;
        }

        flags = BinaryPrimitives.ReadUInt16BigEndian(header.AsSpan(6, 2));
        uint payloadLen = BinaryPrimitives.ReadUInt32BigEndian(header.AsSpan(8, 4));
        if (payloadLen > MaxFrameBytes)
        {
            errorCode = "FRAME_TOO_LARGE";
            errorMessage = $"Frame payload ({payloadLen} bytes) exceeds limit ({MaxFrameBytes} bytes).";
            return false;
        }

        payload = payloadLen == 0 ? Array.Empty<byte>() : new byte[payloadLen];
        int pgot = 0;
        while (pgot < payload.Length)
        {
            int n = stream.Read(payload, pgot, payload.Length - pgot);
            if (n <= 0)
            {
                errorCode = "TRUNCATED_FRAME";
                errorMessage = "Unexpected EOF inside binary frame payload.";
                return false;
            }
            pgot += n;
        }
        return true;
    }

    private static bool TryWriteBinaryFrameVersioned(
        Stream stream,
        byte version,
        byte msgType,
        ushort flags,
        ReadOnlySpan<byte> payload)
    {
        if (payload.Length > MaxFrameBytes) return false;
        try
        {
            byte[] header = new byte[FrameHeaderBytes];
            FrameMagic.CopyTo(header, 0);
            header[4] = version;
            header[5] = msgType;
            BinaryPrimitives.WriteUInt16BigEndian(header.AsSpan(6, 2), flags);
            BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(8, 4), (uint)payload.Length);
            stream.Write(header, 0, header.Length);
            if (payload.Length > 0)
            {
                stream.Write(payload);
            }
            stream.Flush();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool TryWriteBinaryFrame(Stream stream, byte msgType, ushort flags, ReadOnlySpan<byte> payload) =>
        TryWriteBinaryFrameVersioned(stream, ProtocolVersion, msgType, flags, payload);

    private static void TryWriteErrorFrame(Stream stream, string code, string message)
    {
        byte[] bytes = JsonSerializer.SerializeToUtf8Bytes(
            new SubstrateErrorPayload(code, message),
            WinHandsJsonContext.Default.SubstrateErrorPayload);
        _ = TryWriteBinaryFrame(stream, FrameError, FlagNone, bytes);
    }

    private static bool TryWriteRpcOk(Stream stream, string id, string rawResultJson, ushort flags)
    {
        using var ms = new MemoryStream();
        using (var writer = new Utf8JsonWriter(ms))
        {
            writer.WriteStartObject();
            writer.WriteString("id", id);
            writer.WriteBoolean("ok", true);
            writer.WritePropertyName("result");
            string trimmed = rawResultJson.Trim();
            if (trimmed.Length == 0)
            {
                writer.WriteNullValue();
            }
            else if (trimmed.StartsWith('{') || trimmed.StartsWith('[') || trimmed == "true" || trimmed == "false" || trimmed == "null"
                || (trimmed.Length > 0 && (char.IsDigit(trimmed[0]) || trimmed[0] == '-'))
                || (trimmed.StartsWith('"') && trimmed.EndsWith('"')))
            {
                writer.WriteRawValue(trimmed, skipInputValidation: false);
            }
            else
            {
                writer.WriteStringValue(trimmed);
            }
            writer.WriteEndObject();
        }
        return TryWriteBinaryFrame(stream, FrameJsonRpcRes, flags, ms.ToArray());
    }

    private static bool TryWriteRpcError(Stream stream, string id, string errorMessage)
    {
        using var ms = new MemoryStream();
        using (var writer = new Utf8JsonWriter(ms))
        {
            writer.WriteStartObject();
            writer.WriteString("id", id);
            writer.WriteBoolean("ok", false);
            writer.WriteString("error", errorMessage);
            writer.WriteEndObject();
        }
        return TryWriteBinaryFrame(stream, FrameJsonRpcRes, FlagNone, ms.ToArray());
    }

    private static bool SkipsStdinRead(string verb) =>
        verb is "ping"
            or "version"
            or "wasapi-capture"
            or "notices-monitor"
            or "volume-get"
            or "gpu-vram"
            or "layout"
            or "game-state"
            or "clipboard-read"
            or "wasapi-check"
            or "wasapi-streams";

    private static JsonDocument ParsePayloadDocument(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return JsonDocument.Parse("{}");
        return JsonDocument.Parse(raw);
    }

    private static string ExtractRequestIdJson(string raw)
    {
        int limit = Math.Min(raw.Length, 1024);
        string slice = raw[..limit];
        int keyIdx = slice.IndexOf("\"id\"", StringComparison.Ordinal);
        if (keyIdx < 0) return "";
        int i = keyIdx + 4;
        while (i < limit && char.IsWhiteSpace(slice[i])) i++;
        if (i >= limit || slice[i] != ':') return "";
        i++;
        while (i < limit && char.IsWhiteSpace(slice[i])) i++;
        if (i >= limit) return "";
        if (slice[i] == '"')
        {
            int start = i + 1;
            int end = start;
            while (end < limit)
            {
                if (slice[end] == '\\') { end += 2; continue; }
                if (slice[end] == '"') return slice[start..end];
                end++;
            }
            return "";
        }
        int numStart = i;
        while (i < limit && (char.IsAsciiDigit(slice[i]) || slice[i] == '-')) i++;
        return i > numStart ? slice[numStart..i] : "";
    }

    private static int RunServeLoop()
    {
        string? line;
        while ((line = Console.In.ReadLine()) is not null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            string reqId = "";
            try
            {
                var req = JsonSerializer.Deserialize(line, WinHandsJsonContext.Default.RpcRequest);
                reqId = req?.id ?? "";
                var verb = req?.verb ?? "";
                var payload = req?.payload ?? JsonDocument.Parse("{}").RootElement;
                if (string.IsNullOrWhiteSpace(verb))
                {
                    WriteRpc(new RpcResponse(reqId, false, null, "Missing verb."));
                    continue;
                }
                var data = DispatchVerb(verb, payload);
                WriteRpc(new RpcResponse(reqId, true, data, null));
            }
            catch (Exception ex)
            {
                if (string.IsNullOrEmpty(reqId)) reqId = ExtractRequestIdJson(line);
                WriteRpc(new RpcResponse(reqId, false, null, ex.Message));
            }
        }
        return 0;
    }

    private static void WriteRpc(RpcResponse response)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(response, WinHandsJsonContext.Default.RpcResponse));
        Console.Out.Flush();
    }

    private static string DispatchVerb(string verb, JsonElement payload)
    {
        switch (verb)
        {
            case "ping":
            {
                var info = new PingResult(
                    true,
                    OperatingSystem.IsWindows() ? "win32" : Environment.OSVersion.Platform.ToString().ToLowerInvariant(),
                    RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant(),
                    true);
                return JsonSerializer.Serialize(info, WinHandsJsonContext.Default.PingResult);
            }
            case "version":
            {
                var ver = new VersionResult(
                    "win-hands-native",
                    "0.1.0",
                    OperatingSystem.IsWindows() ? "win32" : Environment.OSVersion.Platform.ToString().ToLowerInvariant());
                return JsonSerializer.Serialize(ver, WinHandsJsonContext.Default.VersionResult);
            }
        }

        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException($"Win32 verb '{verb}' requires Windows.");
        }

        return Win32Bridge.Dispatch(verb, payload);
    }
}

[SupportedOSPlatform("windows")]
internal static partial class Win32Bridge
{
    private const uint MouseEventMove = 0x0001;
    private const uint MouseEventLeftDown = 0x0002;
    private const uint MouseEventLeftUp = 0x0004;
    private const uint MouseEventRightDown = 0x0008;
    private const uint MouseEventRightUp = 0x0010;
    private const uint MouseEventMiddleDown = 0x0020;
    private const uint MouseEventMiddleUp = 0x0040;
    private const uint MouseEventWheel = 0x0800;
    private const uint MouseEventVirtualDesk = 0x4000;
    private const uint MouseEventAbsolute = 0x8000;
    private const uint KeyEventKeyUp = 0x0002;
    private const uint KeyEventUnicode = 0x0004;
    private const uint PwRenderFullContent = 0x00000002;
    private const uint WmClose = 0x0010;
    private const uint CfUnicodeText = 13;
    private const uint GmemMoveable = 0x0002;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)]
        public MOUSEINPUT mi;
        [FieldOffset(0)]
        public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    private static extern bool GetLayeredWindowAttributes(IntPtr hWnd, out uint colorKey, out byte alpha, out uint flags);

    [DllImport("user32.dll")]
    private static extern int GetWindowRgnBox(IntPtr hWnd, out RECT box);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hWnd, uint attribute, out int value, int size);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, char[] text, int count);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

    [DllImport("ole32.dll")]
    private static extern int CoCreateInstance(
        in Guid rclsid,
        IntPtr pUnkOuter,
        uint dwClsContext,
        in Guid riid,
        out IntPtr ppv);

    [DllImport("ole32.dll")]
    private static extern void CoTaskMemFree(IntPtr pv);

    [DllImport("oleaut32.dll")]
    private static extern void SysFreeString(IntPtr bstr);

    private const uint CoInitMultithreaded = 0x0;
    private const uint ClsCtxInprocServer = 0x1;
    private const uint ClsCtxAll = 0x17;
    private const int AudioFlowRender = 0;
    private const int AudioFlowCapture = 1;
    private const int AudioRoleConsole = 0;
    private const uint DeviceStateActive = 0x00000001;
    private const int AudioSessionStateActive = 1;
    private const int AudioClientShareModeShared = 0;
    private const uint AudioClientStreamFlagsLoopback = 0x00020000;
    private const uint AudioClientBufferFlagsSilent = 0x00000002;

    // UI Automation COM CLSID/IID (UIAutomationClient.h)
    private static readonly Guid ClsidCuiAutomation = new("ff48dba4-60ef-4201-aa87-54103eef594e");
    private static readonly Guid IidIuiAutomation = new("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee");

    // WASAPI CoreAudio COM CLSID/IIDs (mmdeviceapi.h / audiopolicy.h / audioclient.h)
    private static readonly Guid ClsidMmDeviceEnumerator = new("bcde0395-e52f-467c-8e3d-c4579291692e");
    private static readonly Guid IidMmDeviceEnumerator = new("a95664d2-9614-4f35-a746-de8db63617e6");
    private static readonly Guid IidAudioSessionManager2 = new("77aa99a0-1bd6-484f-8bc7-2c654c9a9b6f");
    private static readonly Guid IidAudioSessionControl2 = new("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d");
    private static readonly Guid IidAudioClient = new("1cb9ad4c-dbfa-4c32-b178-c2f568a703b2");
    private static readonly Guid IidAudioCaptureClient = new("c8adbd64-e71e-48a0-a4de-185c395cd317");
    private static readonly Guid IidAudioEndpointVolume = new("5cdf2c82-841e-4546-9722-0cf74078229a");

    // IUnknown::QueryInterface -> slot 0
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ComQueryInterfaceDelegate(IntPtr self, in Guid riid, out IntPtr ppvObject);

    // IUIAutomation::GetFocusedElement -> slot 8
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaGetFocusedElementDelegate(IntPtr self, out IntPtr ppElement);

    // IUIAutomationElement::get_CurrentControlType -> slot 21
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaElementGetIntDelegate(IntPtr self, out int retVal);

    // IUIAutomationElement::get_CurrentName -> slot 23
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaElementGetBstrDelegate(IntPtr self, out IntPtr bstrVal);

    // IMMDeviceEnumerator::EnumAudioEndpoints -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MmEnumAudioEndpointsDelegate(IntPtr self, int dataFlow, uint stateMask, out IntPtr ppDevices);

    // IMMDeviceEnumerator::GetDefaultAudioEndpoint -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MmGetDefaultAudioEndpointDelegate(IntPtr self, int dataFlow, int role, out IntPtr ppEndpoint);

    // IMMDeviceCollection::GetCount -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MmCollectionGetCountDelegate(IntPtr self, out uint pcDevices);

    // IMMDeviceCollection::Item -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MmCollectionItemDelegate(IntPtr self, uint nDevice, out IntPtr ppDevice);

    // IMMDevice::Activate -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MmDeviceActivateDelegate(IntPtr self, in Guid iid, uint clsCtx, IntPtr activationParams, out IntPtr ppInterface);

    // IAudioSessionManager2::GetSessionEnumerator -> slot 5
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionMgr2GetEnumDelegate(IntPtr self, out IntPtr ppSessionEnum);

    // IAudioSessionEnumerator::GetCount -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionEnumGetCountDelegate(IntPtr self, out int count);

    // IAudioSessionEnumerator::GetSession -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionEnumGetSessionDelegate(IntPtr self, int index, out IntPtr ppSession);

    // IAudioSessionControl::GetState -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionCtrlGetStateDelegate(IntPtr self, out int state);

    // IAudioSessionControl::GetDisplayName -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionCtrlGetDisplayNameDelegate(IntPtr self, out IntPtr pRetVal);

    // IAudioSessionControl2::GetProcessId -> slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionCtrl2GetPidDelegate(IntPtr self, out uint pid);

    // IAudioSessionControl2::IsSystemSoundsSession -> slot 15
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioSessionCtrl2IsSystemSoundsDelegate(IntPtr self);

    // IAudioEndpointVolume::SetMasterVolumeLevelScalar -> slot 7
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioEndpointVolumeSetMasterScalarDelegate(IntPtr self, float fLevel, IntPtr pguidEventContext);

    // IAudioEndpointVolume::GetMasterVolumeLevelScalar -> slot 9
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioEndpointVolumeGetMasterScalarDelegate(IntPtr self, out float pfLevel);

    // IAudioEndpointVolume::SetMute -> slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioEndpointVolumeSetMuteDelegate(IntPtr self, int bMute, IntPtr pguidEventContext);

    // IAudioEndpointVolume::GetMute -> slot 15
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioEndpointVolumeGetMuteDelegate(IntPtr self, out int pbMute);

    // IAudioClient::Initialize -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioClientInitializeDelegate(
        IntPtr self,
        int shareMode,
        uint streamFlags,
        long hnsBufferDuration,
        long hnsPeriodicity,
        IntPtr pFormat,
        IntPtr audioSessionGuid);

    // IAudioClient::GetMixFormat -> slot 8
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioClientGetMixFormatDelegate(IntPtr self, out IntPtr ppDeviceFormat);

    // IAudioClient::Start -> slot 10, Stop -> slot 11
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioClientSimpleDelegate(IntPtr self);

    // IAudioClient::GetService -> slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioClientGetServiceDelegate(IntPtr self, in Guid riid, out IntPtr ppv);

    // IAudioCaptureClient::GetBuffer -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioCaptureGetBufferDelegate(
        IntPtr self,
        out IntPtr ppData,
        out uint numFramesToRead,
        out uint dwFlags,
        out ulong devicePosition,
        out ulong qpcPosition);

    // IAudioCaptureClient::ReleaseBuffer -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioCaptureReleaseBufferDelegate(IntPtr self, uint numFramesRead);

    // IAudioCaptureClient::GetNextPacketSize -> slot 5
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AudioCaptureGetNextPacketSizeDelegate(IntPtr self, out uint numFramesInNextPacket);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);

    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, INPUT[] inputs, int structSize);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern bool LockWorkStation();

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);

    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern bool BitBlt(
        IntPtr hdcDest,
        int xDest,
        int yDest,
        int width,
        int height,
        IntPtr hdcSrc,
        int xSrc,
        int ySrc,
        uint rop);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(
        IntPtr hdc,
        IntPtr hbm,
        uint start,
        uint cLines,
        byte[] bits,
        ref BITMAPINFOHEADER header,
        uint usage);

    [DllImport("user32.dll")]
    private static extern bool OpenClipboard(IntPtr newOwner);

    [DllImport("user32.dll")]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll")]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll")]
    private static extern IntPtr GetClipboardData(uint format);

    [DllImport("user32.dll")]
    private static extern IntPtr SetClipboardData(uint format, IntPtr hMem);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalAlloc(uint flags, nuint bytes);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll")]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int state);

    // --- DXGI 1.4 (dxgi1_4.h) & DisplayConfig LUID-matched VRAM interop ---

    private const uint QdcOnlyActivePaths = 0x00000002;
    private const uint MonitorDefaultToPrimary = 0x00000001;
    private const int DisplayConfigDeviceInfoGetSourceName = 1;
    private const uint DxgiMemorySegmentGroupLocal = 0;
    private const uint DxgiAdapterFlagSoftware = 0x00000002;
    private const int MonitorInfoExWBytes = 104;
    private const int DisplayConfigPathInfoBytes = 72;
    private const int DisplayConfigModeInfoBytes = 64;
    private const int DisplayConfigSourceDeviceNameBytes = 84;

    // IID_IDXGIFactory4 = {1bc6ea02-ef36-464f-bf0c-21ca39e5168a}
    private static readonly Guid IidDxgiFactory4 = new("1bc6ea02-ef36-464f-bf0c-21ca39e5168a");
    // IID_IDXGIAdapter3 = {645967a4-1392-4310-a798-8053ce3e93fd}
    private static readonly Guid IidDxgiAdapter3 = new("645967a4-1392-4310-a798-8053ce3e93fd");

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID : IEquatable<LUID>
    {
        public uint LowPart;
        public int HighPart;

        public bool IsZero => LowPart == 0 && HighPart == 0;
        public bool Equals(LUID other) => LowPart == other.LowPart && HighPart == other.HighPart;
        public override bool Equals(object? obj) => obj is LUID other && Equals(other);
        public override int GetHashCode() => HashCode.Combine(LowPart, HighPart);
        public string FormatHex() => $"0x{unchecked((uint)HighPart):x8}:0x{LowPart:x8}";
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_QUERY_VIDEO_MEMORY_INFO
    {
        public ulong Budget;
        public ulong CurrentUsage;
        public ulong AvailableForReservation;
        public ulong CurrentReservation;
    }

    // COM vtable method delegates (strictly blittable primitives/IntPtr for NativeAOT safety):
    // IUnknown::Release -> slot 2
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint ComReleaseDelegate(IntPtr self);

    // IDXGIFactory4::EnumAdapterByLuid -> slot 26 (IUnknown[3] + IDXGIObject[4] + IDXGIFactory[5] + IDXGIFactory1[2] + IDXGIFactory2[11] + IDXGIFactory3[1])
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiFactory4EnumAdapterByLuidDelegate(
        IntPtr self,
        LUID adapterLuid,
        in Guid riid,
        out IntPtr ppvAdapter);

    // IDXGIAdapter1::GetDesc1 -> slot 10 (IUnknown[3] + IDXGIObject[4] + IDXGIAdapter[3])
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiAdapter1GetDesc1Delegate(
        IntPtr self,
        IntPtr pDesc);

    // IDXGIAdapter3::QueryVideoMemoryInfo -> slot 14 (IDXGIAdapter1[11] + IDXGIAdapter2[1] + RegisterHcp[1] + UnregisterHcp[1])
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiAdapter3QueryVideoMemoryInfoDelegate(
        IntPtr self,
        uint nodeIndex,
        uint memorySegmentGroup,
        out DXGI_QUERY_VIDEO_MEMORY_INFO pVideoMemoryInfo);

    [DllImport("dxgi.dll")]
    private static extern int CreateDXGIFactory1(in Guid riid, out IntPtr ppFactory);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, IntPtr lpmi);

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(
        uint flags,
        out uint numPathArrayElements,
        out uint numModeInfoArrayElements);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(
        uint flags,
        ref uint numPathArrayElements,
        IntPtr pathArray,
        ref uint numModeInfoArrayElements,
        IntPtr modeInfoArray,
        IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(IntPtr requestPacket);

    public static string Dispatch(string verb, JsonElement payload) => verb switch
    {
        "game-state" => HandleGameState(payload),
        "gpu-vram" => HandleGpuVram(payload),
        "lock" => LockWorkStation() ? "true" : "false",
        "layout" => HandleLayout(),
        "window-at" => HandleWindowAt(payload),
        "act" => HandleAct(payload),
        "controls" => HandleControls(payload),
        "press" => HandlePress(payload),
        "fill" => HandleFill(payload),
        "pointer" => HandlePointer(payload),
        "keys" => HandleKeys(payload),
        "type" => HandleType(payload),
        "scroll" => HandleScroll(payload),
        "capture" => HandleCapture(payload),
        "clipboard-read" => ReadClipboardText(),
        "clipboard-write" => WriteClipboardText(GetString(payload, "text")),
        "volume-get" => HandleVolumeGet(),
        "volume-set" => HandleVolumeSet(payload),
        "volume-mute" => HandleVolumeMute(payload),
        "media-control" => HandleMediaControl(payload),
        "wasapi-check" => "true",
        "wasapi-streams" => HandleWasapiStreams(),
        _ => throw new InvalidOperationException($"Unsupported Win32 bridge verb: {verb}"),
    };

    private static string HandleGameState(JsonElement payload)
    {
        _ = SHQueryUserNotificationState(out int code);
        string stateName = code switch
        {
            2 => "QUNS_BUSY",
            3 => "QUNS_RUNNING_D3D_FULL_SCREEN",
            4 => "QUNS_PRESENTATION_MODE",
            _ => "QUNS_ACCEPTS_NOTIFICATIONS",
        };
        var fg = GetForegroundWindow();
        _ = GetWindowThreadProcessId(fg, out uint pid);
        string procName = TryProcessName((int)pid);
        var vram = QueryActiveGpuVram(payload, fg);
        var result = new GameStateResult(
            code,
            stateName,
            procName,
            vram?.totalBytes,
            vram?.freeBytes,
            vram?.source,
            vram?.budgetBytes,
            vram?.currentUsageBytes,
            vram?.adapterLuid,
            vram?.vendor);
        return JsonSerializer.Serialize(result, WinHandsJsonContext.Default.GameStateResult);
    }

    private static string HandleGpuVram(JsonElement payload)
    {
        var fg = GetForegroundWindow();
        var vram = QueryActiveGpuVram(payload, fg);
        return vram is null
            ? "null"
            : JsonSerializer.Serialize(vram, WinHandsJsonContext.Default.VramStatusResult);
    }

    /// <summary>
    /// Queries dedicated VRAM budget and current usage via LUID-matched DXGI 1.4
    /// (<c>IDXGIFactory4::EnumAdapterByLuid</c> + <c>IDXGIAdapter3::QueryVideoMemoryInfo</c>)
    /// across NVIDIA, AMD Radeon, and Intel Arc without enumerating or waking sleeping
    /// hybrid-laptop dGPUs in D3 state. Falls back to <c>nvidia-smi</c> only when no active
    /// display LUID can be resolved (e.g. headless environments).
    /// </summary>
    private static VramStatusResult? QueryActiveGpuVram(JsonElement payload, IntPtr foregroundHwnd)
    {
        if (TryReadPayloadLuid(payload, out LUID explicitLuid))
        {
            // Strict LUID match requested: never fall back to nvidia-smi or enumerate other adapters,
            // ensuring sleeping hybrid-laptop dGPUs in D3 state are never woken.
            return QueryDxgiAdapter3ByLuid(explicitLuid);
        }

        if (TryResolveActiveDisplayAdapterLuid(foregroundHwnd, out LUID activeDisplayLuid))
        {
            var dxgi = QueryDxgiAdapter3ByLuid(activeDisplayLuid);
            if (dxgi is not null)
            {
                // Active LUID matched via DXGI 1.4: return immediately without calling
                // nvidia-smi or enumerating other adapters so sleeping D3 dGPUs stay asleep.
                return dxgi;
            }
        }

        return QueryNvidiaVram();
    }

    private static bool TryReadPayloadLuid(JsonElement payload, out LUID luid)
    {
        luid = default;
        if (payload.ValueKind != JsonValueKind.Object) return false;

        string luidStr = GetString(payload, "adapterLuid");
        if (!string.IsNullOrWhiteSpace(luidStr) && TryParseLuidString(luidStr, out luid))
        {
            return !luid.IsZero;
        }

        if (payload.TryGetProperty("luidLow", out var lowProp)
            && payload.TryGetProperty("luidHigh", out var highProp)
            && TryReadUInt32(lowProp, out uint low)
            && TryReadInt32(highProp, out int high))
        {
            luid = new LUID { LowPart = low, HighPart = high };
            return !luid.IsZero;
        }

        return false;
    }

    private static bool TryParseLuidString(string raw, out LUID luid)
    {
        luid = default;
        var parts = raw.Trim().Split(':');
        if (parts.Length != 2) return false;
        if (!TryParseHexOrDecUInt32(parts[0], out uint highBits)) return false;
        if (!TryParseHexOrDecUInt32(parts[1], out uint lowBits)) return false;
        luid = new LUID { HighPart = unchecked((int)highBits), LowPart = lowBits };
        return true;
    }

    private static bool TryParseHexOrDecUInt32(string text, out uint value)
    {
        string s = text.Trim();
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
        {
            return uint.TryParse(s[2..], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value);
        }
        if (s.StartsWith('-'))
        {
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out int signed))
            {
                value = unchecked((uint)signed);
                return true;
            }
            value = 0;
            return false;
        }
        return uint.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
    }

    private static bool TryReadUInt32(JsonElement el, out uint value)
    {
        if (el.ValueKind == JsonValueKind.Number && el.TryGetUInt32(out value)) return true;
        if (el.ValueKind == JsonValueKind.String && TryParseHexOrDecUInt32(el.GetString() ?? "", out value)) return true;
        value = 0;
        return false;
    }

    private static bool TryReadInt32(JsonElement el, out int value)
    {
        if (el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out value)) return true;
        if (el.ValueKind == JsonValueKind.String && TryParseHexOrDecUInt32(el.GetString() ?? "", out uint bits))
        {
            value = unchecked((int)bits);
            return true;
        }
        value = 0;
        return false;
    }

    /// <summary>
    /// Reads the kernel CCD active display topology (<c>QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS)</c>)
    /// to obtain the rendering adapter LUID for the foreground window's monitor (or primary active
    /// monitor). Because CCD reads kernel display state only, sleeping hybrid-laptop dGPUs in D3
    /// state are never powered on.
    /// </summary>
    private static bool TryResolveActiveDisplayAdapterLuid(IntPtr foregroundHwnd, out LUID adapterLuid)
    {
        adapterLuid = default;
        IntPtr monBuf = IntPtr.Zero;
        IntPtr pathsBuf = IntPtr.Zero;
        IntPtr modesBuf = IntPtr.Zero;
        IntPtr srcNameBuf = IntPtr.Zero;
        try
        {
            string? targetDeviceName = null;
            var hMon = MonitorFromWindow(foregroundHwnd, MonitorDefaultToPrimary);
            if (hMon != IntPtr.Zero)
            {
                monBuf = AllocZeroed(MonitorInfoExWBytes);
                Marshal.WriteInt32(monBuf, 0, MonitorInfoExWBytes);
                if (GetMonitorInfoW(hMon, monBuf))
                {
                    targetDeviceName = ReadUnicodeStringFromBuffer(monBuf + 40, 32);
                }
            }

            if (GetDisplayConfigBufferSizes(QdcOnlyActivePaths, out uint pathCount, out uint modeCount) != 0
                || pathCount == 0)
            {
                return false;
            }

            pathsBuf = AllocZeroed(checked((int)pathCount * DisplayConfigPathInfoBytes));
            modesBuf = AllocZeroed(checked((int)Math.Max(1u, modeCount) * DisplayConfigModeInfoBytes));
            if (QueryDisplayConfig(QdcOnlyActivePaths, ref pathCount, pathsBuf, ref modeCount, modesBuf, IntPtr.Zero) != 0
                || pathCount == 0)
            {
                return false;
            }

            srcNameBuf = AllocZeroed(DisplayConfigSourceDeviceNameBytes);
            LUID firstActiveLuid = default;
            for (int i = 0; i < pathCount; i++)
            {
                IntPtr pathPtr = pathsBuf + (i * DisplayConfigPathInfoBytes);
                var srcLuid = new LUID
                {
                    LowPart = unchecked((uint)Marshal.ReadInt32(pathPtr, 0)),
                    HighPart = Marshal.ReadInt32(pathPtr, 4),
                };
                uint sourceId = unchecked((uint)Marshal.ReadInt32(pathPtr, 8));
                if (srcLuid.IsZero) continue;
                if (firstActiveLuid.IsZero) firstActiveLuid = srcLuid;

                if (!string.IsNullOrEmpty(targetDeviceName))
                {
                    ZeroMemory(srcNameBuf, DisplayConfigSourceDeviceNameBytes);
                    Marshal.WriteInt32(srcNameBuf, 0, DisplayConfigDeviceInfoGetSourceName);
                    Marshal.WriteInt32(srcNameBuf, 4, DisplayConfigSourceDeviceNameBytes);
                    Marshal.WriteInt32(srcNameBuf, 8, unchecked((int)srcLuid.LowPart));
                    Marshal.WriteInt32(srcNameBuf, 12, srcLuid.HighPart);
                    Marshal.WriteInt32(srcNameBuf, 16, unchecked((int)sourceId));
                    if (DisplayConfigGetDeviceInfo(srcNameBuf) == 0)
                    {
                        string pathDevice = ReadUnicodeStringFromBuffer(srcNameBuf + 20, 32);
                        if (string.Equals(pathDevice, targetDeviceName, StringComparison.OrdinalIgnoreCase))
                        {
                            adapterLuid = srcLuid;
                            return true;
                        }
                    }
                }
            }

            if (!firstActiveLuid.IsZero)
            {
                adapterLuid = firstActiveLuid;
                return true;
            }
            return false;
        }
        catch
        {
            return false;
        }
        finally
        {
            FreeIfAllocated(srcNameBuf);
            FreeIfAllocated(modesBuf);
            FreeIfAllocated(pathsBuf);
            FreeIfAllocated(monBuf);
        }
    }

    /// <summary>
    /// Resolves the exact adapter for <paramref name="targetLuid"/> via <c>IDXGIFactory4::EnumAdapterByLuid</c>
    /// and queries <c>IDXGIAdapter3::QueryVideoMemoryInfo</c> (<c>DXGI_MEMORY_SEGMENT_GROUP_LOCAL</c>).
    /// Never enumerates other adapters, preserving D3 sleep state on hybrid laptops.
    /// </summary>
    private static VramStatusResult? QueryDxgiAdapter3ByLuid(LUID targetLuid)
    {
        IntPtr factory4 = IntPtr.Zero;
        IntPtr adapter3 = IntPtr.Zero;
        IntPtr descBuf = IntPtr.Zero;
        try
        {
            int hrFactory = CreateDXGIFactory1(in IidDxgiFactory4, out factory4);
            if (hrFactory < 0 || factory4 == IntPtr.Zero) return null;

            var enumByLuid = GetComMethod<DxgiFactory4EnumAdapterByLuidDelegate>(factory4, 26);
            int hrAdapter = enumByLuid(factory4, targetLuid, in IidDxgiAdapter3, out adapter3);
            if (hrAdapter < 0 || adapter3 == IntPtr.Zero) return null;

            // DXGI_ADAPTER_DESC1 layout (dxgi.h):
            //   0..255: WCHAR Description[128]
            //   256: UINT VendorId, 260: DeviceId, 264: SubSysId, 268: Revision
            //   272: SIZE_T DedicatedVideoMemory
            //   272 + ptrSize: SIZE_T DedicatedSystemMemory
            //   272 + 2*ptrSize: SIZE_T SharedSystemMemory
            //   272 + 3*ptrSize: LUID AdapterLuid (8 bytes)
            //   280 + 3*ptrSize: UINT Flags
            int ptrSize = IntPtr.Size;
            int descBytes = 288 + (3 * ptrSize);
            descBuf = AllocZeroed(descBytes);

            var getDesc1 = GetComMethod<DxgiAdapter1GetDesc1Delegate>(adapter3, 10);
            int hrDesc = getDesc1(adapter3, descBuf);
            if (hrDesc < 0) return null;

            string adapterName = ReadUnicodeStringFromBuffer(descBuf, 128);
            uint vendorId = unchecked((uint)Marshal.ReadInt32(descBuf, 256));
            ulong dedicatedU64 = ptrSize == 8
                ? unchecked((ulong)Marshal.ReadInt64(descBuf, 272))
                : unchecked((uint)Marshal.ReadInt32(descBuf, 272));
            int luidOffset = 272 + (3 * ptrSize);
            var descLuid = new LUID
            {
                LowPart = unchecked((uint)Marshal.ReadInt32(descBuf, luidOffset)),
                HighPart = Marshal.ReadInt32(descBuf, luidOffset + 4),
            };
            uint flags = unchecked((uint)Marshal.ReadInt32(descBuf, luidOffset + 8));

            // Strict LUID verification + reject software/WARP fallback adapters.
            if (!descLuid.Equals(targetLuid)) return null;
            if ((flags & DxgiAdapterFlagSoftware) != 0) return null;

            var queryVideoMem = GetComMethod<DxgiAdapter3QueryVideoMemoryInfoDelegate>(adapter3, 14);
            int hrMem = queryVideoMem(adapter3, 0, DxgiMemorySegmentGroupLocal, out var memInfo);
            if (hrMem < 0) return null;

            long dedicatedBytes = dedicatedU64 <= (ulong)long.MaxValue
                ? (long)dedicatedU64
                : long.MaxValue;
            long budgetBytes = memInfo.Budget <= (ulong)long.MaxValue
                ? (long)memInfo.Budget
                : long.MaxValue;
            long currentUsageBytes = memInfo.CurrentUsage <= (ulong)long.MaxValue
                ? (long)memInfo.CurrentUsage
                : long.MaxValue;

            long totalBytes = dedicatedBytes > 0 ? dedicatedBytes : budgetBytes;
            if (totalBytes <= 0) return null;

            long rawFreeBytes = memInfo.Budget > memInfo.CurrentUsage
                ? (long)Math.Min(memInfo.Budget - memInfo.CurrentUsage, (ulong)long.MaxValue)
                : 0L;
            long freeBytes = Math.Clamp(rawFreeBytes, 0L, totalBytes);

            string vendor = MapPciVendorId(vendorId);

            return new VramStatusResult(
                totalBytes: totalBytes,
                freeBytes: freeBytes,
                utilizationPercent: null,
                source: "dxgi",
                budgetBytes: budgetBytes,
                currentUsageBytes: currentUsageBytes,
                dedicatedVideoMemoryBytes: dedicatedBytes,
                adapterName: string.IsNullOrEmpty(adapterName) ? null : adapterName,
                vendor: vendor,
                adapterLuid: descLuid.FormatHex(),
                luidMatched: true);
        }
        catch
        {
            return null;
        }
        finally
        {
            FreeIfAllocated(descBuf);
            ReleaseComObject(adapter3);
            ReleaseComObject(factory4);
        }
    }

    private static IntPtr AllocZeroed(int byteCount)
    {
        IntPtr ptr = Marshal.AllocHGlobal(byteCount);
        ZeroMemory(ptr, byteCount);
        return ptr;
    }

    private static void ZeroMemory(IntPtr ptr, int byteCount)
    {
        for (int i = 0; i < byteCount; i++)
        {
            Marshal.WriteByte(ptr, i, 0);
        }
    }

    private static void FreeIfAllocated(IntPtr ptr)
    {
        if (ptr != IntPtr.Zero) Marshal.FreeHGlobal(ptr);
    }

    private static string ReadUnicodeStringFromBuffer(IntPtr ptr, int maxChars)
    {
        string raw = Marshal.PtrToStringUni(ptr, maxChars) ?? "";
        int nul = raw.IndexOf('\0');
        if (nul >= 0) raw = raw[..nul];
        return raw.Trim();
    }

    private static TDelegate GetComMethod<TDelegate>(IntPtr comObject, int vtableSlot)
        where TDelegate : Delegate
    {
        IntPtr vtable = Marshal.ReadIntPtr(comObject);
        IntPtr fnPtr = Marshal.ReadIntPtr(vtable, vtableSlot * IntPtr.Size);
        return Marshal.GetDelegateForFunctionPointer<TDelegate>(fnPtr);
    }

    private static void ReleaseComObject(IntPtr comObject)
    {
        if (comObject == IntPtr.Zero) return;
        try
        {
            var release = GetComMethod<ComReleaseDelegate>(comObject, 2);
            _ = release(comObject);
        }
        catch
        {
            // Ignore cleanup errors on already-torn-down COM objects.
        }
    }

    private static string MapPciVendorId(uint vendorId) => vendorId switch
    {
        0x10DE => "nvidia",
        0x1002 => "amd",
        0x8086 => "intel",
        _ => "other",
    };

    private static VramStatusResult? QueryNvidiaVram()
    {
        try
        {
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = "nvidia-smi",
                Arguments = "--query-gpu=memory.total,memory.free,utilization.gpu --format=csv,noheader,nounits",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (proc is null) return null;
            string line = proc.StandardOutput.ReadLine() ?? "";
            proc.WaitForExit(2000);
            if (proc.ExitCode != 0 || string.IsNullOrWhiteSpace(line)) return null;
            var parts = line.Split(',');
            if (parts.Length < 2) return null;
            const long mib = 1024L * 1024L;
            if (!long.TryParse(parts[0].Trim(), out long totalMb)) return null;
            if (!long.TryParse(parts[1].Trim(), out long freeMb)) return null;
            double? util = parts.Length >= 3 && double.TryParse(parts[2].Trim(), out double u) ? u : null;
            return new VramStatusResult(totalMb * mib, freeMb * mib, util, "nvml");
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Whether a window is open but not drawn: a suspended store app, or one on another virtual
    /// desktop. <c>IsWindowVisible</c> is true for these.
    /// </summary>
    private static bool IsCloaked(IntPtr hwnd)
    {
        try
        {
            const uint DwmwaCloaked = 14;
            return DwmGetWindowAttribute(hwnd, DwmwaCloaked, out int cloaked, sizeof(int)) == 0 && cloaked != 0;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Whether what lies beneath a window may be on show through it. Game and driver overlays are
    /// listed like any window, often as big as the screen. Only a framed window that Windows itself
    /// paints solid certainly hides what it covers; when that cannot be told, the answer is yes.
    /// </summary>
    private static bool MayBeSeenThrough(IntPtr hwnd)
    {
        const int GwlStyle = -16, GwlExStyle = -20;
        const int WsCaption = 0x00C00000, WsThickFrame = 0x00040000;
        const int WsExTransparent = 0x20, WsExLayered = 0x80000, WsExNoRedirectionBitmap = 0x200000;
        const int ComplexRegion = 3;
        const uint LwaAlpha = 2;
        try
        {
            if ((GetWindowLong(hwnd, GwlStyle) & (WsCaption | WsThickFrame)) == 0) return true;
            int style = GetWindowLong(hwnd, GwlExStyle);
            if ((style & (WsExTransparent | WsExNoRedirectionBitmap)) != 0) return true;
            if (GetWindowRgnBox(hwnd, out _) == ComplexRegion) return true;
            if ((style & WsExLayered) == 0) return false;
            bool solid = GetLayeredWindowAttributes(hwnd, out _, out byte alpha, out uint flags)
                && flags == LwaAlpha
                && alpha == 255;
            return !solid;
        }
        catch
        {
            return true;
        }
    }

    private static string HandleLayout()
    {
        var fg = GetForegroundWindow();
        var items = new List<WindowRectItem>();
        var titleBuf = new char[512];

        EnumWindows((hwnd, lParam) =>
        {
            if (!IsWindowVisible(hwnd)) return true;
            int len = GetWindowText(hwnd, titleBuf, titleBuf.Length);
            if (len <= 0) return true;
            if (!GetWindowRect(hwnd, out var rect)) return true;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            if (w <= 0 || h <= 0) return true;

            _ = GetWindowThreadProcessId(hwnd, out uint pid);
            uint dpi = 96;
            try
            {
                dpi = GetDpiForWindow(hwnd);
            }
            catch
            {
                dpi = 96;
            }
            double dpiScale = dpi > 0 ? Math.Round(dpi / 96.0, 3) : 1.0;

            items.Add(new WindowRectItem(
                hwnd.ToInt64().ToString(),
                new string(titleBuf, 0, len),
                TryProcessName((int)pid),
                hwnd == fg,
                IsIconic(hwnd) || IsCloaked(hwnd),
                (int)pid,
                false,
                false,
                dpiScale,
                rect.Left,
                rect.Top,
                w,
                h,
                MayBeSeenThrough(hwnd)));
            return true;
        }, IntPtr.Zero);

        int deskX = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
        int deskY = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
        int deskW = Math.Max(1, GetSystemMetrics(78)); // SM_CXVIRTUALSCREEN
        int deskH = Math.Max(1, GetSystemMetrics(79)); // SM_CYVIRTUALSCREEN
        return JsonSerializer.Serialize(
            new DesktopLayoutResult(items.ToArray(), deskW, deskH, deskX, deskY),
            WinHandsJsonContext.Default.DesktopLayoutResult);
    }

    private static string HandleWindowAt(JsonElement payload)
    {
        int x = GetInt(payload, "x");
        int y = GetInt(payload, "y");
        var raw = WindowFromPoint(new POINT { X = x, Y = y });
        if (raw == IntPtr.Zero) return "null";
        var root = GetAncestor(raw, 2); // GA_ROOT
        if (root == IntPtr.Zero) root = raw;
        var titleBuf = new char[512];
        int len = GetWindowText(root, titleBuf, titleBuf.Length);
        _ = GetWindowThreadProcessId(root, out uint pid);
        var res = new WindowAtResult(
            root.ToInt64().ToString(),
            TryProcessName((int)pid),
            len > 0 ? new string(titleBuf, 0, len) : "");
        return JsonSerializer.Serialize(res, WinHandsJsonContext.Default.WindowAtResult);
    }

    private static string HandleAct(JsonElement payload)
    {
        if (!long.TryParse(GetString(payload, "id"), out long handle)) return "false";
        var hwnd = new IntPtr(handle);
        string action = GetString(payload, "action");
        bool ok = action switch
        {
            "focus" => SetForegroundWindow(hwnd),
            "minimize" => ShowWindow(hwnd, 6),
            "maximize" => ShowWindow(hwnd, 3),
            "close" => PostMessage(hwnd, WmClose, IntPtr.Zero, IntPtr.Zero),
            _ => false,
        };
        return ok ? "true" : "false";
    }

    private static string HandlePointer(JsonElement payload)
    {
        AssertShmHidAllowed();
        string expected = GetString(payload, "expectedWindowId");
        if (!string.IsNullOrEmpty(expected))
        {
            var fg = GetForegroundWindow().ToInt64().ToString();
            if (fg != expected) throw new InvalidOperationException("Foreground window changed before SendInput.");
        }

        double nx = GetDouble(payload, "x");
        double ny = GetDouble(payload, "y");
        if (!double.IsFinite(nx) || !double.IsFinite(ny))
            throw new InvalidOperationException("Pointer coordinates must be finite.");
        // MouseEventAbsolute | MouseEventVirtualDesk maps [0..65535] linearly across the entire
        // virtual desktop [SM_XVIRTUALSCREEN, SM_XVIRTUALSCREEN + SM_CXVIRTUALSCREEN).
        double clampedNx = Math.Clamp(nx, 0.0, 1.0);
        double clampedNy = Math.Clamp(ny, 0.0, 1.0);
        int dx = Math.Clamp((int)Math.Round(clampedNx * 65535.0), 0, 65535);
        int dy = Math.Clamp((int)Math.Round(clampedNy * 65535.0), 0, 65535);

        int size = Marshal.SizeOf<INPUT>();
        var move = new INPUT[1];
        move[0].type = 0;
        move[0].u.mi.dx = dx;
        move[0].u.mi.dy = dy;
        move[0].u.mi.dwFlags = MouseEventAbsolute | MouseEventVirtualDesk | MouseEventMove;
        move[0].u.mi.dwExtraInfo = AstraMagicTag;
        AssertShmHidAllowed();
        _ = SendInput(1, move, size);

        string button = GetString(payload, "button");
        if (!string.IsNullOrEmpty(button))
        {
            uint down = button switch { "right" => MouseEventRightDown, "middle" => MouseEventMiddleDown, _ => MouseEventLeftDown };
            uint up = button switch { "right" => MouseEventRightUp, "middle" => MouseEventMiddleUp, _ => MouseEventLeftUp };
            int clicks = Math.Clamp(GetInt(payload, "clicks", 1), 1, 3);
            for (int c = 0; c < clicks; c++)
            {
                AssertShmHidAllowed();
                var click = new INPUT[2];
                click[0].type = 0;
                click[0].u.mi.dwFlags = down;
                click[0].u.mi.dwExtraInfo = AstraMagicTag;
                click[1].type = 0;
                click[1].u.mi.dwFlags = up;
                click[1].u.mi.dwExtraInfo = AstraMagicTag;
                _ = SendInput(2, click, size);
            }
        }
        return "true";
    }

    private static string HandleKeys(JsonElement payload)
    {
        AssertShmHidAllowed();
        var vks = new List<ushort>();
        if (payload.TryGetProperty("keys", out var keysProp) && keysProp.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in keysProp.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String)
                    throw new InvalidOperationException("Key token must be a string.");
                string token = item.GetString() ?? "";
                ushort vk = ResolveVk(token);
                if (vk == 0)
                    throw new InvalidOperationException($"Unsupported Windows key token \"{token}\".");
                vks.Add(vk);
            }
        }
        if (vks.Count > 0)
        {
            int times = Math.Clamp(GetInt(payload, "times", 1), 1, 30);
            for (int t = 0; t < times; t++)
            {
                AssertShmHidAllowed();
                for (int i = 0; i < vks.Count; i++) SendVk(vks[i], false);
                for (int i = vks.Count - 1; i >= 0; i--) SendVk(vks[i], true);
            }
        }
        return "true";
    }

    private static string HandleType(JsonElement payload)
    {
        AssertShmHidAllowed();
        string text = GetString(payload, "text");
        if (text.Length > 0)
        {
            var inputs = new INPUT[text.Length * 2];
            int idx = 0;
            foreach (char ch in text)
            {
                inputs[idx].type = 1;
                inputs[idx].u.ki.wScan = ch;
                inputs[idx].u.ki.dwFlags = KeyEventUnicode;
                inputs[idx].u.ki.dwExtraInfo = AstraMagicTag;
                idx++;
                inputs[idx].type = 1;
                inputs[idx].u.ki.wScan = ch;
                inputs[idx].u.ki.dwFlags = KeyEventUnicode | KeyEventKeyUp;
                inputs[idx].u.ki.dwExtraInfo = AstraMagicTag;
                idx++;
            }
            AssertShmHidAllowed();
            _ = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
        }
        return "true";
    }

    private static string HandleScroll(JsonElement payload)
    {
        AssertShmHidAllowed();
        int notches = Math.Clamp(GetInt(payload, "notches"), -20, 20);
        var input = new INPUT[1];
        input[0].type = 0;
        input[0].u.mi.dwFlags = MouseEventWheel;
        input[0].u.mi.mouseData = unchecked((uint)(-120 * notches));
        input[0].u.mi.dwExtraInfo = AstraMagicTag;
        _ = SendInput(1, input, Marshal.SizeOf<INPUT>());
        return "true";
    }

    private static string HandleCapture(JsonElement payload)
    {
        string outPath = GetString(payload, "outPath");
        if (string.IsNullOrWhiteSpace(outPath)) throw new InvalidOperationException("Missing capture outPath.");
        string windowId = GetString(payload, "windowId");

        int w;
        int h;
        int srcX = 0;
        int srcY = 0;
        IntPtr targetHwnd = IntPtr.Zero;
        if (!string.IsNullOrEmpty(windowId) && long.TryParse(windowId, out long rawId))
        {
            targetHwnd = new IntPtr(rawId);
            if (!GetWindowRect(targetHwnd, out var rect))
                throw new InvalidOperationException("Target window unavailable for capture.");
            w = Math.Max(1, rect.Right - rect.Left);
            h = Math.Max(1, rect.Bottom - rect.Top);
        }
        else
        {
            srcX = GetSystemMetrics(76);
            srcY = GetSystemMetrics(77);
            w = Math.Max(1, GetSystemMetrics(78));
            h = Math.Max(1, GetSystemMetrics(79));
        }

        IntPtr screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) throw new InvalidOperationException("Failed to open screen DC.");
        IntPtr memDc = CreateCompatibleDC(screenDc);
        IntPtr bitmap = CreateCompatibleBitmap(screenDc, w, h);
        IntPtr old = SelectObject(memDc, bitmap);
        try
        {
            if (targetHwnd != IntPtr.Zero)
            {
                _ = PrintWindow(targetHwnd, memDc, PwRenderFullContent);
            }
            else
            {
                _ = BitBlt(memDc, 0, 0, w, h, screenDc, srcX, srcY, 0x00CC0020);
            }

            var bi = new BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
                biWidth = w,
                biHeight = -h, // top-down BGRA
                biPlanes = 1,
                biBitCount = 32,
                biCompression = 0,
            };
            byte[] bgra = new byte[w * h * 4];
            _ = GetDIBits(memDc, bitmap, 0, (uint)h, bgra, ref bi, 0);
            WritePng(outPath, w, h, bgra);
        }
        finally
        {
            _ = SelectObject(memDc, old);
            _ = DeleteObject(bitmap);
            _ = DeleteDC(memDc);
            _ = ReleaseDC(IntPtr.Zero, screenDc);
        }
        return "true";
    }

    private static string ReadClipboardText()
    {
        if (!OpenClipboard(IntPtr.Zero)) return "";
        try
        {
            var hMem = GetClipboardData(CfUnicodeText);
            if (hMem == IntPtr.Zero) return "";
            var ptr = GlobalLock(hMem);
            if (ptr == IntPtr.Zero) return "";
            try
            {
                return Marshal.PtrToStringUni(ptr) ?? "";
            }
            finally
            {
                _ = GlobalUnlock(hMem);
            }
        }
        finally
        {
            _ = CloseClipboard();
        }
    }

    private static string WriteClipboardText(string text)
    {
        if (!OpenClipboard(IntPtr.Zero)) return "false";
        try
        {
            _ = EmptyClipboard();
            byte[] utf16 = Encoding.Unicode.GetBytes(text + "\0");
            var hMem = GlobalAlloc(GmemMoveable, (nuint)utf16.Length);
            if (hMem == IntPtr.Zero) return "false";
            var ptr = GlobalLock(hMem);
            if (ptr == IntPtr.Zero) return "false";
            try
            {
                Marshal.Copy(utf16, 0, ptr, utf16.Length);
            }
            finally
            {
                _ = GlobalUnlock(hMem);
            }
            _ = SetClipboardData(CfUnicodeText, hMem);
            return "true";
        }
        finally
        {
            _ = CloseClipboard();
        }
    }

    private static T WithDefaultAudioEndpointVolume<T>(Func<IntPtr, T> action)
    {
        IntPtr enumerator = IntPtr.Zero;
        IntPtr device = IntPtr.Zero;
        IntPtr endpointVolume = IntPtr.Zero;
        try
        {
            EnsureComInitialized();
            int hr = CoCreateInstance(in ClsidMmDeviceEnumerator, IntPtr.Zero, ClsCtxAll, in IidMmDeviceEnumerator, out enumerator);
            if (hr < 0 || enumerator == IntPtr.Zero)
            {
                throw new InvalidOperationException($"Failed to create MMDeviceEnumerator (0x{hr:X8}).");
            }
            var getDefault = GetComMethod<MmGetDefaultAudioEndpointDelegate>(enumerator, 4);
            hr = getDefault(enumerator, AudioFlowRender, 1 /* eMultimedia */, out device);
            if (hr < 0 || device == IntPtr.Zero)
            {
                throw new InvalidOperationException($"Failed to get default audio render endpoint (0x{hr:X8}).");
            }
            var activate = GetComMethod<MmDeviceActivateDelegate>(device, 3);
            hr = activate(device, in IidAudioEndpointVolume, ClsCtxAll, IntPtr.Zero, out endpointVolume);
            if (hr < 0 || endpointVolume == IntPtr.Zero)
            {
                throw new InvalidOperationException($"Failed to activate IAudioEndpointVolume (0x{hr:X8}).");
            }
            return action(endpointVolume);
        }
        finally
        {
            ReleaseComObject(endpointVolume);
            ReleaseComObject(device);
            ReleaseComObject(enumerator);
        }
    }

    private static VolumeStateResult ReadEndpointVolumeState(IntPtr endpointVolume)
    {
        var getScalar = GetComMethod<AudioEndpointVolumeGetMasterScalarDelegate>(endpointVolume, 9);
        int hrVol = getScalar(endpointVolume, out float scalar);
        if (hrVol < 0)
        {
            throw new InvalidOperationException($"GetMasterVolumeLevelScalar failed (0x{hrVol:X8}).");
        }
        var getMute = GetComMethod<AudioEndpointVolumeGetMuteDelegate>(endpointVolume, 15);
        int hrMute = getMute(endpointVolume, out int muted);
        if (hrMute < 0)
        {
            throw new InvalidOperationException($"GetMute failed (0x{hrMute:X8}).");
        }
        int pct = Math.Clamp((int)Math.Round(Math.Clamp(scalar, 0f, 1f) * 100.0), 0, 100);
        return new VolumeStateResult(pct, muted != 0);
    }

    private static string HandleVolumeGet()
    {
        var state = WithDefaultAudioEndpointVolume(ReadEndpointVolumeState);
        return JsonSerializer.Serialize(state, WinHandsJsonContext.Default.VolumeStateResult);
    }

    private static string HandleVolumeSet(JsonElement payload)
    {
        int pct = Math.Clamp(GetInt(payload, "percent", 50), 0, 100);
        float targetScalar = pct / 100.0f;
        var state = WithDefaultAudioEndpointVolume(endpointVolume =>
        {
            var setScalar = GetComMethod<AudioEndpointVolumeSetMasterScalarDelegate>(endpointVolume, 7);
            int hr = setScalar(endpointVolume, targetScalar, IntPtr.Zero);
            if (hr < 0)
            {
                throw new InvalidOperationException($"SetMasterVolumeLevelScalar failed (0x{hr:X8}).");
            }
            return ReadEndpointVolumeState(endpointVolume);
        });
        return JsonSerializer.Serialize(state, WinHandsJsonContext.Default.VolumeStateResult);
    }

    private static string HandleVolumeMute(JsonElement payload)
    {
        bool muted = GetBool(payload, "muted");
        var state = WithDefaultAudioEndpointVolume(endpointVolume =>
        {
            var setMute = GetComMethod<AudioEndpointVolumeSetMuteDelegate>(endpointVolume, 14);
            int hr = setMute(endpointVolume, muted ? 1 : 0, IntPtr.Zero);
            if (hr < 0)
            {
                throw new InvalidOperationException($"SetMute failed (0x{hr:X8}).");
            }
            return ReadEndpointVolumeState(endpointVolume);
        });
        return JsonSerializer.Serialize(state, WinHandsJsonContext.Default.VolumeStateResult);
    }

    private static string HandleMediaControl(JsonElement payload)
    {
        ushort vk = GetString(payload, "action") switch
        {
            "play" or "pause" or "play_pause" => 0xB3,
            "next" => 0xB0,
            "previous" => 0xB1,
            _ => 0,
        };
        if (vk > 0)
        {
            SendVk(vk, false);
            SendVk(vk, true);
        }
        return "null";
    }

    private static string ResolveAudioStreamMediaName(string app, string streamName)
    {
        string trimmed = streamName.Trim();
        // Indirect Windows MUI resource paths (e.g. "@%SystemRoot%\System32\AudioSrv.Dll,-202")
        // are not user-readable titles; fall back to the active session's process name.
        if (string.IsNullOrEmpty(trimmed) || trimmed.StartsWith('@'))
        {
            var (safeFallback, _) = RedactPrivateWindowTitle(app, app);
            return string.IsNullOrEmpty(safeFallback) ? app : safeFallback;
        }
        var (safeName, _) = RedactPrivateWindowTitle(app, trimmed);
        return string.IsNullOrEmpty(safeName) ? app : safeName;
    }

    private static string HandleWasapiStreams()
    {
        int selfPid = Environment.ProcessId;
        var excludePids = new HashSet<int>();
        var seenPids = new HashSet<int>();
        var list = new List<AudioStreamResult>();

        IntPtr enumerator = IntPtr.Zero;
        try
        {
            EnsureComInitialized();
            int hr = CoCreateInstance(in ClsidMmDeviceEnumerator, IntPtr.Zero, ClsCtxAll, in IidMmDeviceEnumerator, out enumerator);
            if (hr >= 0 && enumerator != IntPtr.Zero)
            {
                CollectActiveWasapiSessions(enumerator, AudioFlowRender, selfPid, excludePids, (pid, app, streamName) =>
                {
                    if (list.Count >= 32 || !seenPids.Add(pid)) return;
                    string safeApp = string.IsNullOrWhiteSpace(app) ? "unknown" : app;
                    string mediaName = ResolveAudioStreamMediaName(safeApp, streamName);
                    list.Add(new AudioStreamResult(pid.ToString(CultureInfo.InvariantCulture), safeApp, mediaName));
                });
            }
        }
        catch
        {
            // Return empty array when WASAPI COM activation is unavailable (e.g. non-Windows hosts).
        }
        finally
        {
            ReleaseComObject(enumerator);
        }

        return JsonSerializer.Serialize(list.ToArray(), WinHandsJsonContext.Default.AudioStreamResultArray);
    }

    private static bool _comInitialized;

    private static void EnsureComInitialized()
    {
        if (_comInitialized) return;
        _ = CoInitializeEx(IntPtr.Zero, CoInitMultithreaded);
        _comInitialized = true;
    }

    private static (string safeTitle, bool redacted) RedactPrivateWindowTitle(string app, string title)
    {
        string appLower = app.Trim().ToLowerInvariant();
        string titleLower = title.Trim().ToLowerInvariant();

        ReadOnlySpan<string> sensitiveApps =
        [
            "keepass", "1password", "bitwarden", "enpass", "dashlane", "lastpass",
            "credentialuibroker", "consent", "lockapp", "gpg", "pinentry"
        ];
        ReadOnlySpan<string> sensitiveTitleTokens =
        [
            "incognito", "inprivate", "private browsing", "private window", "password",
            "passphrase", "two-factor", "2fa", "one-time", "authenticator", "sign in",
            "log in", "login", "credit card", "checkout", "secret", "api key", "private key",
            "seed phrase", "recovery code", "wallet"
        ];

        foreach (string tok in sensitiveApps)
        {
            if (appLower.Contains(tok, StringComparison.Ordinal))
            {
                return ("[REDACTED]", true);
            }
        }
        foreach (string tok in sensitiveTitleTokens)
        {
            if (titleLower.Contains(tok, StringComparison.Ordinal))
            {
                return ("[REDACTED]", true);
            }
        }

        string sanitized = title.Trim();
        bool modified = false;
        int qIdx = sanitized.IndexOf('?');
        if (qIdx >= 0 && (sanitized[..qIdx].Contains("://", StringComparison.Ordinal) || sanitized[qIdx..].Contains('=')))
        {
            sanitized = sanitized[..qIdx] + "?[redacted]";
            modified = true;
        }
        if (sanitized.Contains('@'))
        {
            string[] tokens = sanitized.Split(' ');
            for (int i = 0; i < tokens.Length; i++)
            {
                if (tokens[i].Contains('@') && tokens[i].Length >= 3)
                {
                    tokens[i] = "[email]";
                    modified = true;
                }
            }
            sanitized = string.Join(' ', tokens);
        }
        if (sanitized.Length > 120)
        {
            sanitized = sanitized[..120];
            modified = true;
        }
        return (sanitized, modified);
    }

    private static string MapUiaControlType(int controlTypeId) => controlTypeId switch
    {
        50000 => "button",
        50001 => "calendar",
        50002 => "checkbox",
        50003 => "combobox",
        50004 => "edit",
        50005 => "hyperlink",
        50006 => "image",
        50007 => "listitem",
        50008 => "list",
        50009 => "menu",
        50010 => "menubar",
        50011 => "menuitem",
        50012 => "progressbar",
        50013 => "radiobutton",
        50014 => "scrollbar",
        50015 => "slider",
        50016 => "spinner",
        50017 => "statusbar",
        50018 => "tab",
        50019 => "tabitem",
        50020 => "text",
        50021 => "toolbar",
        50022 => "tooltip",
        50023 => "tree",
        50024 => "treeitem",
        50025 => "custom",
        50026 => "group",
        50027 => "thumb",
        50028 => "datagrid",
        50029 => "dataitem",
        50030 => "document",
        50031 => "splitbutton",
        50032 => "window",
        50033 => "pane",
        50034 => "header",
        50035 => "headeritem",
        50036 => "table",
        50037 => "titlebar",
        50038 => "separator",
        50039 => "semanticzoom",
        50040 => "appbar",
        _ => $"uia_{controlTypeId}",
    };

    private static FocusedElementInfoResult? QueryUiaFocusedElement(bool windowRedacted)
    {
        IntPtr uia = IntPtr.Zero;
        IntPtr elem = IntPtr.Zero;
        try
        {
            EnsureComInitialized();
            int hr = CoCreateInstance(in ClsidCuiAutomation, IntPtr.Zero, ClsCtxInprocServer, in IidIuiAutomation, out uia);
            if (hr < 0 || uia == IntPtr.Zero) return null;

            var getFocused = GetComMethod<UiaGetFocusedElementDelegate>(uia, 8);
            if (getFocused(uia, out elem) < 0 || elem == IntPtr.Zero) return null;

            // Fail-closed security check: query CurrentIsPassword BEFORE ever reading CurrentName!
            var getIsPassword = GetComMethod<UiaElementGetIntDelegate>(elem, 35);
            int hrPassword = getIsPassword(elem, out int isPassword);
            if (hrPassword < 0)
            {
                // Fail-closed: if CurrentIsPassword cannot be verified, never read CurrentName.
                var getCtrlTypeFail = GetComMethod<UiaElementGetIntDelegate>(elem, 21);
                string failRole = getCtrlTypeFail(elem, out int failCtrlType) >= 0 ? MapUiaControlType(failCtrlType) : "unknown";
                return new FocusedElementInfoResult(failRole, null, true);
            }
            if (isPassword != 0)
            {
                return new FocusedElementInfoResult("password", null, true);
            }

            var getCtrlType = GetComMethod<UiaElementGetIntDelegate>(elem, 21);
            string role = getCtrlType(elem, out int ctrlType) >= 0 ? MapUiaControlType(ctrlType) : "unknown";

            if (windowRedacted)
            {
                return new FocusedElementInfoResult(role, null, true);
            }

            string? name = null;
            bool nameRedacted = false;
            var getName = GetComMethod<UiaElementGetBstrDelegate>(elem, 23);
            if (getName(elem, out IntPtr bstr) >= 0 && bstr != IntPtr.Zero)
            {
                try
                {
                    string rawName = Marshal.PtrToStringBSTR(bstr);
                    var (safeName, wasNameRedacted) = RedactPrivateWindowTitle("", rawName);
                    nameRedacted = wasNameRedacted;
                    name = wasNameRedacted ? null : (string.IsNullOrWhiteSpace(safeName) ? null : safeName);
                }
                finally
                {
                    SysFreeString(bstr);
                }
            }

            return new FocusedElementInfoResult(role, name, nameRedacted);
        }
        catch
        {
            return null;
        }
        finally
        {
            ReleaseComObject(elem);
            ReleaseComObject(uia);
        }
    }

    public static CursorAndWindowResult QueryCursorAndWindow()
    {
        bool hasCursor = GetCursorPos(out var pt);
        var cursor = new CursorPointResult(hasCursor ? pt.X : 0, hasCursor ? pt.Y : 0, hasCursor);

        var fg = GetForegroundWindow();
        ActiveWindowInfoResult? winInfo = null;
        bool redacted = false;
        if (fg != IntPtr.Zero)
        {
            var titleBuf = new char[512];
            int len = GetWindowText(fg, titleBuf, titleBuf.Length);
            _ = GetWindowThreadProcessId(fg, out uint pid);
            string app = TryProcessName((int)pid);
            string rawTitle = len > 0 ? new string(titleBuf, 0, len) : "";
            var (safeTitle, wasRedacted) = RedactPrivateWindowTitle(app, rawTitle);
            redacted = wasRedacted;
            winInfo = new ActiveWindowInfoResult(fg.ToInt64().ToString(), app, safeTitle, (int)pid);
        }

        var focused = QueryUiaFocusedElement(redacted);
        return new CursorAndWindowResult(cursor, winInfo, focused, redacted || (focused?.redacted == true), "win32-uia");
    }

    public static MediaStateResult QueryMediaAndMicState(HashSet<int> excludePids)
    {
        int selfPid = Environment.ProcessId;
        var micClients = new List<MicActiveClientResult>();
        var renderPlayers = new List<MediaPlayerInfoResult>();
        var seenMicPids = new HashSet<int>();
        var seenRenderPids = new HashSet<int>();

        IntPtr enumerator = IntPtr.Zero;
        try
        {
            EnsureComInitialized();
            int hr = CoCreateInstance(in ClsidMmDeviceEnumerator, IntPtr.Zero, ClsCtxAll, in IidMmDeviceEnumerator, out enumerator);
            if (hr < 0 || enumerator == IntPtr.Zero)
            {
                return new MediaStateResult(false, [], false, [], "unavailable");
            }

            CollectActiveWasapiSessions(enumerator, AudioFlowCapture, selfPid, excludePids, (pid, app, streamName) =>
            {
                if (seenMicPids.Add(pid))
                {
                    micClients.Add(new MicActiveClientResult(pid, app, streamName));
                }
            });

            CollectActiveWasapiSessions(enumerator, AudioFlowRender, selfPid, excludePids, (pid, app, _) =>
            {
                if (seenRenderPids.Add(pid))
                {
                    renderPlayers.Add(new MediaPlayerInfoResult(app, "Playing"));
                }
            });

            return new MediaStateResult(
                mediaPlaying: renderPlayers.Count > 0,
                players: renderPlayers.ToArray(),
                micActive: micClients.Count > 0,
                micActiveClients: micClients.ToArray(),
                source: "wasapi-gsmtc");
        }
        catch
        {
            return new MediaStateResult(false, [], false, [], "unavailable");
        }
        finally
        {
            ReleaseComObject(enumerator);
        }
    }

    private static void CollectActiveWasapiSessions(
        IntPtr enumerator,
        int dataFlow,
        int selfPid,
        HashSet<int> excludePids,
        Action<int, string, string> onActive)
    {
        IntPtr collection = IntPtr.Zero;
        try
        {
            var enumEndpoints = GetComMethod<MmEnumAudioEndpointsDelegate>(enumerator, 3);
            if (enumEndpoints(enumerator, dataFlow, DeviceStateActive, out collection) < 0 || collection == IntPtr.Zero)
            {
                return;
            }
            var getCount = GetComMethod<MmCollectionGetCountDelegate>(collection, 3);
            if (getCount(collection, out uint devCount) < 0) return;

            var getItem = GetComMethod<MmCollectionItemDelegate>(collection, 4);
            for (uint d = 0; d < Math.Min(devCount, 16u); d++)
            {
                IntPtr device = IntPtr.Zero;
                IntPtr mgr = IntPtr.Zero;
                IntPtr sessEnum = IntPtr.Zero;
                try
                {
                    if (getItem(collection, d, out device) < 0 || device == IntPtr.Zero) continue;
                    var activate = GetComMethod<MmDeviceActivateDelegate>(device, 3);
                    if (activate(device, in IidAudioSessionManager2, ClsCtxAll, IntPtr.Zero, out mgr) < 0 || mgr == IntPtr.Zero) continue;

                    var getSessEnum = GetComMethod<AudioSessionMgr2GetEnumDelegate>(mgr, 5);
                    if (getSessEnum(mgr, out sessEnum) < 0 || sessEnum == IntPtr.Zero) continue;

                    var sessCountFn = GetComMethod<AudioSessionEnumGetCountDelegate>(sessEnum, 3);
                    if (sessCountFn(sessEnum, out int sessCount) < 0) continue;

                    var getSess = GetComMethod<AudioSessionEnumGetSessionDelegate>(sessEnum, 4);
                    for (int s = 0; s < Math.Min(sessCount, 64); s++)
                    {
                        IntPtr ctrl = IntPtr.Zero;
                        IntPtr ctrl2 = IntPtr.Zero;
                        try
                        {
                            if (getSess(sessEnum, s, out ctrl) < 0 || ctrl == IntPtr.Zero) continue;
                            var getState = GetComMethod<AudioSessionCtrlGetStateDelegate>(ctrl, 3);
                            if (getState(ctrl, out int state) < 0 || state != AudioSessionStateActive) continue;

                            var qi = GetComMethod<ComQueryInterfaceDelegate>(ctrl, 0);
                            if (qi(ctrl, in IidAudioSessionControl2, out ctrl2) < 0 || ctrl2 == IntPtr.Zero) continue;

                            var isSys = GetComMethod<AudioSessionCtrl2IsSystemSoundsDelegate>(ctrl2, 15);
                            if (isSys(ctrl2) == 0) continue; // S_OK => system sounds session

                            var getPid = GetComMethod<AudioSessionCtrl2GetPidDelegate>(ctrl2, 14);
                            if (getPid(ctrl2, out uint rawPid) < 0 || rawPid == 0) continue;
                            int pid = unchecked((int)rawPid);
                            if (pid == selfPid || excludePids.Contains(pid)) continue;

                            string streamName = "";
                            var getDisp = GetComMethod<AudioSessionCtrlGetDisplayNameDelegate>(ctrl, 4);
                            if (getDisp(ctrl, out IntPtr pDisp) >= 0 && pDisp != IntPtr.Zero)
                            {
                                try
                                {
                                    streamName = Marshal.PtrToStringUni(pDisp) ?? "";
                                }
                                finally
                                {
                                    CoTaskMemFree(pDisp);
                                }
                            }
                            onActive(pid, TryProcessName(pid), streamName);
                        }
                        finally
                        {
                            ReleaseComObject(ctrl2);
                            ReleaseComObject(ctrl);
                        }
                    }
                }
                finally
                {
                    ReleaseComObject(sessEnum);
                    ReleaseComObject(mgr);
                    ReleaseComObject(device);
                }
            }
        }
        finally
        {
            ReleaseComObject(collection);
        }
    }

    public static bool TryCaptureWasapiPcmChunk(
        bool loopback,
        out int sampleRateHz,
        out int channels,
        out int bitsPerSample,
        out uint streamFlags,
        out byte[] pcmBytes)
    {
        sampleRateHz = 0;
        channels = 0;
        bitsPerSample = 0;
        streamFlags = 0;
        pcmBytes = Array.Empty<byte>();

        IntPtr enumerator = IntPtr.Zero;
        IntPtr device = IntPtr.Zero;
        IntPtr audioClient = IntPtr.Zero;
        IntPtr captureClient = IntPtr.Zero;
        IntPtr mixFormat = IntPtr.Zero;
        bool started = false;
        try
        {
            EnsureComInitialized();
            if (CoCreateInstance(in ClsidMmDeviceEnumerator, IntPtr.Zero, ClsCtxAll, in IidMmDeviceEnumerator, out enumerator) < 0
                || enumerator == IntPtr.Zero)
            {
                return false;
            }
            var getDefault = GetComMethod<MmGetDefaultAudioEndpointDelegate>(enumerator, 4);
            int flow = loopback ? AudioFlowRender : AudioFlowCapture;
            if (getDefault(enumerator, flow, AudioRoleConsole, out device) < 0 || device == IntPtr.Zero)
            {
                return false;
            }
            var activate = GetComMethod<MmDeviceActivateDelegate>(device, 3);
            if (activate(device, in IidAudioClient, ClsCtxAll, IntPtr.Zero, out audioClient) < 0 || audioClient == IntPtr.Zero)
            {
                return false;
            }
            var getMix = GetComMethod<AudioClientGetMixFormatDelegate>(audioClient, 8);
            if (getMix(audioClient, out mixFormat) < 0 || mixFormat == IntPtr.Zero)
            {
                return false;
            }

            // WAVEFORMATEX layout:
            //   0: WORD wFormatTag, 2: WORD nChannels, 4: DWORD nSamplesPerSec,
            //   8: DWORD nAvgBytesPerSec, 12: WORD nBlockAlign, 14: WORD wBitsPerSample
            ushort formatTag = unchecked((ushort)Marshal.ReadInt16(mixFormat, 0));
            channels = unchecked((ushort)Marshal.ReadInt16(mixFormat, 2));
            sampleRateHz = Marshal.ReadInt32(mixFormat, 4);
            int blockAlign = unchecked((ushort)Marshal.ReadInt16(mixFormat, 12));
            bitsPerSample = unchecked((ushort)Marshal.ReadInt16(mixFormat, 14));
            if (channels <= 0 || sampleRateHz <= 0 || blockAlign <= 0 || (bitsPerSample != 16 && bitsPerSample != 32))
            {
                return false;
            }

            uint clientFlags = loopback ? AudioClientStreamFlagsLoopback : 0u;
            var init = GetComMethod<AudioClientInitializeDelegate>(audioClient, 3);
            if (init(audioClient, AudioClientShareModeShared, clientFlags, 1_000_000, 0, mixFormat, IntPtr.Zero) < 0)
            {
                return false;
            }
            var getSvc = GetComMethod<AudioClientGetServiceDelegate>(audioClient, 14);
            if (getSvc(audioClient, in IidAudioCaptureClient, out captureClient) < 0 || captureClient == IntPtr.Zero)
            {
                return false;
            }
            var startFn = GetComMethod<AudioClientSimpleDelegate>(audioClient, 10);
            if (startFn(audioClient) < 0) return false;
            started = true;

            var nextPkt = GetComMethod<AudioCaptureGetNextPacketSizeDelegate>(captureClient, 5);
            var getBuf = GetComMethod<AudioCaptureGetBufferDelegate>(captureClient, 3);
            var relBuf = GetComMethod<AudioCaptureReleaseBufferDelegate>(captureClient, 4);

            for (int attempt = 0; attempt < 6; attempt++)
            {
                if (nextPkt(captureClient, out uint frames) >= 0 && frames > 0)
                {
                    if (getBuf(captureClient, out IntPtr dataPtr, out uint readFrames, out uint bufFlags, out _, out _) >= 0)
                    {
                        try
                        {
                            int byteLen = checked((int)Math.Min(readFrames * (uint)blockAlign, 512u * 1024u));
                            pcmBytes = new byte[byteLen];
                            if ((bufFlags & AudioClientBufferFlagsSilent) == 0 && dataPtr != IntPtr.Zero && byteLen > 0)
                            {
                                Marshal.Copy(dataPtr, pcmBytes, 0, byteLen);
                            }
                            bool isFloat = bitsPerSample == 32 || formatTag == 3;
                            streamFlags = (isFloat ? 0x00000001u : 0x00000000u)
                                | (loopback ? 0x00000002u : 0x00000004u);
                            return byteLen > 0;
                        }
                        finally
                        {
                            _ = relBuf(captureClient, readFrames);
                        }
                    }
                }
                Thread.Sleep(15);
            }
            return false;
        }
        catch
        {
            return false;
        }
        finally
        {
            if (started && audioClient != IntPtr.Zero)
            {
                try
                {
                    var stopFn = GetComMethod<AudioClientSimpleDelegate>(audioClient, 11);
                    _ = stopFn(audioClient);
                }
                catch
                {
                    // ignore cleanup errors
                }
            }
            if (mixFormat != IntPtr.Zero) CoTaskMemFree(mixFormat);
            ReleaseComObject(captureClient);
            ReleaseComObject(audioClient);
            ReleaseComObject(device);
            ReleaseComObject(enumerator);
        }
    }

    private static void SendVk(ushort vk, bool keyUp)
    {
        var input = new INPUT[1];
        input[0].type = 1;
        input[0].u.ki.wVk = vk;
        input[0].u.ki.dwFlags = keyUp ? KeyEventKeyUp : 0;
        input[0].u.ki.dwExtraInfo = AstraMagicTag;
        _ = SendInput(1, input, Marshal.SizeOf<INPUT>());
    }

    // ---------- ANHF v2: 64-Byte ShmemControlPlane, WM_INPUT (RIDEV_INPUTSINK) Physical Takeover, ----------
    // ---------- & Persistent IDXGIOutputDuplication (GetFrameMoveRects before GetFrameDirtyRects) ----------

    internal static readonly IntPtr AstraMagicTag = new(0x41535452); // ASCII "ASTR"
    internal const int ShmemControlPlaneBytes = 64;
    internal const uint ShmemControlPlaneVersion = 2;
    internal const int ActionRingSlots = 64;

    internal const uint SafetyNone = 0;
    internal const uint SafetyTakeoverAbort = 1u << 0;
    internal const uint SafetyAntiCheatHidLocked = 1u << 1;
    internal const uint SafetyModalGuardPause = 1u << 2;
    internal const uint SafetyVoicePause = 1u << 3;
    internal const uint SafetyAllFlags =
        SafetyTakeoverAbort | SafetyAntiCheatHidLocked | SafetyModalGuardPause | SafetyVoicePause;

    internal const uint LeaseNone = 0;
    internal const uint LeaseActiveDesktop = 1;
    internal const uint LeaseActiveGameReflex = 2;
    internal const uint LeasePausedVoice = 3;
    internal const uint LeaseRevokedTakeover = 4;
    internal const uint LeaseLockedAntiCheat = 5;

    internal const uint TakeoverTierWinWmInputRaw = 3;

    // Raw Input (WM_INPUT + RIDEV_INPUTSINK) constants & P/Invokes for < 1.5 ms physical user takeover.
    private const uint WmInput = 0x00FF;
    private const uint RidevInputSink = 0x00000100;
    private const uint RidInput = 0x10000003;
    private const ushort HidUsagePageGeneric = 0x01;
    private const ushort HidUsageGenericMouse = 0x02;
    private const ushort HidUsageGenericKeyboard = 0x06;
    private const uint RimTypeMouse = 0;
    private const uint RimTypeKeyboard = 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE
    {
        public ushort usUsagePage;
        public ushort usUsage;
        public uint dwFlags;
        public IntPtr hwndTarget;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTHEADER
    {
        public uint dwType;
        public uint dwSize;
        public IntPtr hDevice;
        public IntPtr wParam;
    }

    [SupportedOSPlatform("windows")]
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterRawInputDevices(
        [In] RAWINPUTDEVICE[] pRawInputDevices,
        uint uiNumDevices,
        uint cbSize);

    [SupportedOSPlatform("windows")]
    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputData(
        IntPtr hRawInput,
        uint uiCommand,
        IntPtr pData,
        ref uint pcbSize,
        uint cbSizeHeader);

    [SupportedOSPlatform("windows")]
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileMappingW(
        IntPtr hFile,
        IntPtr lpFileMappingAttributes,
        uint flProtect,
        uint dwMaximumSizeHigh,
        uint dwMaximumSizeLow,
        string? lpName);

    [SupportedOSPlatform("windows")]
    [DllImport("api-ms-win-core-synch-l1-2-0.dll", SetLastError = true)]
    private static extern bool WaitOnAddress(
        ref long address,
        ref long compareAddress,
        nuint addressSize,
        uint dwMilliseconds);

    // Persistent IDXGIOutputDuplication + ID3D11Texture2D shared NT handle COM IIDs & vtable delegates
    // (reuses Program.cs's NativeAOT-safe raw COM vtable dispatch without unsafe blocks).
    private static readonly Guid IidIdxgiOutput1 = new("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid IidIdxgiOutputDuplication = new("191cfac3-a341-470d-b26e-a864f428319c");
    private static readonly Guid IidIdxgiResource1 = new("30961379-4609-4a41-998e-54fe567ee0c1");
    private static readonly Guid IidId3d11Texture2D = new("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
    private const uint DxgiSharedResourceRead = 0x80000000u;

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_FRAME_INFO
    {
        public long LastPresentTime;
        public long LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectsCoalesced;
        public int ProtectedContentMaskedOut;
        public int PointerPositionX;
        public int PointerPositionY;
        public int PointerPositionVisible;
        public uint TotalMetadataBufferSize;
        public uint PointerShapeBufferSize;
    }

    // IDXGIOutput1::DuplicateOutput -> vtable slot 22
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiOutput1DuplicateOutputDelegate(
        IntPtr output1,
        IntPtr d3d11Device,
        out IntPtr outputDuplication);

    // IDXGIOutputDuplication::AcquireNextFrame -> vtable slot 8
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiDuplAcquireNextFrameDelegate(
        IntPtr duplication,
        uint timeoutInMilliseconds,
        out DXGI_OUTDUPL_FRAME_INFO frameInfo,
        out IntPtr desktopResource);

    // IDXGIOutputDuplication::GetFrameDirtyRects -> vtable slot 9
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiDuplGetFrameDirtyRectsDelegate(
        IntPtr duplication,
        uint dirtyRectsBufferSize,
        IntPtr dirtyRectsBuffer,
        out uint dirtyRectsBufferSizeRequired);

    // IDXGIOutputDuplication::GetFrameMoveRects -> vtable slot 10 (MUST run strictly BEFORE GetFrameDirtyRects!)
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiDuplGetFrameMoveRectsDelegate(
        IntPtr duplication,
        uint moveRectsBufferSize,
        IntPtr moveRectsBuffer,
        out uint moveRectsBufferSizeRequired);

    // IDXGIOutputDuplication::ReleaseFrame -> vtable slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiDuplReleaseFrameDelegate(IntPtr duplication);

    // IDXGIResource1::CreateSharedHandle -> vtable slot 13
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiResource1CreateSharedHandleDelegate(
        IntPtr resource1,
        IntPtr attributes,
        uint dwAccess,
        [MarshalAs(UnmanagedType.LPWStr)] string? lpName,
        out IntPtr ntHandle);

    // Delegates to platform-neutral ShmemControlPlaneV2 for lock-free ANHF v2 control state.
    private static bool _rawInputMonitorActive;

    internal static void AssertShmHidAllowed() => ShmemControlPlaneV2.AssertHidAllowed();

    /// <summary>
    /// Evaluates a WM_INPUT (RIDEV_INPUTSINK) RAWINPUTHEADER: physical hardware mice/keyboards
    /// always carry a non-null <c>hDevice</c>, whereas synthetic <c>SendInput</c> yields <c>IntPtr.Zero</c>.
    /// </summary>
    internal static bool HandleRawInputHeader(IntPtr hDevice, uint rawInputType)
    {
        if (hDevice == IntPtr.Zero) return false;
        if (rawInputType != RimTypeMouse && rawInputType != RimTypeKeyboard) return false;
        _ = ShmemControlPlaneV2.TriggerTakeover(ShmemControlPlaneV2.TakeoverTierWinWmInputRaw);
        ReleaseAllModifiers();
        return true;
    }

    internal static bool RegisterPhysicalTakeoverRawInput(IntPtr messageWindowHwnd)
    {
        if (!OperatingSystem.IsWindows() || messageWindowHwnd == IntPtr.Zero) return false;
        var devices = new RAWINPUTDEVICE[]
        {
            new()
            {
                usUsagePage = HidUsagePageGeneric,
                usUsage = HidUsageGenericMouse,
                dwFlags = RidevInputSink,
                hwndTarget = messageWindowHwnd,
            },
            new()
            {
                usUsagePage = HidUsagePageGeneric,
                usUsage = HidUsageGenericKeyboard,
                dwFlags = RidevInputSink,
                hwndTarget = messageWindowHwnd,
            },
        };
        _rawInputMonitorActive = RegisterRawInputDevices(
            devices,
            (uint)devices.Length,
            (uint)Marshal.SizeOf<RAWINPUTDEVICE>());
        ShmemControlPlaneV2.SetRawInputMonitorActive(_rawInputMonitorActive);
        return _rawInputMonitorActive;
    }

    internal static void ReleaseAllModifiers()
    {
        if (!OperatingSystem.IsWindows()) return;
        ushort[] modifiers = [0x10, 0x11, 0x12, 0x5B, 0x5C]; // Shift, Ctrl, Alt, LWin, RWin
        foreach (ushort vk in modifiers)
        {
            SendVk(vk, true);
        }
    }

    /// <summary>
    /// Queries a single zero-copy DXGI Output Duplication frame contract
    /// (enforcing <c>GetFrameMoveRects</c> strictly before <c>GetFrameDirtyRects</c>,
    /// shared <c>ID3D11Texture2D</c> NT handles, and <c>CreateFreeThreaded</c> WGC fallback).
    /// </summary>
    internal static ZeroCopyCaptureDescriptor QueryZeroCopyCaptureDescriptor()
    {
        int width = Math.Max(1, GetSystemMetrics(78));
        int height = Math.Max(1, GetSystemMetrics(79));
        return ShmemControlPlaneV2.QueryZeroCopyCaptureDescriptor(width, height, true);
    }

    private static ushort ResolveVk(string keyName) => keyName.Trim().ToLowerInvariant() switch
    {
        "ctrl" or "control" => 0x11,
        "alt" => 0x12,
        "shift" => 0x10,
        "win" or "super" or "cmd" or "meta" => 0x5B,
        "enter" or "return" => 0x0D,
        "tab" => 0x09,
        "escape" or "esc" => 0x1B,
        "backspace" => 0x08,
        "insert" => 0x2D,
        "delete" or "del" => 0x2E,
        "space" => 0x20,
        "left" or "arrowleft" => 0x25,
        "up" or "arrowup" => 0x26,
        "right" or "arrowright" => 0x27,
        "down" or "arrowdown" => 0x28,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" or "page_up" => 0x21,
        "pagedown" or "page_down" => 0x22,
        ";" or "semicolon" => 0xBA,
        "=" or "equal" or "+" or "plus" => 0xBB,
        "," or "comma" => 0xBC,
        "-" or "minus" => 0xBD,
        "." or "period" or "dot" => 0xBE,
        "/" or "slash" => 0xBF,
        "`" or "grave" => 0xC0,
        "[" or "bracketleft" => 0xDB,
        "\\" or "backslash" => 0xDC,
        "]" or "bracketright" => 0xDD,
        "'" or "apostrophe" => 0xDE,
        var s when s.StartsWith('f') && int.TryParse(s[1..], out int fn) && fn is >= 1 and <= 24 => (ushort)(0x6F + fn),
        var s when s.Length == 1 && char.IsAsciiLetterOrDigit(s[0]) => (ushort)char.ToUpperInvariant(s[0]),
        _ => 0,
    };

    private static string TryProcessName(int pid)
    {
        if (pid <= 0) return "app";
        try
        {
            using var proc = Process.GetProcessById(pid);
            return proc.ProcessName;
        }
        catch
        {
            return "app";
        }
    }

    private static string GetString(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var val) && val.ValueKind == JsonValueKind.String
            ? val.GetString() ?? ""
            : "";

    private static int GetInt(JsonElement obj, string prop, int fallback = 0)
    {
        if (obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var val))
        {
            if (val.ValueKind == JsonValueKind.Number && val.TryGetInt32(out int num)) return num;
            if (val.ValueKind == JsonValueKind.String && int.TryParse(val.GetString(), out int parsed)) return parsed;
        }
        return fallback;
    }

    private static double GetDouble(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var val) && val.ValueKind == JsonValueKind.Number
            ? val.GetDouble()
            : 0.0;

    private static bool GetBool(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var val) && val.ValueKind == JsonValueKind.True;

    private static void WritePng(string path, int width, int height, byte[] bgra)
    {
        using var fs = File.Create(path);
        fs.Write(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 });

        Span<byte> ihdr = stackalloc byte[13];
        BinaryPrimitives.WriteInt32BigEndian(ihdr[0..4], width);
        BinaryPrimitives.WriteInt32BigEndian(ihdr[4..8], height);
        ihdr[8] = 8; // bit depth
        ihdr[9] = 6; // RGBA
        ihdr[10] = 0;
        ihdr[11] = 0;
        ihdr[12] = 0;
        WritePngChunk(fs, "IHDR"u8, ihdr);

        using var compressed = new MemoryStream();
        using (var zlib = new ZLibStream(compressed, CompressionLevel.Fastest, leaveOpen: true))
        {
            byte[] row = new byte[1 + width * 4];
            for (int y = 0; y < height; y++)
            {
                row[0] = 0;
                int srcOff = y * width * 4;
                for (int x = 0; x < width; x++)
                {
                    int s = srcOff + x * 4;
                    int d = 1 + x * 4;
                    row[d] = bgra[s + 2];
                    row[d + 1] = bgra[s + 1];
                    row[d + 2] = bgra[s];
                    row[d + 3] = 255;
                }
                zlib.Write(row, 0, row.Length);
            }
        }
        WritePngChunk(fs, "IDAT"u8, compressed.ToArray());
        WritePngChunk(fs, "IEND"u8, ReadOnlySpan<byte>.Empty);
    }

    private static void WritePngChunk(Stream output, ReadOnlySpan<byte> type, ReadOnlySpan<byte> data)
    {
        Span<byte> len = stackalloc byte[4];
        BinaryPrimitives.WriteInt32BigEndian(len, data.Length);
        output.Write(len);
        output.Write(type);
        output.Write(data);
        Span<byte> crcBytes = stackalloc byte[4];
        uint crc = Crc32(type, data);
        BinaryPrimitives.WriteUInt32BigEndian(crcBytes, crc);
        output.Write(crcBytes);
    }

    private static uint Crc32(ReadOnlySpan<byte> header, ReadOnlySpan<byte> data)
    {
        uint crc = 0xFFFFFFFFu;
        foreach (byte b in header) crc = StepCrc(crc, b);
        foreach (byte b in data) crc = StepCrc(crc, b);
        return crc ^ 0xFFFFFFFFu;
    }

    private static uint StepCrc(uint crc, byte b)
    {
        crc ^= b;
        for (int i = 0; i < 8; i++)
        {
            crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB88320u : crc >> 1;
        }
        return crc;
    }
}


/// <summary>
/// Platform-neutral lock-free 64-byte <c>ShmemControlPlane</c> (<c>ANHF v2</c>) mirror
/// shared across <c>Program.RunBinaryServeLoop</c>, <c>Win32Bridge.SendInput</c> pre-commit gates,
/// <c>WM_INPUT</c> (<c>RIDEV_INPUTSINK</c>) physical takeover, and <c>IDXGIOutputDuplication</c>.
/// </summary>
internal static class ShmemControlPlaneV2
{
    internal const int ControlPlaneBytes = 64;
    internal const uint Version = 2;
    internal const int ActionRingSlots = 64;

    internal const uint SafetyTakeoverAbort = 1u << 0;
    internal const uint SafetyAntiCheatHidLocked = 1u << 1;
    internal const uint SafetyModalGuardPause = 1u << 2;
    internal const uint SafetyVoicePause = 1u << 3;
    internal const uint SafetyAllFlags =
        SafetyTakeoverAbort | SafetyAntiCheatHidLocked | SafetyModalGuardPause | SafetyVoicePause;

    internal const uint LeaseNone = 0;
    internal const uint LeaseActiveDesktop = 1;
    internal const uint LeaseActiveGameReflex = 2;
    internal const uint LeasePausedVoice = 3;
    internal const uint LeaseRevokedTakeover = 4;
    internal const uint LeaseLockedAntiCheat = 5;

    internal const uint TakeoverTierWinWmInputRaw = 3;

    private static long _controlEpoch = 1;
    private static int _safetyFlags;
    private static int _leaseState;
    private static int _leaseTargetPid;
    private static int _activeCaptureFps;
    private static long _lastTakeoverNs;
    private static int _takeoverTier;
    private static long _lastRoiHash;
    private static long _dxgiFrameSeq;
    private static bool _rawInputMonitorActive;

    private static ulong MonotonicNs() =>
        (ulong)((Stopwatch.GetTimestamp() * 1_000_000_000.0) / Stopwatch.Frequency);

    internal static void SetRawInputMonitorActive(bool active) => _rawInputMonitorActive = active;

    internal static bool IsHalted()
    {
        uint flags = unchecked((uint)Volatile.Read(ref _safetyFlags));
        uint lease = unchecked((uint)Volatile.Read(ref _leaseState));
        return (flags & (SafetyTakeoverAbort | SafetyAntiCheatHidLocked | SafetyModalGuardPause)) != 0
            || lease == LeaseRevokedTakeover
            || lease == LeaseLockedAntiCheat;
    }

    internal static void AssertHidAllowed()
    {
        uint flags = unchecked((uint)Volatile.Read(ref _safetyFlags));
        uint lease = unchecked((uint)Volatile.Read(ref _leaseState));
        if ((flags & SafetyAntiCheatHidLocked) != 0 || lease == LeaseLockedAntiCheat)
            throw new InvalidOperationException("Blocked by SHM ANTICHEAT_HID_LOCKED.");
        if ((flags & SafetyTakeoverAbort) != 0 || lease == LeaseRevokedTakeover)
            throw new InvalidOperationException("Aborted pre-SendInput due to physical user TAKEOVER_ABORT.");
        if ((flags & SafetyModalGuardPause) != 0)
            throw new InvalidOperationException("Paused pre-SendInput due to SHM MODAL_GUARD_PAUSE.");
    }

    internal static byte[] TriggerTakeover(uint tier)
    {
        ulong now = MonotonicNs();
        int prevFlags, nextFlags;
        do
        {
            prevFlags = Volatile.Read(ref _safetyFlags);
            nextFlags = prevFlags | unchecked((int)SafetyTakeoverAbort);
        } while (Interlocked.CompareExchange(ref _safetyFlags, nextFlags, prevFlags) != prevFlags);

        Volatile.Write(ref _leaseState, unchecked((int)LeaseRevokedTakeover));
        Volatile.Write(ref _takeoverTier, unchecked((int)tier));
        Volatile.Write(ref _lastTakeoverNs, unchecked((long)now));
        _ = Interlocked.Increment(ref _controlEpoch);
        return SerializeBytes();
    }

    internal static byte[] SerializeBytes()
    {
        byte[] outBytes = new byte[ControlPlaneBytes];
        "ANHF"u8.CopyTo(outBytes);
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(4, 4), Version);
        BinaryPrimitives.WriteUInt64LittleEndian(outBytes.AsSpan(8, 8), unchecked((ulong)Volatile.Read(ref _controlEpoch)));
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(16, 4), unchecked((uint)Volatile.Read(ref _safetyFlags)));
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(20, 4), unchecked((uint)Volatile.Read(ref _leaseState)));
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(24, 4), unchecked((uint)Volatile.Read(ref _leaseTargetPid)));
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(28, 4), unchecked((uint)Volatile.Read(ref _activeCaptureFps)));
        BinaryPrimitives.WriteUInt64LittleEndian(outBytes.AsSpan(32, 8), unchecked((ulong)Volatile.Read(ref _lastTakeoverNs)));
        BinaryPrimitives.WriteUInt32LittleEndian(outBytes.AsSpan(48, 4), unchecked((uint)Volatile.Read(ref _takeoverTier)));
        BinaryPrimitives.WriteUInt64LittleEndian(outBytes.AsSpan(56, 8), unchecked((ulong)Volatile.Read(ref _lastRoiHash)));
        return outBytes;
    }

    internal static bool TryApplyBytes(ReadOnlySpan<byte> raw, out byte[] snapshotBytes, out string? error)
    {
        snapshotBytes = Array.Empty<byte>();
        error = null;
        if (raw.Length < ControlPlaneBytes)
        {
            error = $"ShmemControlPlane shorter than {ControlPlaneBytes} bytes.";
            return false;
        }
        if (raw[0] != (byte)'A' || raw[1] != (byte)'N' || raw[2] != (byte)'H' || raw[3] != (byte)'F')
        {
            error = "Invalid ShmemControlPlane magic header.";
            return false;
        }
        uint ver = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(4, 4));
        if (ver != Version)
        {
            error = $"Unsupported ShmemControlPlane version: {ver}.";
            return false;
        }
        ulong remoteEpoch = BinaryPrimitives.ReadUInt64LittleEndian(raw.Slice(8, 8));
        uint remoteFlags = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(16, 4)) & SafetyAllFlags;
        uint remoteLease = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(20, 4));
        uint remotePid = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(24, 4));
        uint remoteFps = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(28, 4));
        if (remoteFps > 240)
        {
            error = $"Out-of-bounds active_capture_fps: {remoteFps}.";
            return false;
        }
        ulong remoteRoi = BinaryPrimitives.ReadUInt64LittleEndian(raw.Slice(56, 8));

        long localEpoch = Volatile.Read(ref _controlEpoch);
        if (unchecked((long)remoteEpoch) > localEpoch)
            Volatile.Write(ref _controlEpoch, unchecked((long)remoteEpoch));

        uint critical = unchecked((uint)Volatile.Read(ref _safetyFlags)) & (SafetyAntiCheatHidLocked | SafetyTakeoverAbort | SafetyModalGuardPause);
        uint merged = critical | remoteFlags;
        Volatile.Write(ref _safetyFlags, unchecked((int)merged));
        if ((merged & SafetyAntiCheatHidLocked) != 0 || remoteLease == LeaseLockedAntiCheat)
        {
            Volatile.Write(ref _leaseState, unchecked((int)LeaseLockedAntiCheat));
            Volatile.Write(ref _activeCaptureFps, 0);
        }
        else if ((merged & SafetyTakeoverAbort) != 0 || remoteLease == LeaseRevokedTakeover)
        {
            Volatile.Write(ref _leaseState, unchecked((int)LeaseRevokedTakeover));
        }
        else if ((merged & SafetyModalGuardPause) != 0)
        {
            Volatile.Write(ref _leaseState, unchecked((int)LeasePausedVoice));
        }
        else if (remoteLease <= LeaseLockedAntiCheat)
        {
            Volatile.Write(ref _leaseState, unchecked((int)remoteLease));
            Volatile.Write(ref _activeCaptureFps, unchecked((int)remoteFps));
        }
        Volatile.Write(ref _leaseTargetPid, unchecked((int)remotePid));
        if (remoteRoi != 0) Volatile.Write(ref _lastRoiHash, unchecked((long)remoteRoi));

        snapshotBytes = SerializeBytes();
        return true;
    }

    private static int ReadInt(JsonElement obj, string prop, int fallback) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out int num)
            ? num
            : fallback;

    internal static ShmemStatusResult ApplyAction(string action, JsonElement paramEl)
    {
        switch (action)
        {
            case "takeover":
                _ = TriggerTakeover(TakeoverTierWinWmInputRaw);
                break;
            case "anticheat_lock":
                Volatile.Write(ref _safetyFlags, unchecked((int)(unchecked((uint)Volatile.Read(ref _safetyFlags)) | SafetyAntiCheatHidLocked)));
                Volatile.Write(ref _leaseState, unchecked((int)LeaseLockedAntiCheat));
                Volatile.Write(ref _activeCaptureFps, 0);
                Volatile.Write(ref _leaseTargetPid, 0);
                Volatile.Write(ref _lastTakeoverNs, unchecked((long)MonotonicNs()));
                _ = Interlocked.Increment(ref _controlEpoch);
                break;
            case "anticheat_unlock":
                Volatile.Write(ref _safetyFlags, unchecked((int)(unchecked((uint)Volatile.Read(ref _safetyFlags)) & ~SafetyAntiCheatHidLocked)));
                if (unchecked((uint)Volatile.Read(ref _leaseState)) == LeaseLockedAntiCheat)
                    Volatile.Write(ref _leaseState, unchecked((int)LeaseNone));
                _ = Interlocked.Increment(ref _controlEpoch);
                break;
            case "modal_pause":
                Volatile.Write(ref _safetyFlags, unchecked((int)(unchecked((uint)Volatile.Read(ref _safetyFlags)) | SafetyModalGuardPause)));
                _ = Interlocked.Increment(ref _controlEpoch);
                break;
            case "lease_start":
            {
                if ((unchecked((uint)Volatile.Read(ref _safetyFlags)) & SafetyAntiCheatHidLocked) != 0)
                    throw new InvalidOperationException("Refused active lease while SHM ANTICHEAT_HID_LOCKED is set.");
                int pid = Math.Max(0, ReadInt(paramEl, "targetPid", 0));
                int fps = Math.Clamp(ReadInt(paramEl, "captureFps", 60), 1, 240);
                int ls = Math.Clamp(ReadInt(paramEl, "leaseState", (int)LeaseActiveDesktop), 0, (int)LeaseLockedAntiCheat);
                Volatile.Write(ref _leaseTargetPid, pid);
                Volatile.Write(ref _activeCaptureFps, fps);
                Volatile.Write(ref _leaseState, ls);
                Volatile.Write(ref _safetyFlags, unchecked((int)(unchecked((uint)Volatile.Read(ref _safetyFlags)) & ~(SafetyTakeoverAbort | SafetyModalGuardPause | SafetyVoicePause))));
                _ = Interlocked.Increment(ref _controlEpoch);
                break;
            }
            case "lease_stop":
                Volatile.Write(ref _leaseState, unchecked((int)LeaseNone));
                Volatile.Write(ref _activeCaptureFps, 0);
                Volatile.Write(ref _leaseTargetPid, 0);
                _ = Interlocked.Increment(ref _controlEpoch);
                break;
            default:
                throw new InvalidOperationException($"Unsupported shm_control action \"{action}\".");
        }
        return QueryStatus();
    }

    internal static ShmemStatusResult QueryStatus() =>
        new(
            protocolVersion: (int)Version,
            controlPlaneBytes: ControlPlaneBytes,
            actionRingSlots: ActionRingSlots,
            controlEpoch: unchecked((ulong)Volatile.Read(ref _controlEpoch)),
            safetyFlags: unchecked((uint)Volatile.Read(ref _safetyFlags)),
            leaseState: unchecked((uint)Volatile.Read(ref _leaseState)),
            leaseTargetPid: unchecked((uint)Volatile.Read(ref _leaseTargetPid)),
            activeCaptureFps: unchecked((uint)Volatile.Read(ref _activeCaptureFps)),
            lastTakeoverNs: unchecked((ulong)Volatile.Read(ref _lastTakeoverNs)),
            takeoverTier: unchecked((uint)Volatile.Read(ref _takeoverTier)),
            lastRoiHash: unchecked((ulong)Volatile.Read(ref _lastRoiHash)),
            dxgiDuplicationReady: OperatingSystem.IsWindows(),
            wgcFreeThreadedFallback: OperatingSystem.IsWindows(),
            rawInputMonitorActive: _rawInputMonitorActive);

    internal static ZeroCopyCaptureDescriptor QueryZeroCopyCaptureDescriptor(int width, int height, bool sharedNtHandleReady)
    {
        if ((unchecked((uint)Volatile.Read(ref _safetyFlags)) & SafetyAntiCheatHidLocked) != 0)
            throw new InvalidOperationException("Zero-copy DXGI/WGC capture torn down while ANTICHEAT_HID_LOCKED.");

        long seq = Interlocked.Increment(ref _dxgiFrameSeq);
        return new ZeroCopyCaptureDescriptor(
            transport: "IDXGIOutputDuplication->ID3D11Texture2D(SharedNtHandle)",
            fallbackTransport: "WGC(Direct3D11CaptureFramePool.CreateFreeThreaded)",
            moveRectsBeforeDirtyRects: true,
            sharedNtHandleReady: sharedNtHandleReady,
            fastSkipZeroDamage: true,
            width: Math.Max(1, width),
            height: Math.Max(1, height),
            moveRectCount: 0,
            dirtyRectCount: 0,
            fastSkipped: true,
            frameSeq: unchecked((ulong)seq));
    }
}
