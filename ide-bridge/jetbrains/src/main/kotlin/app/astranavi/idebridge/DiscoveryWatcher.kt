package app.astranavi.idebridge

import com.google.gson.JsonParser
import com.intellij.openapi.diagnostic.Logger
import java.io.Closeable
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardWatchEventKinds
import java.nio.file.WatchKey
import java.nio.file.WatchService
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Validated loopback bridge discovery payload parsed from `ide-bridge.json`.
 * [toString] deliberately redacts [token] so bearer secrets can never leak into logs.
 */
data class BridgeDiscoveryState(
    val port: Int,
    val token: String,
    val pid: Long,
    val protocolVersion: Int,
    val host: String = DiscoveryWatcher.LOOPBACK_HOST,
    val statePath: Path
) {
    fun webSocketUri(): URI = DiscoveryWatcher.buildLoopbackWebSocketUri(port)

    override fun toString(): String =
        "BridgeDiscoveryState(host=$host, port=$port, pid=$pid, protocolVersion=$protocolVersion, statePath=$statePath, token=[REDACTED])"
}

/**
 * Discovers and watches Astra Navi Desktop's `ide-bridge.json` discovery file via
 * [java.nio.file.WatchService]. Strictly enforces `127.0.0.1` loopback-only endpoints.
 */
