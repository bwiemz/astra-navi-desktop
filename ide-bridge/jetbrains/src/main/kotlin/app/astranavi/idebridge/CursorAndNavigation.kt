package app.astranavi.idebridge

import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.intellij.ide.structureView.StructureViewTreeElement
import com.intellij.ide.structureView.TreeBasedStructureViewBuilder
import com.intellij.lang.LanguageStructureViewBuilder
import com.intellij.navigation.NavigationItem
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiNamedElement
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference

/**
 * Reads active editor cursor/selection/symbol context and executes workspace-contained
 * `ide/openLocation` navigation.
 *
 * Security invariant: EVERY target file and workspace path is canonicalized with
 * [Path.toRealPath] and strictly verified against the project's canonical `basePath`,
 * rejecting `..` traversals, NUL/control characters, symlink escapes, and non-regular files.
 */
object CursorAndNavigation {

    const val MAX_PATH_CHARS = 1_024
    const val MAX_LINE_TEXT_CHARS = 1_000
    const val MAX_SELECTION_CHARS = 4_000
    const val MAX_SYMBOL_NAME_CHARS = 200

    fun canonicalProjectRoot(project: Project): Path? {
        val basePath = project.basePath?.trim().orEmpty()
        if (basePath.isEmpty() || containsUnsafeChars(basePath)) return null
        return try {
            val real = Paths.get(basePath).toRealPath()
            if (Files.isDirectory(real)) real else null
        } catch (_: Exception) {
            null
        }
    }

