package app.astranavi.idebridge

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.diagnostic.Logger
import java.io.Closeable
import java.net.http.HttpClient
import java.net.http.WebSocket
import java.nio.ByteBuffer
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

enum class BridgeConnectionState {
    DISCONNECTED,
    CONNECTING,
    CONNECTED
}

interface IdeBridgeDelegate {
    fun buildHelloParams(): JsonObject
    fun onWelcome(sessionId: String)
    fun onRpcRequest(method: String, params: JsonObject, requestId: String): JsonElement
    fun onStateChanged(state: BridgeConnectionState, detail: String?)
}

/**
 * Authenticated loopback WebSocket JSON-RPC 2.0 client built on JDK 17 [HttpClient] [WebSocket].
 *
 * Security invariants:
 * - Connects strictly to `ws://127.0.0.1:<port>/ws` validated by [DiscoveryWatcher].
 * - Sends `Authorization: Bearer <token>` exclusively as a WebSocket handshake header
 *   (never in query strings, status strings, or log lines).
 * - Exponential reconnect backoff (1s -> 30s) plus immediate reconnect on `ide-bridge.json` reload.
 */
class IdeBridgeClient(
    private val delegate: IdeBridgeDelegate,
    private val discoveryOverridePath: Path? = null
) : Closeable {

    private val httpClient: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(5))
        .build()

    private val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "astra-ide-bridge-ws").apply { isDaemon = true }
    }

    private val disposed = AtomicBoolean(false)
    private val manualDisconnect = AtomicBoolean(false)
    private val stateRef = AtomicReference(BridgeConnectionState.DISCONNECTED)
    private val activeSocketRef = AtomicReference<WebSocket?>(null)
    private val currentDiscoveryRef = AtomicReference<BridgeDiscoveryState?>(null)
    private val backoffMs = AtomicLong(INITIAL_BACKOFF_MS)
    private val sendLock = Any()
    private var sendChain: CompletableFuture<Unit> = CompletableFuture.completedFuture(Unit)

    @Volatile
    private var reconnectTask: ScheduledFuture<*>? = null
    @Volatile
    private var pingTask: ScheduledFuture<*>? = null

    private val discoveryWatcher = DiscoveryWatcher(discoveryOverridePath) { discovered ->
        if (disposed.get() || manualDisconnect.get()) return@DiscoveryWatcher
        if (discovered == null) {
            closeSocketOnly()
            updateState(BridgeConnectionState.DISCONNECTED, "Discovery file removed")
            scheduleReconnect()
        } else {
            backoffMs.set(INITIAL_BACKOFF_MS)
            scheduler.execute { connectWithDiscovery(discovered) }
        }
    }

    fun connectionState(): BridgeConnectionState = stateRef.get()

    fun connectedPort(): Int? =
        if (stateRef.get() == BridgeConnectionState.CONNECTED) currentDiscoveryRef.get()?.port else null

    fun start() {
        if (disposed.get()) return
        manualDisconnect.set(false)
        discoveryWatcher.start()
        scheduler.execute { connectNow() }
    }

    fun reconnect() {
        if (disposed.get()) return
        manualDisconnect.set(false)
        backoffMs.set(INITIAL_BACKOFF_MS)
        scheduler.execute {
            val refreshed = discoveryWatcher.refreshNow() ?: DiscoveryWatcher.readCurrentState(discoveryOverridePath)
            if (refreshed != null) {
                connectWithDiscovery(refreshed)
            } else {
                closeSocketOnly()
                updateState(BridgeConnectionState.DISCONNECTED, "Bridge discovery file not found")
                scheduleReconnect()
            }
        }
    }

    fun disconnect() {
        manualDisconnect.set(true)
        cancelReconnect()
        closeSocketOnly()
        updateState(BridgeConnectionState.DISCONNECTED, "Disconnected")
    }

    fun sendNotification(method: String, params: JsonObject): Boolean {
        val payload = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            addProperty("method", method)
            add("params", params)
        }
        return sendRawJson(payload)
    }

    private fun enqueueSend(
        targetWs: WebSocket? = activeSocketRef.get(),
        action: (WebSocket) -> CompletableFuture<WebSocket>
    ): Boolean {
        val ws = targetWs ?: return false
        synchronized(sendLock) {
            sendChain = sendChain
                .handle { _, _ -> Unit }
                .thenCompose {
                    try {
                        action(ws).handle { _, _ -> Unit }
                    } catch (_: Exception) {
                        CompletableFuture.completedFuture(Unit)
                    }
                }
        }
        return true
    }

    private fun sendRawJson(payload: JsonObject): Boolean {
        val ws = activeSocketRef.get() ?: return false
        val serialized = payload.toString()
        return enqueueSend(ws) { socket -> socket.sendText(serialized, true) }
    }

    private fun connectNow() {
        if (disposed.get() || manualDisconnect.get()) return
        val discovered = discoveryWatcher.currentState()
            ?: DiscoveryWatcher.readCurrentState(discoveryOverridePath)
        if (discovered == null) {
            updateState(BridgeConnectionState.DISCONNECTED, "Bridge discovery file not found")
            scheduleReconnect()
            return
        }
        connectWithDiscovery(discovered)
    }

    private fun connectWithDiscovery(discovered: BridgeDiscoveryState) {
        if (disposed.get() || manualDisconnect.get()) return
        cancelReconnect()
        closeSocketOnly()

        val wsUri = try {
            discovered.webSocketUri()
        } catch (err: Exception) {
            LOG.warn("Refused connecting to invalid bridge URI: ${err.message}")
            updateState(BridgeConnectionState.DISCONNECTED, "Invalid loopback discovery URI")
            scheduleReconnect()
            return
        }

        if (!DiscoveryWatcher.validateLoopbackWebSocketUri(wsUri)) {
            LOG.warn("Refused non-loopback WebSocket URI.")
            updateState(BridgeConnectionState.DISCONNECTED, "Non-loopback URI rejected")
            return
        }

        currentDiscoveryRef.set(discovered)
        updateState(BridgeConnectionState.CONNECTING, "${DiscoveryWatcher.LOOPBACK_HOST}:${discovered.port}")

        val listener = BridgeWebSocketListener(discovered)
        httpClient.newWebSocketBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .header("Authorization", "Bearer ${discovered.token}")
            .buildAsync(wsUri, listener)
            .whenComplete { ws, err ->
                if (err != null || ws == null) {
                    if (!disposed.get() && !manualDisconnect.get()) {
                        LOG.info("Astra IDE Bridge connection unavailable on 127.0.0.1:${discovered.port}")
                        updateState(BridgeConnectionState.DISCONNECTED, "Connection failed")
                        scheduleReconnect()
                    }
                    return@whenComplete
                }
                if (disposed.get() || manualDisconnect.get()) {
                    enqueueSend(ws) { socket ->
                        socket.sendClose(WebSocket.NORMAL_CLOSURE, "closing")
                    }
                    return@whenComplete
                }
                synchronized(sendLock) {
                    sendChain = CompletableFuture.completedFuture(Unit)
                }
                activeSocketRef.set(ws)
                backoffMs.set(INITIAL_BACKOFF_MS)
                updateState(BridgeConnectionState.CONNECTED, "${DiscoveryWatcher.LOOPBACK_HOST}:${discovered.port}")
                startPingLoop()
                sendNotification("ide/hello", delegate.buildHelloParams())
            }
    }

    private fun handleIncomingMessage(rawText: String) {
        val msg = try {
            val parsed = JsonParser.parseString(rawText)
            if (!parsed.isJsonObject) return
            parsed.asJsonObject
        } catch (_: Exception) {
            return
        }

        val method = msg.get("method")?.takeIf { it.isJsonPrimitive }?.asString.orEmpty()
        val requestId = msg.get("id")?.takeIf { it.isJsonPrimitive }?.asString
        val params = msg.get("params")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()

        if (method == "bridge/welcome") {
            val sessionId = params.get("sessionId")?.takeIf { it.isJsonPrimitive }?.asString.orEmpty()
            delegate.onWelcome(sessionId)
            return
        }
        if (method == "bridge/pong" || method.isEmpty()) {
            return
        }

        if (requestId != null) {
            try {
                val result = delegate.onRpcRequest(method, params, requestId)
                val response = JsonObject().apply {
                    addProperty("jsonrpc", "2.0")
                    addProperty("id", requestId)
                    add("result", result)
                }
                sendRawJson(response)
            } catch (err: Throwable) {
                val errorObj = JsonObject().apply {
                    addProperty("code", -32000)
                    addProperty("message", err.message ?: "IDE RPC error")
                }
                val response = JsonObject().apply {
                    addProperty("jsonrpc", "2.0")
                    addProperty("id", requestId)
                    add("error", errorObj)
                }
                sendRawJson(response)
            }
        }
    }

    private inner class BridgeWebSocketListener(
        private val target: BridgeDiscoveryState
    ) : WebSocket.Listener {

        private val buffer = StringBuilder()

        override fun onOpen(webSocket: WebSocket) {
            webSocket.request(1)
        }

        override fun onText(
            webSocket: WebSocket,
            data: CharSequence,
            last: Boolean
        ): CompletionStage<*>? {
            if (buffer.length + data.length > MAX_MESSAGE_CHARS) {
                buffer.setLength(0)
                enqueueSend(webSocket) { socket -> socket.sendClose(1009, "Message too big") }
                return null
            }
            buffer.append(data)
            if (last) {
                val completeMessage = buffer.toString()
                buffer.setLength(0)
                scheduler.execute { handleIncomingMessage(completeMessage) }
            }
            webSocket.request(1)
            return null
        }

        override fun onPing(webSocket: WebSocket, message: ByteBuffer): CompletionStage<*>? {
            enqueueSend(webSocket) { socket -> socket.sendPong(message) }
            webSocket.request(1)
            return null
        }

        override fun onPong(webSocket: WebSocket, message: ByteBuffer): CompletionStage<*>? {
            webSocket.request(1)
            return null
        }

        override fun onClose(
            webSocket: WebSocket,
            statusCode: Int,
            reason: String
        ): CompletionStage<*>? {
            if (activeSocketRef.compareAndSet(webSocket, null)) {
                stopPingLoop()
                if (!disposed.get()) {
                    updateState(BridgeConnectionState.DISCONNECTED, "Closed ($statusCode)")
                    if (!manualDisconnect.get()) scheduleReconnect()
                }
            }
            return null
        }

        override fun onError(webSocket: WebSocket, error: Throwable) {
            LOG.info("Astra IDE Bridge socket error on 127.0.0.1:${target.port}: ${error.javaClass.simpleName}")
            if (activeSocketRef.compareAndSet(webSocket, null)) {
                stopPingLoop()
                if (!disposed.get()) {
                    updateState(BridgeConnectionState.DISCONNECTED, "Socket error")
                    if (!manualDisconnect.get()) scheduleReconnect()
                }
            }
        }
    }

    private fun startPingLoop() {
        stopPingLoop()
        pingTask = scheduler.scheduleAtFixedRate(
            {
                if (stateRef.get() == BridgeConnectionState.CONNECTED) {
                    sendNotification("ide/ping", JsonObject())
                }
            },
            PING_INTERVAL_MS,
            PING_INTERVAL_MS,
            TimeUnit.MILLISECONDS
        )
    }

    private fun stopPingLoop() {
        pingTask?.cancel(false)
        pingTask = null
    }

    private fun scheduleReconnect() {
        if (disposed.get() || manualDisconnect.get()) return
        cancelReconnect()
        val delay = backoffMs.getAndUpdate { current ->
            (current * 2L).coerceAtMost(MAX_BACKOFF_MS)
        }
        reconnectTask = scheduler.schedule(
            { connectNow() },
            delay,
            TimeUnit.MILLISECONDS
        )
    }

    private fun cancelReconnect() {
        reconnectTask?.cancel(false)
        reconnectTask = null
    }

    private fun closeSocketOnly() {
        stopPingLoop()
        val ws = activeSocketRef.getAndSet(null) ?: return
        synchronized(sendLock) {
            sendChain = sendChain
                .handle { _, _ -> Unit }
                .thenCompose {
                    try {
                        ws.sendClose(WebSocket.NORMAL_CLOSURE, "disconnect")
                            .orTimeout(500L, TimeUnit.MILLISECONDS)
                            .handle { _, err ->
                                if (err != null) {
                                    try {
                                        ws.abort()
                                    } catch (_: Exception) {
                                        // ignore
                                    }
                                }
                                Unit
                            }
                    } catch (_: Exception) {
                        try {
                            ws.abort()
                        } catch (_: Exception) {
                            // ignore
                        }
                        CompletableFuture.completedFuture(Unit)
                    }
                }
        }
    }

    private fun updateState(next: BridgeConnectionState, detail: String?) {
        stateRef.set(next)
        delegate.onStateChanged(next, detail)
    }

    override fun close() {
        if (!disposed.compareAndSet(false, true)) return
        manualDisconnect.set(true)
        cancelReconnect()
        discoveryWatcher.close()
        closeSocketOnly()
        scheduler.shutdownNow()
    }

    companion object {
        private const val INITIAL_BACKOFF_MS = 1_000L
        private const val MAX_BACKOFF_MS = 30_000L
        private const val PING_INTERVAL_MS = 20_000L
        private const val MAX_MESSAGE_CHARS = 4 * 1024 * 1024
        private val LOG = Logger.getInstance(IdeBridgeClient::class.java)
    }
}