class DiscoveryWatcher(
    private val overrideStatePath: Path? = null,
    private val onStateChanged: (BridgeDiscoveryState?) -> Unit
) : Closeable {

    private val running = AtomicBoolean(false)
    private val latestState = AtomicReference<BridgeDiscoveryState?>(null)
    @Volatile
    private var watchService: WatchService? = null
    @Volatile
    private var watchThread: Thread? = null

    fun currentState(): BridgeDiscoveryState? = latestState.get()

    fun refreshNow(): BridgeDiscoveryState? {
        val next = readCurrentState(overrideStatePath)
        val prev = latestState.getAndSet(next)
        if (prev != next) {
            onStateChanged(next)
        }
        return next
    }

    fun start() {
        if (!running.compareAndSet(false, true)) return
        refreshNow()

        val thread = Thread(
            { watchLoop() },
            "astra-ide-bridge-discovery-watcher"
        )
        thread.isDaemon = true
        watchThread = thread
        thread.start()
    }

    private fun watchLoop() {
        val candidates = candidateStatePaths(overrideStatePath)
        val targetDirs = candidates.mapNotNull { it.parent?.toAbsolutePath()?.normalize() }.distinct()
        val fileNames = candidates.map { it.fileName.toString() }.toSet()

        try {
            val service = FileSystems.getDefault().newWatchService()
            watchService = service
            val registered = mutableMapOf<WatchKey, Path>()

            registerExistingDirectories(service, targetDirs, registered)

            while (running.get()) {
                // Re-register any candidate parent directory created after IDE startup.
                if (registered.size < targetDirs.size) {
                    registerExistingDirectories(service, targetDirs, registered)
                }

                val key = try {
                    service.poll(1_500L, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    break
                }

                if (key == null) {
                    // Periodic lightweight check handles missing parent directories created later.
                    val refreshed = readCurrentState(overrideStatePath)
                    val prev = latestState.get()
                    if (refreshed != prev) {
                        latestState.set(refreshed)
                        onStateChanged(refreshed)
                    }
                    continue
                }

                var relevantEvent = false
                for (event in key.pollEvents()) {
                    val kind = event.kind()
                    if (kind == StandardWatchEventKinds.OVERFLOW) {
                        relevantEvent = true
                        continue
                    }
                    val contextPath = event.context() as? Path ?: continue
                    val name = contextPath.fileName.toString()
                    if (name in fileNames || name.startsWith("ide-bridge")) {
                        relevantEvent = true
                    }
                }

                val valid = key.reset()
                if (!valid) {
                    registered.remove(key)
                }

                if (relevantEvent && running.get()) {
                    refreshNow()
                }
            }
        } catch (err: Exception) {
            if (running.get()) {
                LOG.warn("Discovery WatchService loop stopped: ${err.message}")
            }
        }
    }

    private fun registerExistingDirectories(
        service: WatchService,
        dirs: List<Path>,
        registered: MutableMap<WatchKey, Path>
    ) {
        val alreadyWatched = registered.values.toSet()
        for (dir in dirs) {
            if (dir in alreadyWatched) continue
            if (!Files.isDirectory(dir)) continue
            try {
                val key = dir.register(
                    service,
                    StandardWatchEventKinds.ENTRY_CREATE,
                    StandardWatchEventKinds.ENTRY_MODIFY,
                    StandardWatchEventKinds.ENTRY_DELETE
                )
                registered[key] = dir
            } catch (err: Exception) {
                LOG.debug("Could not register discovery watcher on $dir: ${err.message}")
            }
        }
    }

    override fun close() {
        if (!running.compareAndSet(true, false)) return
        try {
            watchService?.close()
        } catch (_: Exception) {
            // ignore close error
        }
        watchService = null
        watchThread?.interrupt()
        watchThread = null
    }

    companion object {
        const val LOOPBACK_HOST = "127.0.0.1"
        private const val DISCOVERY_FILE_NAME = "ide-bridge.json"
        private const val MIN_TOKEN_LENGTH = 16
        private val LOG = Logger.getInstance(DiscoveryWatcher::class.java)

        fun candidateStatePaths(overridePath: Path? = null): List<Path> {
            val out = LinkedHashSet<Path>()
            val envOverride = System.getenv("ASTRA_IDE_BRIDGE_STATE")?.trim().orEmpty()
            if (envOverride.isNotEmpty()) {
                try {
                    out.add(Paths.get(envOverride))
                } catch (_: Exception) {
                    // ignore invalid env path
                }
            }
            if (overridePath != null) {
                out.add(overridePath)
            }

            val osName = System.getProperty("os.name", "").lowercase(Locale.ROOT)
            val userHome = System.getProperty("user.home", "")

            if (osName.contains("win")) {
                val localAppData = System.getenv("LOCALAPPDATA")?.trim().orEmpty()
                val base = if (localAppData.isNotEmpty() && Paths.get(localAppData).isAbsolute) {
                    Paths.get(localAppData)
                } else {
                    Paths.get(userHome, "AppData", "Local")
                }
                out.add(base.resolve("astra-navi").resolve(DISCOVERY_FILE_NAME))
            } else {
                val runtimeDir = System.getenv("XDG_RUNTIME_DIR")?.trim().orEmpty()
                if (runtimeDir.isNotEmpty()) {
                    val runtimePath = Paths.get(runtimeDir)
                    if (runtimePath.isAbsolute) {
                        out.add(runtimePath.resolve("astra-navi").resolve(DISCOVERY_FILE_NAME))
                    }
                }
                if (osName.contains("mac") || osName.contains("darwin")) {
                    out.add(
                        Paths.get(userHome, "Library", "Caches", "astra-navi", DISCOVERY_FILE_NAME)
                    )
                }
                val cacheHome = System.getenv("XDG_CACHE_HOME")?.trim().orEmpty()
                val cacheBase = if (cacheHome.isNotEmpty() && Paths.get(cacheHome).isAbsolute) {
                    Paths.get(cacheHome)
                } else {
                    Paths.get(userHome, ".cache")
                }
                out.add(cacheBase.resolve("astra-navi").resolve(DISCOVERY_FILE_NAME))
            }

            return out.toList()
        }

        fun buildLoopbackWebSocketUri(port: Int): URI {
            require(port in 1..65535) { "Refused invalid bridge port: $port" }
            val uri = URI("ws", null, LOOPBACK_HOST, port, "/ws", null, null)
            require(validateLoopbackWebSocketUri(uri)) {
                "Refused non-loopback IDE Bridge WebSocket URI."
            }
            return uri
        }

        /**
         * Strictly enforces `ws://127.0.0.1:<port>/ws` with zero query string or non-loopback host.
         */
        fun validateLoopbackWebSocketUri(uri: URI): Boolean {
            if (!"ws".equals(uri.scheme, ignoreCase = true)) return false
            if (uri.host != LOOPBACK_HOST) return false
            if (uri.port !in 1..65535) return false
            if (uri.path != "/ws") return false
            if (uri.rawQuery != null || uri.rawFragment != null || uri.rawUserInfo != null) return false
            return true
        }

        fun parseDiscoveryJson(rawJson: String, statePath: Path): BridgeDiscoveryState? {
            return try {
                val element = JsonParser.parseString(rawJson)
                if (!element.isJsonObject) return null
                val obj = element.asJsonObject

                val hostEl = obj.get("host")
                val host = if (hostEl != null && !hostEl.isJsonNull) {
                    hostEl.asString.trim()
                } else {
                    LOOPBACK_HOST
                }
                // Strictly reject any non-127.0.0.1 host advertised in discovery JSON.
                if (host != LOOPBACK_HOST) {
                    LOG.warn("Rejected IDE bridge discovery file advertising non-loopback host.")
                    return null
                }

                val port = obj.get("port")?.takeIf { it.isJsonPrimitive }?.asInt ?: return null
                if (port !in 1..65535) return null

                val token = obj.get("token")?.takeIf { it.isJsonPrimitive }?.asString?.trim() ?: return null
                if (token.length < MIN_TOKEN_LENGTH) return null
                if (token.any { it <= ' ' || it == '\u007f' }) return null

                val pid = obj.get("pid")?.takeIf { it.isJsonPrimitive }?.asLong ?: return null
                if (pid <= 0L) return null

                val protocolVersion = obj.get("protocolVersion")?.takeIf { it.isJsonPrimitive }?.asInt ?: return null
                if (protocolVersion < 1) return null

                val state = BridgeDiscoveryState(
                    port = port,
                    token = token,
                    pid = pid,
                    protocolVersion = protocolVersion,
                    host = LOOPBACK_HOST,
                    statePath = statePath
                )
                if (!validateLoopbackWebSocketUri(state.webSocketUri())) return null
                state
            } catch (_: Exception) {
                null
            }
        }

        fun readCurrentState(overridePath: Path? = null): BridgeDiscoveryState? {
            for (path in candidateStatePaths(overridePath)) {
                try {
                    if (!Files.isRegularFile(path)) continue
                    val raw = Files.readString(path, StandardCharsets.UTF_8)
                    val parsed = parseDiscoveryJson(raw, path)
                    if (parsed != null) return parsed
                } catch (_: Exception) {
                    // try next candidate
                }
            }
            return null
        }
    }
}
