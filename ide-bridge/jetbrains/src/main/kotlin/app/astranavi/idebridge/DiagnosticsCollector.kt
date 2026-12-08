package app.astranavi.idebridge

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.ex.MarkupModelEx
import com.intellij.openapi.editor.ex.RangeHighlighterEx
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.editor.impl.event.MarkupModelListener
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import java.io.Closeable
import java.nio.file.Path
import java.util.Collections
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Collects live diagnostics directly from the IntelliJ Platform frontend
 * [DocumentMarkupModel] / [MarkupModelEx] via [HighlightInfo.fromRangeHighlighter].
 *
 * In JetBrains Rider, ReSharper's C++/UHT/Clang backend highlights are projected into
 * the IntelliJ frontend [DocumentMarkupModel] as [RangeHighlighter] entries, allowing this
 * plugin to stream Rider diagnostics with ZERO C# backend DLLs.
 */
class DiagnosticsCollector(
    private val project: Project,
    private val onFileDiagnosticsChanged: (filePath: String, diagnostics: JsonArray) -> Unit
) : Closeable {

    private val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "astra-ide-bridge-diagnostics").apply { isDaemon = true }
    }
    private val pendingTasks = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val attachedModels: MutableSet<MarkupModelEx> =
        Collections.newSetFromMap(WeakHashMap())

    fun attachToDocument(document: Document, virtualFile: VirtualFile, parentDisposable: Disposable) {
        val model = ReadAction.compute<MarkupModelEx?, RuntimeException> {
            DocumentMarkupModel.forDocument(document, project, false) as? MarkupModelEx
        } ?: return

        val shouldAttach = synchronized(attachedModels) {
            attachedModels.add(model)
        }
        if (!shouldAttach) return

        model.addMarkupModelListener(
            parentDisposable,
            object : MarkupModelListener {
                override fun afterAdded(highlighter: RangeHighlighterEx) {
                    if (HighlightInfo.fromRangeHighlighter(highlighter) != null) {
                        scheduleDocumentPush(document, virtualFile)
                    }
                }

                override fun beforeRemoved(highlighter: RangeHighlighterEx) {
                    if (HighlightInfo.fromRangeHighlighter(highlighter) != null) {
                        scheduleDocumentPush(document, virtualFile)
                    }
                }

                override fun attributesChanged(
                    highlighter: RangeHighlighterEx,
                    renderersChanged: Boolean,
                    fontStyleOrColorChanged: Boolean
                ) {
                    if (HighlightInfo.fromRangeHighlighter(highlighter) != null) {
                        scheduleDocumentPush(document, virtualFile)
                    }
                }
            }
        )
    }

    fun scheduleDocumentPush(document: Document, virtualFile: VirtualFile) {
        if (project.isDisposed || !virtualFile.isInLocalFileSystem) return
        val canonicalRoot = CursorAndNavigation.canonicalProjectRoot(project) ?: return
        val canonicalFile = CursorAndNavigation.resolveIfContained(virtualFile.path, canonicalRoot) ?: return
        val key = canonicalFile.toString()

        pendingTasks.remove(key)?.cancel(false)
        val future = scheduler.schedule(
            {
                pendingTasks.remove(key)
                if (project.isDisposed) return@schedule
                val diagnostics = collectForDocument(document, virtualFile, canonicalRoot = canonicalRoot)
                onFileDiagnosticsChanged(key, diagnostics)
            },
            DEBOUNCE_MS,
            TimeUnit.MILLISECONDS
        )
        pendingTasks[key] = future
    }

    fun collectForDocument(
        document: Document,
        virtualFile: VirtualFile,
        filterSeverity: String? = null,
        canonicalRoot: Path? = CursorAndNavigation.canonicalProjectRoot(project)
    ): JsonArray {
        val out = JsonArray()
        if (project.isDisposed || !virtualFile.isInLocalFileSystem || canonicalRoot == null) {
            return out
        }
        val canonicalFile = CursorAndNavigation.resolveIfContained(virtualFile.path, canonicalRoot)
            ?: return out

        ReadAction.run<RuntimeException> {
            val markupModel = DocumentMarkupModel.forDocument(document, project, false) as? MarkupModelEx
                ?: return@run
            val highlighters: Array<RangeHighlighter> = markupModel.allHighlighters
            val docLength = document.textLength
            val lineCount = document.lineCount

            for (highlighter in highlighters) {
                if (out.size() >= MAX_DIAGNOSTICS_PER_FILE) break
                if (!highlighter.isValid) continue

                val info = HighlightInfo.fromRangeHighlighter(highlighter) ?: continue
                val severity = mapSeverity(info.severity) ?: continue
                if (filterSeverity != null && filterSeverity != severity) continue

                val rawMessage = info.description?.trim().orEmpty()
                if (rawMessage.isEmpty()) continue

                val startOffset = info.startOffset.coerceIn(0, docLength)
                val endOffset = info.endOffset.coerceIn(startOffset, docLength)

                val startLine0 = if (lineCount > 0) document.getLineNumber(startOffset) else 0
                val startCol0 = if (lineCount > 0) {
                    (startOffset - document.getLineStartOffset(startLine0)).coerceAtLeast(0)
                } else {
                    0
                }
                val endLine0 = if (lineCount > 0) document.getLineNumber(endOffset) else startLine0
                val endCol0 = if (lineCount > 0) {
                    (endOffset - document.getLineStartOffset(endLine0)).coerceAtLeast(0)
                } else {
                    startCol0
                }

                val item = JsonObject().apply {
                    addProperty("file", canonicalFile.toString())
                    addProperty("uri", canonicalFile.toUri().toString())
                    addProperty("line", startLine0 + 1)
                    addProperty("column", startCol0 + 1)
                    addProperty("endLine", (endLine0 + 1).coerceAtLeast(startLine0 + 1))
                    addProperty("endColumn", endCol0 + 1)
                    addProperty("severity", severity)
                    addProperty("message", rawMessage.take(MAX_MESSAGE_CHARS))
                    val sourceName = resolveSourceName(info)
                    if (sourceName != null) {
                        addProperty("source", sourceName.take(MAX_SOURCE_CHARS))
                    }
                    val inspectionId = info.inspectionToolId?.trim().orEmpty()
                    if (inspectionId.isNotEmpty()) {
                        addProperty("code", inspectionId.take(MAX_CODE_CHARS))
                    }
                }
                out.add(item)
            }
        }

        return out
    }

    fun collectAll(
        filterWorkspace: String? = null,
        filterFile: String? = null,
        filterSeverity: String? = null
    ): JsonArray {
        val out = JsonArray()
        if (project.isDisposed) return out

        val canonicalRoot = CursorAndNavigation.canonicalProjectRoot(project) ?: return out
        val canonicalWorkspace = if (!filterWorkspace.isNullOrBlank()) {
            CursorAndNavigation.resolveContainedDirectory(filterWorkspace, canonicalRoot) ?: return out
        } else {
            canonicalRoot
        }
        val canonicalFilterFile = if (!filterFile.isNullOrBlank()) {
            CursorAndNavigation.resolveIfContained(filterFile, canonicalWorkspace) ?: return out
        } else {
            null
        }

        val openFiles = FileEditorManager.getInstance(project).openFiles
        val docManager = FileDocumentManager.getInstance()

        for (vFile in openFiles) {
            if (out.size() >= MAX_TOTAL_DIAGNOSTICS) break
            if (!vFile.isInLocalFileSystem) continue
            val canonFile = CursorAndNavigation.resolveIfContained(vFile.path, canonicalWorkspace)
                ?: continue
            if (canonicalFilterFile != null && canonFile != canonicalFilterFile) {
                continue
            }
            val document = ReadAction.compute<Document?, RuntimeException> {
                docManager.getDocument(vFile)
            } ?: continue

            val fileDiags = collectForDocument(
                document = document,
                virtualFile = vFile,
                filterSeverity = filterSeverity,
                canonicalRoot = canonicalWorkspace
            )
            for (elem in fileDiags) {
                if (out.size() >= MAX_TOTAL_DIAGNOSTICS) break
                out.add(elem)
            }
        }

        return out
    }

    override fun close() {
        for (future in pendingTasks.values) {
            future.cancel(false)
        }
        pendingTasks.clear()
        scheduler.shutdownNow()
    }

    companion object {
        const val MAX_DIAGNOSTICS_PER_FILE = 200
        const val MAX_TOTAL_DIAGNOSTICS = 5_000
        const val MAX_MESSAGE_CHARS = 1_000
        const val MAX_SOURCE_CHARS = 80
        const val MAX_CODE_CHARS = 64
        const val DEBOUNCE_MS = 200L

        fun mapSeverity(severity: HighlightSeverity): String? = when {
            severity >= HighlightSeverity.ERROR -> "error"
            severity >= HighlightSeverity.WARNING -> "warning"
            severity >= HighlightSeverity.WEAK_WARNING -> "info"
            severity >= HighlightSeverity.INFORMATION -> "hint"
            else -> null
        }

        private fun resolveSourceName(info: HighlightInfo): String? {
            val toolId = info.inspectionToolId?.trim().orEmpty()
            if (toolId.isNotEmpty()) return "jetbrains-inspection"
            return "jetbrains-daemon"
        }
    }
}
