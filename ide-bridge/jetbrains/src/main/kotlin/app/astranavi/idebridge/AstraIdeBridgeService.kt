package app.astranavi.idebridge

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationInfo
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.vfs.VirtualFile
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Normalizes IntelliJ Platform `ApplicationInfo.versionName` into a canonical Astra IDE slug
 * (e.g., `"JetBrains Rider"` -> `"jetbrains-rider"`).
 */
fun detectJetBrainsIdeSlug(versionName: String): String {
    val lower = versionName.lowercase(Locale.ROOT)
    return when {
        "rider" in lower -> "jetbrains-rider"
        "clion" in lower -> "jetbrains-clion"
        "pycharm" in lower -> "jetbrains-pycharm"
        "webstorm" in lower -> "jetbrains-webstorm"
        "goland" in lower -> "jetbrains-goland"
        "rustrover" in lower -> "jetbrains-rustrover"
        "android studio" in lower -> "android-studio"
        else -> "jetbrains-intellij"
    }
}

/**
 * Project-level IntelliJ Platform service managing Astra Navi IDE Bridge lifecycle,
 * live `DocumentMarkupModel` diagnostics streaming, debounced cursor updates, and
 * workspace-contained `ide/openLocation` RPC handling across Rider/CLion/IntelliJ/PyCharm/WebStorm.
 */
@Service(Service.Level.PROJECT)
class AstraIdeBridgeService(private val project: Project) : Disposable {