    fun resolveContainedDirectory(rawPath: String, canonicalRoot: Path): Path? {
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_PATH_CHARS || containsUnsafeChars(trimmed)) {
            return null
        }
        return try {
            val parsed = Paths.get(trimmed)
            val candidate = if (parsed.isAbsolute) parsed else canonicalRoot.resolve(parsed)
            if (!candidate.normalize().startsWith(canonicalRoot)) return null
            val real = candidate.toRealPath()
            if (!real.startsWith(canonicalRoot) || !Files.isDirectory(real)) return null
            real
        } catch (_: Exception) {
            null
        }
    }

    fun resolveIfContained(rawPath: String, canonicalRoot: Path): Path? {
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_PATH_CHARS || containsUnsafeChars(trimmed)) {
            return null
        }
        return try {
            val parsed = Paths.get(trimmed)
            val candidate = if (parsed.isAbsolute) parsed else canonicalRoot.resolve(parsed)
            // Lexical check first rejects raw `..` escapes even before filesystem resolution.
            if (!candidate.normalize().startsWith(canonicalRoot)) return null
            // Canonical realpath check defeats symlink escapes pointing outside project basePath.
            val real = candidate.toRealPath()
            if (!real.startsWith(canonicalRoot)) return null
            real
        } catch (_: Exception) {
            null
        }
    }

    fun resolveContainedRegularFile(
        rawFile: String,
        project: Project,
        requestedWorkspace: String? = null
    ): Path {
        if (rawFile.isEmpty() || rawFile.length > MAX_PATH_CHARS || containsUnsafeChars(rawFile)) {
            throw IllegalArgumentException("Refused invalid file path for ide/openLocation.")
        }
        val trimmed = rawFile.trim()
        if (trimmed.isEmpty() || hasDotDotSegment(trimmed)) {
            throw SecurityException("Refused traversal or empty file path for ide/openLocation.")
        }

        val canonicalRoot = canonicalProjectRoot(project)
            ?: throw SecurityException("Refused ide/openLocation: project has no canonical basePath.")

        val scopeRoot = if (!requestedWorkspace.isNullOrBlank()) {
            resolveContainedDirectory(requestedWorkspace, canonicalRoot)
                ?: throw SecurityException("Refused ide/openLocation for workspace outside open project.")
        } else {
            canonicalRoot
        }

        val parsed = Paths.get(trimmed)
        val candidate = if (parsed.isAbsolute) parsed else scopeRoot.resolve(parsed)
        if (!candidate.normalize().startsWith(scopeRoot)) {
            throw SecurityException("Refused opening file outside project basePath.")
        }

        val realTarget = try {
            candidate.toRealPath()
        } catch (_: Exception) {
            throw SecurityException("Refused opening missing or unresolvable file.")
        }

        if (!realTarget.startsWith(canonicalRoot) || !realTarget.startsWith(scopeRoot)) {
            throw SecurityException("Refused opening symlink or file escaping project basePath.")
        }
        if (!Files.isRegularFile(realTarget)) {
            throw SecurityException("Refused opening a non-regular file path.")
        }
        return realTarget
    }

    fun collectCursorContext(project: Project, filterWorkspace: String? = null): JsonObject? {
        if (project.isDisposed) return null
        val canonicalRoot = canonicalProjectRoot(project) ?: return null
        val scopeRoot = if (!filterWorkspace.isNullOrBlank()) {
            resolveContainedDirectory(filterWorkspace, canonicalRoot) ?: return null
        } else {
            canonicalRoot
        }

        return ReadAction.compute<JsonObject?, RuntimeException> {
            val editorManager = FileEditorManager.getInstance(project)
            var active = true
            var editor: Editor? = editorManager.selectedTextEditor
            if (editor == null) {
                active = false
                editor = editorManager.selectedEditors
                    .filterIsInstance<TextEditor>()
                    .firstOrNull()
                    ?.editor
            }
            val currentEditor = editor ?: return@compute null
            val document = currentEditor.document
            val vFile = FileDocumentManager.getInstance().getFile(document) ?: return@compute null
            if (!vFile.isInLocalFileSystem) return@compute null

            val canonicalFile = resolveIfContained(vFile.path, scopeRoot) ?: return@compute null
            val caret = currentEditor.caretModel.primaryCaret
            val logicalPos = caret.logicalPosition
            val offset = caret.offset.coerceIn(0, document.textLength)
            val lineCount = document.lineCount
            val line0 = if (lineCount > 0) logicalPos.line.coerceIn(0, lineCount - 1) else 0
            val lineText = if (lineCount > 0) {
                val start = document.getLineStartOffset(line0)
                val end = document.getLineEndOffset(line0)
                document.charsSequence.subSequence(start, end).toString().take(MAX_LINE_TEXT_CHARS)
            } else {
                ""
            }
            val selection = currentEditor.selectionModel.selectedText
                ?.take(MAX_SELECTION_CHARS)
                .orEmpty()
            val word = extractWordAtOffset(document, offset)
            // Logical positions are 0-based; the wire is 1-based, as for line and column above.
            // Offsets, not the selection model's VisualPosition (wrong under folding or soft wrap).
            // With no selection both offsets are the caret's, which is the empty range.
            val selStart = currentEditor.offsetToLogicalPosition(
                currentEditor.selectionModel.selectionStart.coerceIn(0, document.textLength)
            )
            val selEnd = currentEditor.offsetToLogicalPosition(
                currentEditor.selectionModel.selectionEnd.coerceIn(0, document.textLength)
            )
            val documentVersion = document.modificationStamp.coerceAtLeast(0L)
            val dirty = FileDocumentManager.getInstance().isDocumentUnsaved(document)

            val psiFile = PsiDocumentManager.getInstance(project).getPsiFile(document)
            val languageId = resolveLanguageId(psiFile, vFile)
            val (symbolJson, enclosingJson) = extractSymbolPair(psiFile, document, offset)

            JsonObject().apply {
                addProperty("file", canonicalFile.toString())
                addProperty("uri", canonicalFile.toUri().toString())
                addProperty("languageId", languageId)
                addProperty("line", logicalPos.line + 1)
                addProperty("column", logicalPos.column + 1)
                addProperty("lineText", lineText)
                addProperty("selection", selection)
                if (!word.isNullOrEmpty()) {
                    addProperty("word", word.take(MAX_SYMBOL_NAME_CHARS))
                }
                if (symbolJson != null) add("symbol", symbolJson) else add("symbol", JsonNull.INSTANCE)
                if (enclosingJson != null) {
                    add("enclosingSymbol", enclosingJson)
                } else {
                    add("enclosingSymbol", JsonNull.INSTANCE)
                }
                addProperty("active", active)
                add("selectionRange", JsonObject().apply {
                    addProperty("startLine", selStart.line + 1)
                    addProperty("startColumn", selStart.column + 1)
                    addProperty("endLine", selEnd.line + 1)
                    addProperty("endColumn", selEnd.column + 1)
                })
                addProperty("documentVersion", documentVersion)
                addProperty("dirty", dirty)
            }
        }
    }

    fun openLocation(project: Project, params: JsonObject): JsonObject {
        val rawFile = params.get("file")?.takeIf { it.isJsonPrimitive }?.asString.orEmpty()
        val reqWorkspace = params.get("workspace")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
        val canonicalTarget = resolveContainedRegularFile(rawFile, project, reqWorkspace)

        val line = params.get("line")?.takeIf { it.isJsonPrimitive }?.asInt?.coerceAtLeast(1) ?: 1
        val column = params.get("column")?.takeIf { it.isJsonPrimitive }?.asInt?.coerceAtLeast(1) ?: 1
        val preserveFocus = params.get("preserveFocus")?.takeIf { it.isJsonPrimitive }?.asBoolean ?: false

        val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(canonicalTarget)
            ?: throw IllegalStateException("Could not locate verified file in IntelliJ VFS.")

        val actualPos = AtomicReference(Pair(line, column))
        val navError = AtomicReference<Throwable?>(null)

        ApplicationManager.getApplication().invokeAndWait {
            try {
                if (project.isDisposed) {
                    throw IllegalStateException("Project is disposed.")
                }
                val descriptor = OpenFileDescriptor(project, vFile, line - 1, column - 1)
                val editor = FileEditorManager.getInstance(project)
                    .openTextEditor(descriptor, !preserveFocus)
                if (editor != null) {
                    val doc = editor.document
                    val clampedLine0 = if (doc.lineCount > 0) {
                        (line - 1).coerceIn(0, doc.lineCount - 1)
                    } else {
                        0
                    }
                    val lineLen = if (doc.lineCount > 0) {
                        doc.getLineEndOffset(clampedLine0) - doc.getLineStartOffset(clampedLine0)
                    } else {
                        0
                    }
                    val clampedCol0 = (column - 1).coerceIn(0, lineLen.coerceAtLeast(0))
                    actualPos.set(Pair(clampedLine0 + 1, clampedCol0 + 1))
                } else {
                    descriptor.navigate(!preserveFocus)
                }
            } catch (err: Throwable) {
                navError.set(err)
            }
        }

        navError.get()?.let { throw it }
        val (resolvedLine, resolvedCol) = actualPos.get()

        return JsonObject().apply {
            addProperty("ok", true)
            addProperty("file", canonicalTarget.toString())
            addProperty("line", resolvedLine)
            addProperty("column", resolvedCol)
        }
    }

    private fun extractSymbolPair(
        psiFile: PsiFile?,
        document: Document,
        offset: Int
    ): Pair<JsonObject?, JsonObject?> {
        if (psiFile == null) return Pair(null, null)

        // 1. Primary path: walk PSI parents from caret offset for PsiNamedElement / NavigationItem.
        val chain = mutableListOf<JsonObject>()
        var current: PsiElement? = psiFile.findElementAt(offset)
            ?: if (offset > 0) psiFile.findElementAt(offset - 1) else null

        while (current != null && current != psiFile && chain.size < 2) {
            val name = extractPsiSymbolName(current)
            val range = current.textRange
            if (!name.isNullOrBlank() && range != null) {
                chain.add(
                    buildSymbolJson(
                        name = name,
                        kind = classifyPsiKind(current),
                        document = document,
                        startOffset = range.startOffset,
                        endOffset = range.endOffset
                    )
                )
            }
            current = current.parent
        }

        if (chain.isNotEmpty()) {
            val innermost = chain[0]
            val enclosing = chain.getOrNull(1)
            if (enclosing != null) {
                innermost.addProperty("containerName", enclosing.get("name").asString)
            }
            return Pair(innermost, enclosing)
        }

        // 2. Fallback: StructureView tree lookup when PSI named parents are unavailable.
        val svSymbol = findStructureViewSymbol(psiFile, document, offset)
        return Pair(svSymbol, null)
    }

    private fun findStructureViewSymbol(
        psiFile: PsiFile,
        document: Document,
        offset: Int
    ): JsonObject? {
        return try {
            val builder = LanguageStructureViewBuilder.INSTANCE.getStructureViewBuilder(psiFile)
                as? TreeBasedStructureViewBuilder
                ?: return null
            val model = builder.createStructureViewModel(null)
            try {
                var best: JsonObject? = null
                var bestSpan = Int.MAX_VALUE

                fun visit(element: StructureViewTreeElement) {
                    val value = element.value
                    if (value is PsiElement) {
                        val range = value.textRange
                        if (range != null && offset in range.startOffset..range.endOffset) {
                            val name = element.presentation.presentableText?.trim().orEmpty()
                            val span = range.length
                            if (name.isNotEmpty() && value != psiFile && span < bestSpan) {
                                bestSpan = span
                                best = buildSymbolJson(
                                    name = name,
                                    kind = classifyPsiKind(value),
                                    document = document,
                                    startOffset = range.startOffset,
                                    endOffset = range.endOffset
                                )
                            }
                        }
                    }
                    for (child in element.children) {
                        if (child is StructureViewTreeElement) {
                            visit(child)
                        }
                    }
                }

                visit(model.root)
                best
            } finally {
                Disposer.dispose(model)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun buildSymbolJson(
        name: String,
        kind: String,
        document: Document,
        startOffset: Int,
        endOffset: Int
    ): JsonObject {
        val docLen = document.textLength
        val lineCount = document.lineCount
        val safeStart = startOffset.coerceIn(0, docLen)
        val safeEnd = endOffset.coerceIn(safeStart, docLen)
        val startLine0 = if (lineCount > 0) document.getLineNumber(safeStart) else 0
        val endLine0 = if (lineCount > 0) document.getLineNumber(safeEnd) else startLine0
        val startCol0 = if (lineCount > 0) {
            (safeStart - document.getLineStartOffset(startLine0)).coerceAtLeast(0)
        } else {
            0
        }
        val endCol0 = if (lineCount > 0) {
            (safeEnd - document.getLineStartOffset(endLine0)).coerceAtLeast(0)
        } else {
            startCol0
        }

        val rangeObj = JsonObject().apply {
            addProperty("startLine", startLine0 + 1)
            addProperty("startColumn", startCol0 + 1)
            addProperty("endLine", (endLine0 + 1).coerceAtLeast(startLine0 + 1))
            addProperty("endColumn", endCol0 + 1)
        }
        return JsonObject().apply {
            addProperty("name", name.take(MAX_SYMBOL_NAME_CHARS))
            addProperty("kind", kind)
            add("range", rangeObj)
        }
    }

    private fun extractPsiSymbolName(element: PsiElement): String? {
        if (element is PsiNamedElement) {
            val n = element.name?.trim()
            if (!n.isNullOrEmpty()) return n
        }
        if (element is NavigationItem) {
            val n = element.name?.trim()
            if (!n.isNullOrEmpty()) return n
        }
        return null
    }

    private fun classifyPsiKind(element: PsiElement): String {
        val className = element.javaClass.simpleName.lowercase(Locale.ROOT)
        return when {
            "class" in className -> "class"
            "interface" in className -> "interface"
            "struct" in className -> "struct"
            "enum" in className -> "enum"
            "method" in className -> "method"
            "function" in className || "fun" in className -> "function"
            "property" in className -> "property"
            "field" in className -> "field"
            "namespace" in className || "package" in className -> "namespace"
            else -> "symbol"
        }
    }

    private fun resolveLanguageId(psiFile: PsiFile?, vFile: VirtualFile): String {
        val raw = psiFile?.language?.id?.trim().orEmpty()
            .ifEmpty { vFile.fileType.name.trim() }
            .ifEmpty { "plaintext" }
        return raw.lowercase(Locale.ROOT).take(64)
    }

    private fun extractWordAtOffset(document: Document, offset: Int): String? {
        val chars = document.charsSequence
        if (chars.isEmpty()) return null
        val pos = offset.coerceIn(0, chars.length - 1)
        fun isIdent(ch: Char): Boolean = ch.isLetterOrDigit() || ch == '_'
        var start = pos
        if (!isIdent(chars[start]) && start > 0 && isIdent(chars[start - 1])) {
            start -= 1
        }
        if (!isIdent(chars[start])) return null
        var end = start
        while (start > 0 && isIdent(chars[start - 1])) start -= 1
        while (end + 1 < chars.length && isIdent(chars[end + 1])) end += 1
        return chars.subSequence(start, end + 1).toString()
    }

    private fun containsUnsafeChars(value: String): Boolean {
        for (ch in value) {
            if (ch == '\u0000' || ch.code < 0x20 || ch.code == 0x7f) return true
        }
        return false
    }

    private fun hasDotDotSegment(rawPath: String): Boolean {
        val parts = rawPath.replace('\\', '/').split('/')
        return parts.any { it == ".." }
    }
}
