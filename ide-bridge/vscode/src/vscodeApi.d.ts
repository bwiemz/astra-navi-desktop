declare module "vscode" {
  export interface Disposable {
    dispose(): unknown;
  }

  export interface Uri {
    readonly scheme: string;
    readonly authority: string;
    readonly path: string;
    readonly fsPath: string;
    toString(skipEncoding?: boolean): string;
  }

  export namespace Uri {
    export function file(path: string): Uri;
    export function parse(value: string, strict?: boolean): Uri;
  }

  export class Position {
    readonly line: number;
    readonly character: number;
    constructor(line: number, character: number);
    isBefore(other: Position): boolean;
    isAfter(other: Position): boolean;
    isEqual(other: Position): boolean;
  }

  export class Range {
    readonly start: Position;
    readonly end: Position;
    readonly isEmpty: boolean;
    constructor(start: Position, end: Position);
    constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
    contains(positionOrRange: Position | Range): boolean;
  }

  export class Selection extends Range {
    readonly anchor: Position;
    readonly active: Position;
    constructor(anchor: Position, active: Position);
    constructor(anchorLine: number, anchorCharacter: number, activeLine: number, activeCharacter: number);
  }

  export interface TextLine {
    readonly lineNumber: number;
    readonly text: string;
    readonly range: Range;
  }

  export interface TextDocument {
    readonly uri: Uri;
    readonly fileName: string;
    readonly languageId: string;
    readonly lineCount: number;
    readonly version: number;
    readonly isDirty: boolean;
    lineAt(line: number): TextLine;
    getText(range?: Range): string;
    getWordRangeAtPosition(position: Position, regex?: RegExp): Range | undefined;
  }

  export interface TextEditor {
    readonly document: TextDocument;
    selection: Selection;
    readonly selections: readonly Selection[];
    revealRange(range: Range, revealType?: number): void;
  }

  export interface TextDocumentShowOptions {
    preview?: boolean;
    preserveFocus?: boolean;
    selection?: Range;
  }

  export interface WorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
    readonly index: number;
  }

  export interface WorkspaceConfiguration {
    get<T>(section: string): T | undefined;
    get<T>(section: string, defaultValue: T): T;
  }

  export interface Diagnostic {
    readonly range: Range;
    readonly message: string;
    readonly severity: number;
    readonly source?: string;
    readonly code?: string | number | { value: string | number; target: Uri };
  }

  export interface DiagnosticChangeEvent {
    readonly uris: readonly Uri[];
  }

  export interface DocumentSymbol {
    readonly name: string;
    readonly detail: string;
    readonly kind: number;
    readonly range: Range;
    readonly selectionRange: Range;
    readonly children: DocumentSymbol[];
  }

  export interface Location {
    readonly uri: Uri;
    readonly range: Range;
  }

  export interface LocationLink {
    readonly targetUri: Uri;
    readonly targetRange: Range;
    readonly targetSelectionRange?: Range;
  }

  export interface SymbolInformation {
    readonly name: string;
    readonly containerName: string;
    readonly kind: number;
    readonly location: Location;
  }

  export interface MarkdownString {
    readonly value: string;
  }

  export type MarkedString = string | { language: string; value: string };

  export interface Hover {
    readonly contents: readonly (MarkdownString | MarkedString)[];
    readonly range?: Range;
  }

  export interface StatusBarItem extends Disposable {
    text: string;
    tooltip?: string;
    command?: string;
    show(): void;
    hide(): void;
  }

  export interface OutputChannel extends Disposable {
    readonly name: string;
    append(value: string): void;
    appendLine(value: string): void;
    clear(): void;
    show(preserveFocus?: boolean): void;
  }

  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
    readonly extension: {
      readonly packageJSON: Record<string, unknown>;
    };
  }

  export const StatusBarAlignment: {
    readonly Left: number;
    readonly Right: number;
  };

  export const DiagnosticSeverity: {
    readonly Error: number;
    readonly Warning: number;
    readonly Information: number;
    readonly Hint: number;
  };

  export const TextEditorRevealType: {
    readonly Default: number;
    readonly InCenter: number;
    readonly InCenterIfOutsideViewport: number;
    readonly AtTop: number;
  };

  export const version: string;

  export namespace window {
    export const activeTextEditor: TextEditor | undefined;
    export const visibleTextEditors: readonly TextEditor[];
    export function showTextDocument(
      document: TextDocument,
      options?: TextDocumentShowOptions,
    ): Thenable<TextEditor>;
    export function createStatusBarItem(alignment?: number, priority?: number): StatusBarItem;
    export function createOutputChannel(name: string): OutputChannel;
    export function showInformationMessage(message: string): Thenable<string | undefined>;
    export function showWarningMessage(message: string): Thenable<string | undefined>;
    export function onDidChangeActiveTextEditor(
      listener: (editor: TextEditor | undefined) => void,
    ): Disposable;
    export function onDidChangeTextEditorSelection(
      listener: (event: { textEditor: TextEditor }) => void,
    ): Disposable;
  }

  export namespace workspace {
    export const workspaceFolders: readonly WorkspaceFolder[] | undefined;
    export function openTextDocument(uri: Uri): Thenable<TextDocument>;
    export function getConfiguration(section?: string): WorkspaceConfiguration;
    export function onDidChangeWorkspaceFolders(listener: () => void): Disposable;
    export function onDidChangeConfiguration(
      listener: (event: { affectsConfiguration(section: string): boolean }) => void,
    ): Disposable;
  }

  export namespace languages {
    export function getDiagnostics(): [Uri, Diagnostic[]][];
    export function getDiagnostics(resource: Uri): Diagnostic[];
    export function onDidChangeDiagnostics(
      listener: (event: DiagnosticChangeEvent) => void,
    ): Disposable;
  }

  export namespace commands {
    export function registerCommand(
      command: string,
      callback: (...args: unknown[]) => unknown,
    ): Disposable;
    export function executeCommand<T = unknown>(
      command: string,
      ...rest: unknown[]
    ): Thenable<T>;
  }
}