    private val started = AtomicBoolean(false)
    private val clientId = "jetbrains-${UUID.randomUUID().toString().take(12)}"
    private val cursorScheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "astra-ide-bridge-cursor").apply { isDaemon = true }
    }
    @Volatile
    private var pendingCursorPush: ScheduledFuture<*>? = null

    private val diagnosticsCollector = DiagnosticsCollector(project) { filePath, diagnostics ->
        if (client.connectionState() != BridgeConnectionState.CONNECTED) return@DiagnosticsCollector
        val params = JsonObject().apply {
            addProperty("file", filePath)
            add("diagnostics", diagnostics)
        }
        client.sendNotification("ide/diagnosticsChanged", params)
    }

    private val client = IdeBridgeClient(
        delegate = object : IdeBridgeDelegate {
            override fun buildHelloParams(): JsonObject = buildHelloPayload()

            override fun onWelcome(sessionId: String) {
                LOG.info("Astra IDE Bridge handshake accepted (session=$sessionId).")
                pushFullDiagnosticsSnapshot()
                pushCursorNow()
            }

            override fun onRpcRequest(
                method: String,
                params: JsonObject,
                requestId: String
            ): JsonElement = handleRpcRequest(method, params)

            override fun onStateChanged(state: BridgeConnectionState, detail: String?) {
                LOG.debug("Astra IDE Bridge state=$state detail=${detail.orEmpty()}")
            }
        }
    )

    fun start() {
        if (project.isDisposed || !started.compareAndSet(false, true)) return

        val connection = project.messageBus.connect(this)

        connection.subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun fileOpened(source: FileEditorManager, file: VirtualFile) {
                    attachDiagnosticsForFile(file)
                }

                override fun selectionChanged(event: FileEditorManagerEvent) {
                    event.newFile?.let { attachDiagnosticsForFile(it) }
                    scheduleCursorPush()
                }
            }
        )

        connection.subscribe(
            DaemonCodeAnalyzer.DAEMON_EVENT_TOPIC,
            object : DaemonCodeAnalyzer.DaemonListener {
                override fun daemonFinished(fileEditors: Collection<FileEditor>) {
                    for (editor in fileEditors) {
                        val textEditor = editor as? TextEditor ?: continue
                        val doc = textEditor.editor.document
                        val vFile = FileDocumentManager.getInstance().getFile(doc) ?: continue
                        diagnosticsCollector.attachToDocument(doc, vFile, this@AstraIdeBridgeService)
                        diagnosticsCollector.scheduleDocumentPush(doc, vFile)
                    }
                }
            }
        )

        EditorFactory.getInstance().eventMulticaster.addCaretListener(
            object : CaretListener {
                override fun caretPositionChanged(event: CaretEvent) {
                    if (event.editor.project == project) {
                        scheduleCursorPush()
                    }
                }
            },
            this
        )

        for (openFile in FileEditorManager.getInstance(project).openFiles) {
            attachDiagnosticsForFile(openFile)
        }

        client.start()
    }

    fun reconnect() {
        client.reconnect()
    }

    fun statusSummary(): String {
        val state = client.connectionState()
        val port = client.connectedPort()
        val root = CursorAndNavigation.canonicalProjectRoot(project)?.toString() ?: "(no basePath)"
        return when (state) {
            BridgeConnectionState.CONNECTED ->
                "Connected to Astra Navi Desktop on 127.0.0.1:${port ?: 0} (workspace: $root)"
            BridgeConnectionState.CONNECTING ->
                "Connecting to Astra Navi Desktop on 127.0.0.1..."
            BridgeConnectionState.DISCONNECTED ->
                "Disconnected from Astra Navi Desktop. Ensure Astra Navi is running and click Reconnect."
        }
    }

    private fun buildHelloPayload(): JsonObject {
        val appInfo = ApplicationInfo.getInstance()
        val versionName = appInfo.versionName ?: "IntelliJ IDEA"
        val ideSlug = detectJetBrainsIdeSlug(versionName)
        val workspaces = JsonArray()
        CursorAndNavigation.canonicalProjectRoot(project)?.let { workspaces.add(it.toString()) }

        val capabilities = JsonArray().apply {
            add("diagnostics")
            add("cursorContext")
            add("openLocation")
        }

        return JsonObject().apply {
            addProperty("clientId", clientId)
            addProperty("ide", ideSlug)
            addProperty("clientName", ideSlug)
            addProperty("ideDisplayName", versionName)
            addProperty("ideVersion", appInfo.fullVersion ?: "2024.3")
            addProperty("extensionVersion", EXTENSION_VERSION)
            addProperty("protocolVersion", PROTOCOL_VERSION)
            add("workspaces", workspaces)
            add("capabilities", capabilities)
        }
    }

    private fun handleRpcRequest(method: String, params: JsonObject): JsonElement {
        return when (method) {
            "ide/getDiagnostics" -> {
                val ws = params.get("workspace")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                val file = params.get("file")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                val severity = params.get("severity")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                val diagnostics = diagnosticsCollector.collectAll(
                    filterWorkspace = ws,
                    filterFile = file,
                    filterSeverity = severity
                )
                JsonObject().apply { add("diagnostics", diagnostics) }
            }

            "ide/getCursorContext" -> {
                val ws = params.get("workspace")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                val cursor = CursorAndNavigation.collectCursorContext(project, ws)
                JsonObject().apply {
                    if (cursor != null) add("cursor", cursor) else add("cursor", JsonNull.INSTANCE)
                }
            }

            "ide/openLocation" -> CursorAndNavigation.openLocation(project, params)

            "ide/runTests" -> JsonObject().apply {
                // Delegate test execution cleanly to Astra Navi's direct sandboxed runner.
                addProperty("delegateToDirect", true)
            }

            else -> throw UnsupportedOperationException("Unsupported IDE Bridge RPC method: $method")
        }
    }

    private fun attachDiagnosticsForFile(file: VirtualFile) {
        if (!file.isInLocalFileSystem || project.isDisposed) return
        val doc = ReadAction.compute<Document?, RuntimeException> {
            FileDocumentManager.getInstance().getDocument(file)
        } ?: return
        diagnosticsCollector.attachToDocument(doc, file, this)
    }

    private fun pushFullDiagnosticsSnapshot() {
        val all = diagnosticsCollector.collectAll()
        val params = JsonObject().apply {
            addProperty("fullSync", true)
            add("diagnostics", all)
        }
        client.sendNotification("ide/diagnosticsChanged", params)
    }

    private fun scheduleCursorPush() {
        if (project.isDisposed || client.connectionState() != BridgeConnectionState.CONNECTED) return
        pendingCursorPush?.cancel(false)
        pendingCursorPush = cursorScheduler.schedule(
            { pushCursorNow() },
            CURSOR_DEBOUNCE_MS,
            TimeUnit.MILLISECONDS
        )
    }

    private fun pushCursorNow() {
        if (project.isDisposed || client.connectionState() != BridgeConnectionState.CONNECTED) return
        val cursor = CursorAndNavigation.collectCursorContext(project)
        val params = JsonObject().apply {
            if (cursor != null) add("cursor", cursor) else add("cursor", JsonNull.INSTANCE)
        }
        client.sendNotification("ide/cursorChanged", params)
    }

    override fun dispose() {
        pendingCursorPush?.cancel(false)
        pendingCursorPush = null
        cursorScheduler.shutdownNow()
        diagnosticsCollector.close()
        client.close()
    }

    companion object {
        private const val PROTOCOL_VERSION = 1
        private const val EXTENSION_VERSION = "0.1.0"
        private const val CURSOR_DEBOUNCE_MS = 180L
        private val LOG = Logger.getInstance(AstraIdeBridgeService::class.java)
    }
}

class AstraIdeBridgeStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        project.service<AstraIdeBridgeService>().start()
    }
}

class AstraIdeBridgeStatusAction : AnAction() {
    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val summary = project.service<AstraIdeBridgeService>().statusSummary()
        NotificationGroupManager.getInstance()
            .getNotificationGroup("Astra Navi IDE Bridge")
            .createNotification("Astra Navi IDE Bridge", summary, NotificationType.INFORMATION)
            .notify(project)
    }
}

class AstraIdeBridgeReconnectAction : AnAction() {
    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        project.service<AstraIdeBridgeService>().reconnect()
    }
}
