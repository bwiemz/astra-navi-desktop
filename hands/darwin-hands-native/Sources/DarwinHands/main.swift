import Foundation
import DarwinHandsCore
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// Dylib side-load defense: refuse to run if any DYLD_* or LD_* injection env var is present.
let dangerousEnv = detectDangerousDyldEnv()
if !dangerousEnv.isEmpty {
    let msg = "Refused startup: dangerous dynamic loader environment variables present (\(dangerousEnv.joined(separator: ", "))).\n"
    if let data = msg.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
    exit(78)
}

let args = Array(CommandLine.arguments.dropFirst())

guard let first = args.first else {
    let usage = "Usage: darwin-hands [ping | version | layout | audio-capture-info | capture-audio [--rate 16000] [--channels 1] [--source mic|system] [--format s16le|f32le] [--exclude-pid <pid>] | serve [--auth-fd 3]]\n"
    if let data = usage.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
    exit(2)
}

switch first {
case "ping":
    print("pong")
    exit(0)
case "version", "--version", "-V":
    print("darwin-hands \(NativeFrameConstants.helperVersion)")
    exit(0)
case "layout":
    let layout = MacAccessibility.queryLayout()
    do {
        let encoded = try AudioPcmConverter.encodeJsonWithoutEscapedSlashes(layout)
        if let json = String(data: encoded, encoding: .utf8) {
            print(json)
            exit(0)
        }
        FileHandle.standardError.write(Data("Failed to encode layout as UTF-8.\n".utf8))
        exit(1)
    } catch {
        FileHandle.standardError.write(Data("Failed to serialize layout: \(error)\n".utf8))
        exit(1)
    }
case "audio-capture-info":
    let info = MacProbes.audioCaptureInfo()
    do {
        let encoded = try AudioPcmConverter.encodeJsonWithoutEscapedSlashes(info)
        if let json = String(data: encoded, encoding: .utf8) {
            print(json)
            exit(0)
        }
        FileHandle.standardError.write(Data("Failed to encode audio-capture-info as UTF-8.\n".utf8))
        exit(1)
    } catch {
        FileHandle.standardError.write(Data("Failed to serialize audio-capture-info: \(error)\n".utf8))
        exit(1)
    }
case "capture-audio":
    let captureArgs = Array(args.dropFirst())
    let config: AudioCaptureConfig
    do {
        config = try AudioCaptureConfig.parseCLIArgs(captureArgs)
    } catch {
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        exit(2)
    }
    let code = CoreAudioCaptureBackend.runCaptureLoop(config: config, outputFd: STDOUT_FILENO)
    exit(code)
case "serve":
    var authFd: Int32? = nil
    var idx = 1
    while idx < args.count {
        if args[idx] == "--auth-fd" {
            guard idx + 1 < args.count, let parsed = Int32(args[idx + 1]) else {
                FileHandle.standardError.write(Data("Invalid --auth-fd value.\n".utf8))
                exit(2)
            }
            authFd = parsed
            idx += 2
            continue
        }
        idx += 1
    }

    var expectedToken: String? = nil
    if let fd = authFd {
        do {
            expectedToken = try readExpectedTokenFromFd(fd)
        } catch {
            FileHandle.standardError.write(Data("Failed to read auth token from fd \(fd): \(error)\n".utf8))
            exit(1)
        }
    } else if let envTok = ProcessInfo.processInfo.environment["ASTRA_HANDS_AUTH_TOKEN"] {
        unsetenv("ASTRA_HANDS_AUTH_TOKEN")
        let trimmed = envTok.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidSessionToken(trimmed) else {
            FileHandle.standardError.write(Data("ASTRA_HANDS_AUTH_TOKEN is malformed.\n".utf8))
            exit(1)
        }
        expectedToken = trimmed
    }

    let server = DarwinHandsServer(expectedToken: expectedToken)
    let code = server.run(
        readFrame: { readNativeFrameFromFd(STDIN_FILENO) },
        writeFrame: { writeNativeFrameToFd(STDOUT_FILENO, frame: $0) }
    )
    exit(code)
default:
    FileHandle.standardError.write(Data("Unknown subcommand: \(first)\n".utf8))
    exit(2)
}
