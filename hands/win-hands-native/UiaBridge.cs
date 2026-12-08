using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.Json;

namespace AstraNavi.WinHands;

[SupportedOSPlatform("windows")]
internal static partial class Win32Bridge
{
    // --- UI Automation COM Pattern IDs, ControlType IDs, and IIDs (UIAutomationClient.h) ---

    private const int UiaInvokePatternId = 10000;
    private const int UiaValuePatternId = 10002;
    private const int UiaExpandCollapsePatternId = 10005;
    private const int UiaSelectionItemPatternId = 10010;
    private const int UiaTogglePatternId = 10015;

    private const int UiaControlTypeButton = 50000;
    private const int UiaControlTypeCheckBox = 50002;
    private const int UiaControlTypeComboBox = 50003;
    private const int UiaControlTypeEdit = 50004;
    private const int UiaControlTypeHyperlink = 50005;
    private const int UiaControlTypeListItem = 50007;
    private const int UiaControlTypeMenuBar = 50010;
    private const int UiaControlTypeMenuItem = 50011;
    private const int UiaControlTypeRadioButton = 50013;
    private const int UiaControlTypeScrollBar = 50014;
    private const int UiaControlTypeSlider = 50015;
    private const int UiaControlTypeSpinner = 50016;
    private const int UiaControlTypeTabItem = 50019;
    private const int UiaControlTypeTreeItem = 50024;
    private const int UiaControlTypeCustom = 50025;
    private const int UiaControlTypeGroup = 50026;
    private const int UiaControlTypeThumb = 50027;
    private const int UiaControlTypeDataItem = 50029;
    private const int UiaControlTypeDocument = 50030;
    private const int UiaControlTypeSplitButton = 50031;
    private const int UiaControlTypeWindow = 50032;
    private const int UiaControlTypePane = 50033;
    private const int UiaControlTypeTitleBar = 50037;
    private const int UiaControlTypeSeparator = 50038;

    private const int UiaToggleStateOn = 1;
    private const int UiaExpandCollapseCollapsed = 0;
    private const int UiaExpandCollapseExpanded = 1;

    private const int DefaultUiaMaxDepth = 16;
    private const int MaxUiaAllowedDepth = 32;
    private const int DefaultUiaMaxElements = 80;
    private const int MaxUiaAllowedElements = 200;
    private const int MaxUiaVisitedNodes = 2500;
    private const int MaxUiaChildrenPerNode = 256;
    private const int MaxUiaNameChars = 120;
    private const int MaxUiaValueChars = 160;

    // CLSID_CUIAutomation8 = {e22ad333-b25f-460c-83d0-0581107395c9}
    private static readonly Guid ClsidCuiAutomation8 = new("e22ad333-b25f-460c-83d0-0581107395c9");
    // IID_IUIAutomation2 = {34723aff-0c9d-49d0-9896-7ab52df8cd8a}
    private static readonly Guid IidIuiAutomation2 = new("34723aff-0c9d-49d0-9896-7ab52df8cd8a");
    // IID_IUIAutomationInvokePattern = {fb377fbe-8ea6-46d5-9c73-6499642d3059}
    private static readonly Guid IidUiaInvokePattern = new("fb377fbe-8ea6-46d5-9c73-6499642d3059");
    // IID_IUIAutomationValuePattern = {a94cd8b1-0844-4cd6-9d2d-640537ab39e9}
    private static readonly Guid IidUiaValuePattern = new("a94cd8b1-0844-4cd6-9d2d-640537ab39e9");
    // IID_IUIAutomationExpandCollapsePattern = {619be086-1f4e-4ee4-bafa-210128738730}
    private static readonly Guid IidUiaExpandCollapsePattern = new("619be086-1f4e-4ee4-bafa-210128738730");
    // IID_IUIAutomationSelectionItemPattern = {a8efa66a-0fda-421a-9194-38021f3578ea}
    private static readonly Guid IidUiaSelectionItemPattern = new("a8efa66a-0fda-421a-9194-38021f3578ea");
    // IID_IUIAutomationTogglePattern = {94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70}
    private static readonly Guid IidUiaTogglePattern = new("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70");

    private const uint UiaConnectionTimeoutMs = 2000;
    private const uint UiaTransactionTimeoutMs = 4000;

    // --- NativeAOT-safe blittable COM vtable delegates (zero unsafe, zero reflection) ---

    // IUIAutomation2::put_ConnectionTimeout -> slot 61, put_TransactionTimeout -> slot 63
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaPutUIntDelegate(IntPtr self, uint value);

    // IUIAutomation::GetRootElement -> slot 5, get_ControlViewWalker -> slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaGetOutPtrDelegate(IntPtr self, out IntPtr ppOut);

    // IUIAutomation::ElementFromHandle -> slot 6
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaElementFromHandleDelegate(IntPtr self, IntPtr hwnd, out IntPtr ppElement);

    // IUIAutomation::ElementFromPoint -> slot 7
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaElementFromPointDelegate(IntPtr self, POINT pt, out IntPtr ppElement);

    // IUIAutomationTreeWalker::GetFirstChildElement -> slot 4, GetNextSiblingElement -> slot 6
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaWalkerNavDelegate(IntPtr self, IntPtr element, out IntPtr ppResult);

    // IUIAutomationElement::SetFocus -> slot 3; InvokePattern::Invoke -> slot 3;
    // TogglePattern::Toggle -> slot 3; SelectionItemPattern::Select -> slot 3;
    // ExpandCollapsePattern::Expand -> slot 3, Collapse -> slot 4
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaSimpleCallDelegate(IntPtr self);

    // IUIAutomationElement::GetCurrentPatternAs -> slot 14
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaGetPatternAsDelegate(IntPtr self, int patternId, in Guid riid, out IntPtr ppPattern);

    // IUIAutomationElement::get_CurrentBoundingRectangle -> slot 43
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaGetRectDelegate(IntPtr self, out RECT retVal);

    // IUIAutomationValuePattern::SetValue -> slot 3
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UiaValueSetDelegate(IntPtr self, IntPtr bstrVal);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, char[] lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    private static bool _dpiAwarenessInitialized;

    private static void EnsurePerMonitorDpiAwareness()
    {
        if (_dpiAwarenessInitialized) return;
        _dpiAwarenessInitialized = true;
        try
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
            _ = SetProcessDpiAwarenessContext(new IntPtr(-4));
        }
        catch
        {
            // Ignore on older OS builds or when DPI awareness was already locked by manifest/host.
        }
    }

    private sealed class UiaWindowTarget : IDisposable
    {
        public IntPtr WindowElement;
        public IntPtr Hwnd;
        public int Pid;
        public string App = "";
        public string Title = "";
        public RECT WindowRect;
        public bool HasWindowRect;
        public bool WindowRedacted;
        public bool IsProtectedCredentialWindow;
        public bool IsTerminalWindow;

        public void Dispose()
        {
            if (WindowElement != IntPtr.Zero)
            {
                ReleaseComObject(WindowElement);
                WindowElement = IntPtr.Zero;
            }
        }
    }

    private sealed class WalkedControlEntry : IDisposable
    {
        public IntPtr Element;
        public UiaControlItem Item = null!;
        public int ControlTypeId;
        public string RawName = "";
        public string AutomationId = "";
        public bool IsPassword;
        public bool PasswordCheckFailed;
        public bool SensitiveField;

        public void Dispose()
        {
            if (Element != IntPtr.Zero)
            {
                ReleaseComObject(Element);
                Element = IntPtr.Zero;
            }
        }
    }

    private static IntPtr CreateUiaClient()
    {
        EnsurePerMonitorDpiAwareness();
        EnsureComInitialized();

        // Prefer CUIAutomation8 + IUIAutomation2 so we can enforce bounded connection/transaction
        // timeouts against hung windows; fall back cleanly to classic CUIAutomation/IUIAutomation.
        int hr8 = CoCreateInstance(in ClsidCuiAutomation8, IntPtr.Zero, ClsCtxInprocServer, in IidIuiAutomation2, out IntPtr uia2);
        if (hr8 >= 0 && uia2 != IntPtr.Zero)
        {
            var putConnTimeout = GetComMethod<UiaPutUIntDelegate>(uia2, 61);
            var putTxTimeout = GetComMethod<UiaPutUIntDelegate>(uia2, 63);
            _ = putConnTimeout(uia2, UiaConnectionTimeoutMs);
            _ = putTxTimeout(uia2, UiaTransactionTimeoutMs);
            return uia2;
        }

        int hr = CoCreateInstance(in ClsidCuiAutomation, IntPtr.Zero, ClsCtxInprocServer, in IidIuiAutomation, out IntPtr uia);
        if (hr < 0 || uia == IntPtr.Zero)
        {
            throw new InvalidOperationException($"Failed to initialize Windows UI Automation (HRESULT 0x{unchecked((uint)hr):X8}).");
        }
        return uia;
    }

    private static string HandleControls(JsonElement payload)
    {
        IntPtr uia = CreateUiaClient();
        UiaWindowTarget? target = null;
        try
        {
            target = TryResolveUiaWindow(uia, payload);
            if (target is null)
            {
                return "[]";
            }

            int maxDepth = Math.Clamp(GetInt(payload, "maxDepth", DefaultUiaMaxDepth), 1, MaxUiaAllowedDepth);
            int maxElements = Math.Clamp(GetInt(payload, "maxElements", DefaultUiaMaxElements), 1, MaxUiaAllowedElements);
            string filterWords = GetString(payload, "words");
            if (string.IsNullOrWhiteSpace(filterWords))
            {
                filterWords = GetString(payload, "name");
            }

            var entries = WalkWindowControls(uia, target, maxDepth, maxElements, filterWords, keepElements: false);
            var items = new UiaControlItem[entries.Count];
            for (int i = 0; i < entries.Count; i++)
            {
                items[i] = entries[i].Item;
            }
            return JsonSerializer.Serialize(items, WinHandsJsonContext.Default.UiaControlItemArray);
        }
        finally
        {
            target?.Dispose();
            ReleaseComObject(uia);
        }
    }

    private static string HandlePress(JsonElement payload)
    {
        IntPtr uia = CreateUiaClient();
        UiaWindowTarget? target = null;
        IntPtr targetElem = IntPtr.Zero;
        try
        {
            target = TryResolveUiaWindow(uia, payload);
            if (target is null)
            {
                throw new InvalidOperationException("Target window not found.");
            }
            if (target.IsProtectedCredentialWindow)
            {
                throw new InvalidOperationException("Refused protected credential window.");
            }

            string wantedName = GetString(payload, "name");
            int which = ReadControlIndex(payload);
            string roleFilter = ReadRoleFilter(payload);
            bool hasCoords = TryReadCoords(payload, out int coordX, out int coordY);

            if (hasCoords && string.IsNullOrWhiteSpace(wantedName) && which <= 0)
            {
                targetElem = ResolveElementByCoordinates(uia, target, coordX, coordY);
            }
            else
            {
                targetElem = ResolveElementFromTree(
                    uia,
                    target,
                    wantedName,
                    which,
                    roleFilter,
                    isFill: false,
                    out bool matchedPassword);
                if (matchedPassword)
                {
                    throw new InvalidOperationException("Refused password control.");
                }
            }

            if (targetElem == IntPtr.Zero)
            {
                throw new InvalidOperationException("Control not found.");
            }

            // Fail-closed security check BEFORE reading CurrentName or invoking any pattern!
            if (CheckUiaPasswordFailClosed(targetElem, out _, out _))
            {
                throw new InvalidOperationException("Refused password control.");
            }

            if (!TryReadUiaBool(targetElem, 28, defaultValue: false))
            {
                throw new InvalidOperationException("Control is disabled.");
            }

            int ctrlTypeId = TryReadUiaInt(targetElem, 21, out int ct) ? ct : 0;
            string kind = MapUiaControlType(ctrlTypeId);
            string elName = target.WindowRedacted
                ? "[REDACTED]"
                : TruncateText(ReadUiaElementNameSafe(targetElem), MaxUiaNameChars);

            if (!string.IsNullOrWhiteSpace(roleFilter) && !MatchesRoleFilter(kind, roleFilter))
            {
                throw new InvalidOperationException($"Control role '{kind}' does not match requested role '{roleFilter}'.");
            }

            bool? onState = null;
            string method;

            if (TryInvokePattern(targetElem))
            {
                method = "invoke";
            }
            else if (TryTogglePattern(targetElem, out bool toggleOn))
            {
                onState = toggleOn;
                method = "toggle";
            }
            else if (TrySelectionItemPattern(targetElem))
            {
                onState = true;
                method = "select";
            }
            else if (TryExpandCollapsePattern(targetElem, out bool expanded))
            {
                onState = expanded;
                method = "expand_collapse";
            }
            else
            {
                PerformSafeCenterClickFallback(target, targetElem);
                method = "click_fallback";
            }

            var result = new UiaPressResult(kind, elName, onState, method);
            return JsonSerializer.Serialize(result, WinHandsJsonContext.Default.UiaPressResult);
        }
        finally
        {
            ReleaseComObject(targetElem);
            target?.Dispose();
            ReleaseComObject(uia);
        }
    }

    private static string HandleFill(JsonElement payload)
    {
        IntPtr uia = CreateUiaClient();
        UiaWindowTarget? target = null;
        IntPtr targetElem = IntPtr.Zero;
        try
        {
            target = TryResolveUiaWindow(uia, payload);
            if (target is null)
            {
                throw new InvalidOperationException("Target window not found.");
            }
            if (target.IsProtectedCredentialWindow)
            {
                throw new InvalidOperationException("Refused protected credential window.");
            }
            if (target.IsTerminalWindow)
            {
                throw new InvalidOperationException("Refused terminal window.");
            }

            string wantedName = GetString(payload, "name");
            int which = ReadControlIndex(payload);
            string roleFilter = ReadRoleFilter(payload);
            string text = GetString(payload, "text");

            if (string.IsNullOrWhiteSpace(wantedName) && which <= 0)
            {
                targetElem = ResolveFocusedEditableElement(uia, target);
            }
            else
            {
                targetElem = ResolveElementFromTree(
                    uia,
                    target,
                    wantedName,
                    which,
                    roleFilter,
                    isFill: true,
                    out bool matchedPassword);
                if (matchedPassword)
                {
                    throw new InvalidOperationException("Refused password field.");
                }
            }

            if (targetElem == IntPtr.Zero)
            {
                throw new InvalidOperationException("Field not found.");
            }

            // Fail-closed security check BEFORE reading CurrentName, AutomationId, or patterns!
            if (CheckUiaPasswordFailClosed(targetElem, out _, out _))
            {
                throw new InvalidOperationException("Refused password field.");
            }

            int ctrlTypeId = TryReadUiaInt(targetElem, 21, out int ct) ? ct : 0;
            string kind = MapUiaControlType(ctrlTypeId);
            if (!string.IsNullOrWhiteSpace(roleFilter) && !MatchesRoleFilter(kind, roleFilter))
            {
                throw new InvalidOperationException($"Field role '{kind}' does not match requested role '{roleFilter}'.");
            }

            string rawName = ReadUiaElementNameSafe(targetElem);
            string automationId = ReadUiaBstr(targetElem, 29);
            if (IsSensitiveFieldDescriptor(rawName, automationId))
            {
                throw new InvalidOperationException("Refused password field.");
            }

            if (!TryReadUiaBool(targetElem, 28, defaultValue: false))
            {
                throw new InvalidOperationException("Field is disabled.");
            }

            string fieldName = target.WindowRedacted
                ? "[REDACTED]"
                : TruncateText(rawName, MaxUiaNameChars);

            string method;
            if (TrySetValueViaValuePattern(targetElem, text, out bool isReadOnly))
            {
                method = "value_pattern";
            }
            else if (isReadOnly)
            {
                throw new InvalidOperationException("Field is read-only.");
            }
            else
            {
                if (!IsFillableControlType(ctrlTypeId))
                {
                    throw new InvalidOperationException($"Control '{kind}' does not support text entry.");
                }
                PerformSafeSendInputFillFallback(uia, target, targetElem, text);
                method = "sendinput_fallback";
            }

            var result = new UiaFillResult(fieldName, text, method);
            return JsonSerializer.Serialize(result, WinHandsJsonContext.Default.UiaFillResult);
        }
        finally
        {
            ReleaseComObject(targetElem);
            target?.Dispose();
            ReleaseComObject(uia);
        }
    }

    // --- Target Window Resolution ---

    private static UiaWindowTarget? TryResolveUiaWindow(IntPtr uia, JsonElement payload)
    {
        IntPtr explicitHwnd = ReadExplicitHwnd(payload);
        int targetPid = GetInt(payload, "pid", 0);
        string titleHint = GetString(payload, "title");
        string appHint = GetString(payload, "app");

        IntPtr chosenHwnd = IntPtr.Zero;
        if (explicitHwnd != IntPtr.Zero)
        {
            if (!IsWindow(explicitHwnd)) return null;
            chosenHwnd = explicitHwnd;
        }
        else if (targetPid > 0)
        {
            chosenHwnd = FindBestTopLevelHwndForPid(targetPid, titleHint);
            if (chosenHwnd == IntPtr.Zero)
            {
                return TryResolveUiaWindowFromRootByPid(uia, targetPid, titleHint, appHint);
            }
        }
        else if (!string.IsNullOrWhiteSpace(titleHint))
        {
            chosenHwnd = FindBestTopLevelHwndByTitle(titleHint);
            if (chosenHwnd == IntPtr.Zero) return null;
        }
        else
        {
            chosenHwnd = GetForegroundWindow();
            if (chosenHwnd == IntPtr.Zero || !IsWindow(chosenHwnd)) return null;
        }

        var elemFromHandle = GetComMethod<UiaElementFromHandleDelegate>(uia, 6);
        if (elemFromHandle(uia, chosenHwnd, out IntPtr winElem) < 0 || winElem == IntPtr.Zero)
        {
            return null;
        }

        _ = GetWindowThreadProcessId(chosenHwnd, out uint resolvedPid);
        string winTitle = ReadWin32WindowTitle(chosenHwnd);
        string appName = resolvedPid > 0
            ? TryProcessName(unchecked((int)resolvedPid))
            : (!string.IsNullOrWhiteSpace(appHint) ? appHint : "app");
        bool hasRect = GetWindowRect(chosenHwnd, out RECT winRect);
        var (_, redacted) = RedactPrivateWindowTitle(appName, winTitle);

        return new UiaWindowTarget
        {
            WindowElement = winElem,
            Hwnd = chosenHwnd,
            Pid = unchecked((int)resolvedPid),
            App = appName,
            Title = winTitle,
            WindowRect = winRect,
            HasWindowRect = hasRect,
            WindowRedacted = redacted,
            IsProtectedCredentialWindow = IsProtectedCredentialApp(appName),
            IsTerminalWindow = IsWindowsTerminalWindow(chosenHwnd, appName, winTitle),
        };
    }

    private static UiaWindowTarget? TryResolveUiaWindowFromRootByPid(
        IntPtr uia,
        int targetPid,
        string titleHint,
        string appHint)
    {
        IntPtr root = IntPtr.Zero;
        IntPtr walker = IntPtr.Zero;
        IntPtr bestElem = IntPtr.Zero;
        int bestScore = int.MinValue;
        string bestTitle = "";
        try
        {
            var getRoot = GetComMethod<UiaGetOutPtrDelegate>(uia, 5);
            if (getRoot(uia, out root) < 0 || root == IntPtr.Zero) return null;

            var getWalker = GetComMethod<UiaGetOutPtrDelegate>(uia, 14);
            if (getWalker(uia, out walker) < 0 || walker == IntPtr.Zero) return null;

            var firstChild = GetComMethod<UiaWalkerNavDelegate>(walker, 4);
            var nextSibling = GetComMethod<UiaWalkerNavDelegate>(walker, 6);

            if (firstChild(walker, root, out IntPtr cur) < 0 || cur == IntPtr.Zero) return null;

            string wantedTitle = titleHint.Trim();
            int scanned = 0;
            while (cur != IntPtr.Zero && scanned < MaxUiaChildrenPerNode)
            {
                scanned++;
                IntPtr next = IntPtr.Zero;
                _ = nextSibling(walker, cur, out next);

                bool kept = false;
                try
                {
                    if (TryReadUiaInt(cur, 20, out int elemPid) && elemPid == targetPid)
                    {
                        int score = 1;
                        string elTitle = CheckUiaPasswordFailClosed(cur, out _, out _)
                            ? ""
                            : ReadUiaBstr(cur, 23);
                        if (!string.IsNullOrEmpty(wantedTitle))
                        {
                            if (string.Equals(elTitle, wantedTitle, StringComparison.OrdinalIgnoreCase)) score += 10;
                            else if (elTitle.Contains(wantedTitle, StringComparison.OrdinalIgnoreCase)) score += 5;
                        }
                        if (score > bestScore)
                        {
                            ReleaseComObject(bestElem);
                            bestElem = cur;
                            bestScore = score;
                            bestTitle = elTitle;
                            kept = true;
                        }
                    }
                }
                finally
                {
                    if (!kept) ReleaseComObject(cur);
                }

                cur = next;
            }
            if (cur != IntPtr.Zero) ReleaseComObject(cur);

            if (bestElem == IntPtr.Zero) return null;

            IntPtr nativeHwnd = IntPtr.Zero;
            var getHwnd = GetComMethod<UiaGetOutPtrDelegate>(bestElem, 36);
            _ = getHwnd(bestElem, out nativeHwnd);

            RECT rect = default;
            bool hasRect = nativeHwnd != IntPtr.Zero && GetWindowRect(nativeHwnd, out rect);
            if (!hasRect)
            {
                var getRect = GetComMethod<UiaGetRectDelegate>(bestElem, 43);
                hasRect = getRect(bestElem, out rect) >= 0;
            }

            string appName = TryProcessName(targetPid);
            if (appName == "app" && !string.IsNullOrWhiteSpace(appHint)) appName = appHint;
            var (_, redacted) = RedactPrivateWindowTitle(appName, bestTitle);

            IntPtr resultElem = bestElem;
            bestElem = IntPtr.Zero;
            return new UiaWindowTarget
            {
                WindowElement = resultElem,
                Hwnd = nativeHwnd,
                Pid = targetPid,
                App = appName,
                Title = bestTitle,
                WindowRect = rect,
                HasWindowRect = hasRect,
                WindowRedacted = redacted,
                IsProtectedCredentialWindow = IsProtectedCredentialApp(appName),
                IsTerminalWindow = IsWindowsTerminalWindow(nativeHwnd, appName, bestTitle),
            };
        }
        finally
        {
            ReleaseComObject(bestElem);
            ReleaseComObject(walker);
            ReleaseComObject(root);
        }
    }

    private static IntPtr FindBestTopLevelHwndForPid(int targetPid, string titleHint)
    {
        IntPtr fg = GetForegroundWindow();
        IntPtr bestVisible = IntPtr.Zero;
        int bestVisibleScore = int.MinValue;
        IntPtr bestHidden = IntPtr.Zero;
        int bestHiddenScore = int.MinValue;
        string wanted = titleHint.Trim();

        EnumWindows((hwnd, lParam) =>
        {
            _ = GetWindowThreadProcessId(hwnd, out uint wpid);
            if (unchecked((int)wpid) != targetPid) return true;

            bool visible = IsWindowVisible(hwnd);
            bool hasRect = GetWindowRect(hwnd, out var rect) && rect.Right > rect.Left && rect.Bottom > rect.Top;
            string title = ReadWin32WindowTitle(hwnd);
            if (!visible && (string.IsNullOrEmpty(title) || !hasRect)) return true;

            int score = 1;
            if (hwnd == fg) score += 4;
            if (!IsIconic(hwnd)) score += 2;
            if (hasRect) score += 2;
            if (!string.IsNullOrEmpty(title)) score += 1;
            if (!string.IsNullOrEmpty(wanted) && !string.IsNullOrEmpty(title))
            {
                if (string.Equals(title, wanted, StringComparison.OrdinalIgnoreCase)) score += 10;
                else if (title.Contains(wanted, StringComparison.OrdinalIgnoreCase)
                    || wanted.Contains(title, StringComparison.OrdinalIgnoreCase)) score += 5;
            }
            if (visible)
            {
                if (score > bestVisibleScore)
                {
                    bestVisibleScore = score;
                    bestVisible = hwnd;
                }
            }
            else if (score > bestHiddenScore)
            {
                bestHiddenScore = score;
                bestHidden = hwnd;
            }
            return true;
        }, IntPtr.Zero);

        return bestVisible != IntPtr.Zero ? bestVisible : bestHidden;
    }

    private static IntPtr FindBestTopLevelHwndByTitle(string titleHint)
    {
        IntPtr fg = GetForegroundWindow();
        IntPtr best = IntPtr.Zero;
        int bestScore = int.MinValue;
        string wanted = titleHint.Trim();

        EnumWindows((hwnd, lParam) =>
        {
            if (!IsWindowVisible(hwnd)) return true;
            string title = ReadWin32WindowTitle(hwnd);
            if (string.IsNullOrEmpty(title)) return true;

            int score;
            if (string.Equals(title, wanted, StringComparison.OrdinalIgnoreCase)) score = 20;
            else if (title.Contains(wanted, StringComparison.OrdinalIgnoreCase)) score = 10;
            else return true;

            if (hwnd == fg) score += 4;
            if (!IsIconic(hwnd)) score += 2;
            if (score > bestScore)
            {
                bestScore = score;
                best = hwnd;
            }
            return true;
        }, IntPtr.Zero);

        return best;
    }

    private static string ReadWin32WindowTitle(IntPtr hwnd)
    {
        var buf = new char[512];
        int len = GetWindowText(hwnd, buf, buf.Length);
        return len > 0 ? new string(buf, 0, len).Trim() : "";
    }

    // --- Bounded UIA Tree Traversal ---

    private static List<WalkedControlEntry> WalkWindowControls(
        IntPtr uia,
        UiaWindowTarget target,
        int maxDepth,
        int maxElements,
        string filterWords,
        bool keepElements)
    {
        var results = new List<WalkedControlEntry>();
        var stack = new Stack<(IntPtr Element, int Depth)>();
        IntPtr walker = IntPtr.Zero;

        string[] tokens = SplitFilterTokens(filterWords);

        try
        {
            var getWalker = GetComMethod<UiaGetOutPtrDelegate>(uia, 14);
            if (getWalker(uia, out walker) < 0 || walker == IntPtr.Zero)
            {
                return results;
            }

            var firstChildFn = GetComMethod<UiaWalkerNavDelegate>(walker, 4);
            var nextSiblingFn = GetComMethod<UiaWalkerNavDelegate>(walker, 6);

            PushDirectChildren(walker, firstChildFn, nextSiblingFn, target.WindowElement, depth: 1, stack);

            int visited = 0;
            int nextIndex = 1;

            while (stack.Count > 0 && visited < MaxUiaVisitedNodes && results.Count < maxElements)
            {
                var (elem, depth) = stack.Pop();
                visited++;
                bool keepCurrent = false;

                try
                {
                    if (depth < maxDepth)
                    {
                        PushDirectChildren(walker, firstChildFn, nextSiblingFn, elem, depth + 1, stack);
                    }

                    // FAIL-CLOSED ORDERING: Always query CurrentIsPassword (slot 35) BEFORE any Name/Value/AutomationId!
                    bool failClosedPw = CheckUiaPasswordFailClosed(elem, out bool isPassword, out bool pwCheckFailed);
                    int controlTypeId = TryReadUiaInt(elem, 21, out int rawCt) ? rawCt : 0;

                    if (failClosedPw)
                    {
                        // Never read CurrentName, CurrentAutomationId, CurrentLabeledBy, or ValuePattern!
                        if (tokens.Length == 0 || MatchesAllTokens("password [redacted]", "password", tokens))
                        {
                            bool greyed = !TryReadUiaBool(elem, 28, defaultValue: false);
                            bool focused = TryReadUiaBool(elem, 26, defaultValue: false);
                            bool hidden = TryReadUiaBool(elem, 38, defaultValue: false);
                            UiaControlRect? rect = TryReadUiaRect(elem);

                            var item = new UiaControlItem(
                                n: nextIndex++,
                                kind: "password",
                                name: "[REDACTED]",
                                value: null,
                                on: null,
                                selected: null,
                                greyed: greyed,
                                focused: focused,
                                hidden: hidden,
                                rect: rect,
                                isPassword: true,
                                redacted: true);

                            var entry = new WalkedControlEntry
                            {
                                Element = keepElements ? elem : IntPtr.Zero,
                                Item = item,
                                ControlTypeId = controlTypeId,
                                RawName = "",
                                AutomationId = "",
                                IsPassword = isPassword,
                                PasswordCheckFailed = pwCheckFailed,
                                SensitiveField = true,
                            };
                            results.Add(entry);
                            keepCurrent = keepElements;
                        }
                        continue;
                    }

                    string kind = MapUiaControlType(controlTypeId);

                    if (IsAlwaysSkippedChrome(controlTypeId))
                    {
                        continue;
                    }

                    if (target.WindowRedacted)
                    {
                        if (!IsInteractiveControlType(controlTypeId))
                        {
                            continue;
                        }
                        if (tokens.Length > 0 && !MatchesAllTokens("[redacted]", kind, tokens))
                        {
                            continue;
                        }

                        bool greyed = !TryReadUiaBool(elem, 28, defaultValue: false);
                        bool focused = TryReadUiaBool(elem, 26, defaultValue: false);
                        bool hidden = TryReadUiaBool(elem, 38, defaultValue: false);
                        UiaControlRect? rect = TryReadUiaRect(elem);

                        var item = new UiaControlItem(
                            n: nextIndex++,
                            kind: kind,
                            name: "[REDACTED]",
                            value: null,
                            on: null,
                            selected: null,
                            greyed: greyed,
                            focused: focused,
                            hidden: hidden,
                            rect: rect,
                            isPassword: null,
                            redacted: true);

                        results.Add(new WalkedControlEntry
                        {
                            Element = keepElements ? elem : IntPtr.Zero,
                            Item = item,
                            ControlTypeId = controlTypeId,
                            RawName = "",
                            AutomationId = "",
                            SensitiveField = true,
                        });
                        keepCurrent = keepElements;
                        continue;
                    }

                    string rawName = ReadUiaElementNameSafe(elem);
                    bool isFieldLike = IsValueBearingControlType(controlTypeId);
                    if (IsStructuralContainer(controlTypeId) && string.IsNullOrWhiteSpace(rawName))
                    {
                        continue;
                    }
                    if (string.IsNullOrWhiteSpace(rawName) && !isFieldLike)
                    {
                        continue;
                    }

                    string automationId = ReadUiaBstr(elem, 29);
                    bool sensitiveField = IsSensitiveFieldDescriptor(rawName, automationId);
                    string safeName;
                    string? safeValue = null;
                    bool? redactedFlag = null;

                    if (sensitiveField)
                    {
                        // Fail-closed: never read ValuePattern on a sensitive/secret field!
                        safeName = "[REDACTED]";
                        safeValue = null;
                        redactedFlag = true;
                    }
                    else
                    {
                        safeName = TruncateText(rawName, MaxUiaNameChars);
                        if (isFieldLike)
                        {
                            safeValue = TryReadUiaValue(elem);
                        }
                    }

                    if (tokens.Length > 0 && !MatchesAllTokens(safeName, kind, tokens))
                    {
                        continue;
                    }

                    bool isGreyed = !TryReadUiaBool(elem, 28, defaultValue: false);
                    bool isFocused = TryReadUiaBool(elem, 26, defaultValue: false);
                    bool isHidden = TryReadUiaBool(elem, 38, defaultValue: false);
                    UiaControlRect? bounds = TryReadUiaRect(elem);
                    bool? onVal = IsToggleCandidate(controlTypeId) ? TryReadUiaToggleState(elem) : null;
                    bool? selVal = IsSelectionCandidate(controlTypeId) ? TryReadUiaSelectionState(elem) : null;

                    var controlItem = new UiaControlItem(
                        n: nextIndex++,
                        kind: kind,
                        name: safeName,
                        value: safeValue,
                        on: onVal,
                        selected: selVal,
                        greyed: isGreyed,
                        focused: isFocused,
                        hidden: isHidden,
                        rect: bounds,
                        isPassword: null,
                        redacted: redactedFlag);

                    results.Add(new WalkedControlEntry
                    {
                        Element = keepElements ? elem : IntPtr.Zero,
                        Item = controlItem,
                        ControlTypeId = controlTypeId,
                        RawName = sensitiveField ? "" : rawName,
                        AutomationId = sensitiveField ? "" : automationId,
                        SensitiveField = sensitiveField,
                    });
                    keepCurrent = keepElements;
                }
                finally
                {
                    if (!keepCurrent)
                    {
                        ReleaseComObject(elem);
                    }
                }
            }

            return results;
        }
        catch
        {
            foreach (var entry in results) entry.Dispose();
            results.Clear();
            throw;
        }
        finally
        {
            while (stack.Count > 0)
            {
                var (leftover, _) = stack.Pop();
                ReleaseComObject(leftover);
            }
            ReleaseComObject(walker);
        }
    }

    private static void PushDirectChildren(
        IntPtr walker,
        UiaWalkerNavDelegate firstChildFn,
        UiaWalkerNavDelegate nextSiblingFn,
        IntPtr parent,
        int depth,
        Stack<(IntPtr Element, int Depth)> stack)
    {
        if (firstChildFn(walker, parent, out IntPtr child) < 0 || child == IntPtr.Zero)
        {
            return;
        }

        var children = new List<IntPtr>();
        try
        {
            IntPtr cur = child;
            while (cur != IntPtr.Zero && children.Count < MaxUiaChildrenPerNode)
            {
                children.Add(cur);
                IntPtr next = IntPtr.Zero;
                if (nextSiblingFn(walker, cur, out next) < 0)
                {
                    break;
                }
                cur = next;
            }
            if (cur != IntPtr.Zero && (children.Count == 0 || children[^1] != cur))
            {
                ReleaseComObject(cur);
            }

            // Push in reverse order so stack.Pop() yields document order (first child first).
            for (int i = children.Count - 1; i >= 0; i--)
            {
                stack.Push((children[i], depth));
                children[i] = IntPtr.Zero;
            }
        }
        finally
        {
            for (int i = 0; i < children.Count; i++)
            {
                if (children[i] != IntPtr.Zero)
                {
                    ReleaseComObject(children[i]);
                }
            }
        }
    }

    // --- Element Resolution for Press / Fill ---

    private static IntPtr ResolveElementFromTree(
        IntPtr uia,
        UiaWindowTarget target,
        string wantedName,
        int which,
        string roleFilter,
        bool isFill,
        out bool matchedPassword)
    {
        matchedPassword = false;
        var entries = WalkWindowControls(
            uia,
            target,
            DefaultUiaMaxDepth,
            MaxUiaAllowedElements,
            filterWords: "",
            keepElements: true);

        try
        {
            string trimmedName = wantedName.Trim();
            string foldedWanted = FoldControlName(trimmedName);

            // 1. Direct index lookup when no name is provided.
            if (string.IsNullOrEmpty(trimmedName) && which > 0)
            {
                foreach (var entry in entries)
                {
                    if (entry.Item.n != which) continue;
                    if (entry.IsPassword || entry.PasswordCheckFailed)
                    {
                        matchedPassword = true;
                        return IntPtr.Zero;
                    }
                    if (!string.IsNullOrWhiteSpace(roleFilter) && !MatchesRoleFilter(entry.Item.kind, roleFilter))
                    {
                        continue;
                    }
                    IntPtr found = entry.Element;
                    entry.Element = IntPtr.Zero;
                    return found;
                }
                return IntPtr.Zero;
            }

            // 2. Exact full-name match (case-insensitive trimmed, then mnemonic-folded; never auto-clicks substrings!).
            if (!string.IsNullOrEmpty(trimmedName))
            {
                var exactMatches = new List<WalkedControlEntry>();
                foreach (var entry in entries)
                {
                    if (entry.IsPassword || entry.PasswordCheckFailed || entry.SensitiveField) continue;
                    if (!string.IsNullOrWhiteSpace(roleFilter) && !MatchesRoleFilter(entry.Item.kind, roleFilter)) continue;
                    if (isFill && !IsFillableControlType(entry.ControlTypeId) && !SupportsValuePattern(entry.Element)) continue;

                    string candidateTrimmed = entry.RawName.Trim();
                    if (string.Equals(candidateTrimmed, trimmedName, StringComparison.OrdinalIgnoreCase)
                        || (!string.IsNullOrEmpty(foldedWanted) && string.Equals(FoldControlName(candidateTrimmed), foldedWanted, StringComparison.Ordinal)))
                    {
                        exactMatches.Add(entry);
                    }
                }

                if (exactMatches.Count > 1 && !isFill && string.IsNullOrWhiteSpace(roleFilter))
                {
                    // In WPF/WinUI/XAML, interactive controls (button/checkbox/listitem) often contain
                    // a child TextBlock with the identical Name; prefer interactive controls over passive text.
                    var interactiveOnly = new List<WalkedControlEntry>();
                    foreach (var candidate in exactMatches)
                    {
                        if (IsInteractiveControlType(candidate.ControlTypeId))
                        {
                            interactiveOnly.Add(candidate);
                        }
                    }
                    if (interactiveOnly.Count > 0)
                    {
                        exactMatches = interactiveOnly;
                    }
                }

                if (exactMatches.Count == 1)
                {
                    IntPtr found = exactMatches[0].Element;
                    exactMatches[0].Element = IntPtr.Zero;
                    return found;
                }

                if (exactMatches.Count > 1)
                {
                    if (which > 0)
                    {
                        foreach (var candidate in exactMatches)
                        {
                            if (candidate.Item.n == which)
                            {
                                IntPtr found = candidate.Element;
                                candidate.Element = IntPtr.Zero;
                                return found;
                            }
                        }
                    }
                    throw new InvalidOperationException($"Several controls match '{trimmedName}'.");
                }
            }

            return IntPtr.Zero;
        }
        finally
        {
            foreach (var entry in entries)
            {
                entry.Dispose();
            }
        }
    }

    private static IntPtr ResolveElementByCoordinates(IntPtr uia, UiaWindowTarget target, int x, int y)
    {
        if (!target.HasWindowRect || !PointInsideRect(x, y, target.WindowRect))
        {
            throw new InvalidOperationException("Target coordinates lie outside target window bounds.");
        }

        if (target.Hwnd != IntPtr.Zero)
        {
            IntPtr hit = WindowFromPoint(new POINT { X = x, Y = y });
            IntPtr hitRoot = hit != IntPtr.Zero ? GetAncestor(hit, 2) : IntPtr.Zero; // GA_ROOT
            if (hitRoot == IntPtr.Zero) hitRoot = hit;
            if (hitRoot != target.Hwnd)
            {
                throw new InvalidOperationException("Target coordinates are occluded by another window.");
            }
        }

        var elemFromPoint = GetComMethod<UiaElementFromPointDelegate>(uia, 7);
        if (elemFromPoint(uia, new POINT { X = x, Y = y }, out IntPtr elem) < 0 || elem == IntPtr.Zero)
        {
            return IntPtr.Zero;
        }

        if (target.Pid > 0 && (!TryReadUiaInt(elem, 20, out int elemPid) || elemPid != target.Pid))
        {
            ReleaseComObject(elem);
            throw new InvalidOperationException("Element at coordinates does not belong to target process.");
        }

        return elem;
    }

    private static IntPtr ResolveFocusedEditableElement(IntPtr uia, UiaWindowTarget target)
    {
        var getFocused = GetComMethod<UiaGetFocusedElementDelegate>(uia, 8);
        if (getFocused(uia, out IntPtr elem) < 0 || elem == IntPtr.Zero)
        {
            return IntPtr.Zero;
        }

        if (target.Pid > 0 && (!TryReadUiaInt(elem, 20, out int elemPid) || elemPid != target.Pid))
        {
            ReleaseComObject(elem);
            return IntPtr.Zero;
        }

        return elem;
    }

    // --- UIA Pattern Invocation & Safe Fallbacks ---

    private static bool TryInvokePattern(IntPtr elem)
    {
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaInvokePatternId, in IidUiaInvokePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return false;
            }
            var invoke = GetComMethod<UiaSimpleCallDelegate>(pat, 3);
            return invoke(pat) >= 0;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool TryTogglePattern(IntPtr elem, out bool isOn)
    {
        isOn = false;
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaTogglePatternId, in IidUiaTogglePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return false;
            }
            var toggle = GetComMethod<UiaSimpleCallDelegate>(pat, 3);
            if (toggle(pat) < 0) return false;

            var getState = GetComMethod<UiaElementGetIntDelegate>(pat, 4);
            if (getState(pat, out int state) >= 0)
            {
                isOn = state == UiaToggleStateOn;
            }
            return true;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool TrySelectionItemPattern(IntPtr elem)
    {
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaSelectionItemPatternId, in IidUiaSelectionItemPattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return false;
            }
            var select = GetComMethod<UiaSimpleCallDelegate>(pat, 3);
            return select(pat) >= 0;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool TryExpandCollapsePattern(IntPtr elem, out bool isExpanded)
    {
        isExpanded = false;
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaExpandCollapsePatternId, in IidUiaExpandCollapsePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return false;
            }
            var getState = GetComMethod<UiaElementGetIntDelegate>(pat, 5);
            if (getState(pat, out int state) < 0) return false;

            if (state == UiaExpandCollapseCollapsed)
            {
                var expand = GetComMethod<UiaSimpleCallDelegate>(pat, 3);
                if (expand(pat) < 0) return false;
                isExpanded = true;
                return true;
            }
            if (state == UiaExpandCollapseExpanded)
            {
                var collapse = GetComMethod<UiaSimpleCallDelegate>(pat, 4);
                if (collapse(pat) < 0) return false;
                isExpanded = false;
                return true;
            }
            return false;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static void PerformSafeCenterClickFallback(UiaWindowTarget target, IntPtr elem)
    {
        if (TryReadUiaBool(elem, 38, defaultValue: true))
        {
            throw new InvalidOperationException("Control is offscreen and does not support UIA invoke patterns.");
        }

        UiaControlRect? rect = TryReadUiaRect(elem);
        if (rect is null || rect.width <= 0 || rect.height <= 0)
        {
            throw new InvalidOperationException("Control has no visible bounding rectangle for click fallback.");
        }

        int cx = rect.x + (rect.width / 2);
        int cy = rect.y + (rect.height / 2);

        if (!target.HasWindowRect || !PointInsideRect(cx, cy, target.WindowRect))
        {
            throw new InvalidOperationException("Control center lies outside target window bounds.");
        }

        if (target.Hwnd != IntPtr.Zero)
        {
            if (GetForegroundWindow() != target.Hwnd)
            {
                _ = SetForegroundWindow(target.Hwnd);
                Thread.Sleep(40);
            }
            if (GetForegroundWindow() != target.Hwnd)
            {
                throw new InvalidOperationException("Target window is not foreground for safe click fallback.");
            }
            IntPtr hit = WindowFromPoint(new POINT { X = cx, Y = cy });
            IntPtr hitRoot = hit != IntPtr.Zero ? GetAncestor(hit, 2) : IntPtr.Zero;
            if (hitRoot == IntPtr.Zero) hitRoot = hit;
            if (hitRoot != target.Hwnd)
            {
                throw new InvalidOperationException("Control center is occluded by another window.");
            }
        }

        int vx = GetSystemMetrics(76);
        int vy = GetSystemMetrics(77);
        int vw = Math.Max(1, GetSystemMetrics(78));
        int vh = Math.Max(1, GetSystemMetrics(79));
        int dx = Math.Clamp((int)Math.Round(((cx - vx) * 65535.0) / vw), 0, 65535);
        int dy = Math.Clamp((int)Math.Round(((cy - vy) * 65535.0) / vh), 0, 65535);

        int size = Marshal.SizeOf<INPUT>();
        var inputs = new INPUT[3];
        inputs[0].type = 0;
        inputs[0].u.mi.dx = dx;
        inputs[0].u.mi.dy = dy;
        inputs[0].u.mi.dwFlags = MouseEventAbsolute | MouseEventVirtualDesk | MouseEventMove;
        inputs[1].type = 0;
        inputs[1].u.mi.dwFlags = MouseEventLeftDown;
        inputs[2].type = 0;
        inputs[2].u.mi.dwFlags = MouseEventLeftUp;
        _ = SendInput(3, inputs, size);
    }

    private static bool SupportsValuePattern(IntPtr elem)
    {
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            return getPattern(elem, UiaValuePatternId, in IidUiaValuePattern, out pat) >= 0 && pat != IntPtr.Zero;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool TrySetValueViaValuePattern(IntPtr elem, string text, out bool isReadOnly)
    {
        isReadOnly = false;
        IntPtr pat = IntPtr.Zero;
        IntPtr bstr = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaValuePatternId, in IidUiaValuePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return false;
            }

            // Fail-closed read-only check before writing!
            var getReadOnly = GetComMethod<UiaElementGetIntDelegate>(pat, 5);
            if (getReadOnly(pat, out int ro) < 0 || ro != 0)
            {
                isReadOnly = true;
                return false;
            }

            bstr = Marshal.StringToBSTR(text);
            var setValue = GetComMethod<UiaValueSetDelegate>(pat, 3);
            return setValue(pat, bstr) >= 0;
        }
        finally
        {
            if (bstr != IntPtr.Zero) SysFreeString(bstr);
            ReleaseComObject(pat);
        }
    }

    private static void PerformSafeSendInputFillFallback(IntPtr uia, UiaWindowTarget target, IntPtr elem, string text)
    {
        if (!TryReadUiaBool(elem, 27, defaultValue: false))
        {
            throw new InvalidOperationException("Field is not keyboard focusable for input fallback.");
        }
        if (TryReadUiaBool(elem, 38, defaultValue: true))
        {
            throw new InvalidOperationException("Field is offscreen for input fallback.");
        }

        if (target.Hwnd != IntPtr.Zero)
        {
            if (GetForegroundWindow() != target.Hwnd)
            {
                _ = SetForegroundWindow(target.Hwnd);
                Thread.Sleep(40);
            }
            if (GetForegroundWindow() != target.Hwnd)
            {
                throw new InvalidOperationException("Target window is not foreground before SendInput fallback.");
            }
        }

        var setFocus = GetComMethod<UiaSimpleCallDelegate>(elem, 3);
        if (setFocus(elem) < 0)
        {
            throw new InvalidOperationException("Failed to focus target field for input fallback.");
        }
        Thread.Sleep(25);

        if (target.Hwnd != IntPtr.Zero && GetForegroundWindow() != target.Hwnd)
        {
            throw new InvalidOperationException("Foreground window changed before SendInput fallback.");
        }

        // Fail-closed post-focus re-verification: ensure keyboard focus did NOT land on a password control!
        IntPtr focused = IntPtr.Zero;
        try
        {
            var getFocused = GetComMethod<UiaGetFocusedElementDelegate>(uia, 8);
            if (getFocused(uia, out focused) < 0 || focused == IntPtr.Zero)
            {
                throw new InvalidOperationException("Unable to verify focused control before SendInput fallback.");
            }
            if (CheckUiaPasswordFailClosed(focused, out _, out _))
            {
                throw new InvalidOperationException("Refused password field.");
            }
            if (target.Pid > 0 && (!TryReadUiaInt(focused, 20, out int focusPid) || focusPid != target.Pid))
            {
                throw new InvalidOperationException("Keyboard focus moved outside target process.");
            }
        }
        finally
        {
            ReleaseComObject(focused);
        }

        // Replace existing content: Ctrl+A then Backspace.
        SendVk(0x11, false); // VK_CONTROL down
        SendVk(0x41, false); // 'A' down
        SendVk(0x41, true);  // 'A' up
        SendVk(0x11, true);  // VK_CONTROL up
        SendVk(0x08, false); // VK_BACK down
        SendVk(0x08, true);  // VK_BACK up

        if (text.Length == 0) return;

        var inputs = new List<INPUT>(text.Length * 2);
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch == '\r')
            {
                if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D } } });
                inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D, dwFlags = KeyEventKeyUp } } });
                continue;
            }
            if (ch == '\n')
            {
                inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D } } });
                inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D, dwFlags = KeyEventKeyUp } } });
                continue;
            }
            inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KeyEventUnicode } } });
            inputs.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KeyEventUnicode | KeyEventKeyUp } } });
        }

        if (inputs.Count > 0)
        {
            var arr = inputs.ToArray();
            _ = SendInput((uint)arr.Length, arr, Marshal.SizeOf<INPUT>());
        }
    }

    // --- UIA Property & Security Helpers ---

    /// <summary>
    /// Fail-closed password check: queries <c>IUIAutomationElement::get_CurrentIsPassword</c> (slot 35).
    /// Returns <c>true</c> if the element is a password control OR if the COM query fails,
    /// ensuring callers NEVER read <c>CurrentName</c> or <c>ValuePattern</c> when password status is unverified.
    /// </summary>
    private static bool CheckUiaPasswordFailClosed(IntPtr elem, out bool isPassword, out bool checkFailed)
    {
        isPassword = false;
        checkFailed = false;
        var getIsPassword = GetComMethod<UiaElementGetIntDelegate>(elem, 35);
        int hrPassword = getIsPassword(elem, out int rawPw);
        if (hrPassword < 0)
        {
            checkFailed = true;
            return true;
        }
        if (rawPw != 0)
        {
            isPassword = true;
            return true;
        }
        return false;
    }

    private static bool TryReadUiaInt(IntPtr elem, int vtableSlot, out int value)
    {
        var getter = GetComMethod<UiaElementGetIntDelegate>(elem, vtableSlot);
        return getter(elem, out value) >= 0;
    }

    private static bool TryReadUiaBool(IntPtr elem, int vtableSlot, bool defaultValue)
    {
        var getter = GetComMethod<UiaElementGetIntDelegate>(elem, vtableSlot);
        return getter(elem, out int val) >= 0 ? val != 0 : defaultValue;
    }

    private static string ReadUiaBstr(IntPtr elem, int vtableSlot)
    {
        var getter = GetComMethod<UiaElementGetBstrDelegate>(elem, vtableSlot);
        if (getter(elem, out IntPtr bstr) < 0 || bstr == IntPtr.Zero) return "";
        try
        {
            return (Marshal.PtrToStringBSTR(bstr) ?? "").Trim();
        }
        finally
        {
            SysFreeString(bstr);
        }
    }

    private static string ReadUiaElementNameSafe(IntPtr elem)
    {
        string name = ReadUiaBstr(elem, 23);
        if (!string.IsNullOrEmpty(name)) return name;

        IntPtr labelElem = IntPtr.Zero;
        try
        {
            var getLabeledBy = GetComMethod<UiaGetOutPtrDelegate>(elem, 44);
            if (getLabeledBy(elem, out labelElem) >= 0 && labelElem != IntPtr.Zero)
            {
                if (!CheckUiaPasswordFailClosed(labelElem, out _, out _))
                {
                    string labelName = ReadUiaBstr(labelElem, 23);
                    if (!string.IsNullOrEmpty(labelName)) return labelName;
                }
            }
        }
        finally
        {
            ReleaseComObject(labelElem);
        }

        return "";
    }

    private static UiaControlRect? TryReadUiaRect(IntPtr elem)
    {
        var getRect = GetComMethod<UiaGetRectDelegate>(elem, 43);
        if (getRect(elem, out RECT r) < 0) return null;
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return null;
        return new UiaControlRect(r.Left, r.Top, w, h);
    }

    private static string? TryReadUiaValue(IntPtr elem)
    {
        // Defensive second check: never query ValuePattern if password status cannot be verified false.
        if (CheckUiaPasswordFailClosed(elem, out _, out _))
        {
            return null;
        }

        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaValuePatternId, in IidUiaValuePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return null;
            }
            var getVal = GetComMethod<UiaElementGetBstrDelegate>(pat, 4);
            if (getVal(pat, out IntPtr bstr) < 0 || bstr == IntPtr.Zero) return null;
            try
            {
                string raw = Marshal.PtrToStringBSTR(bstr) ?? "";
                if (raw.Length == 0) return null;
                return TruncateText(raw, MaxUiaValueChars);
            }
            finally
            {
                SysFreeString(bstr);
            }
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool? TryReadUiaToggleState(IntPtr elem)
    {
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaTogglePatternId, in IidUiaTogglePattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return null;
            }
            var getState = GetComMethod<UiaElementGetIntDelegate>(pat, 4);
            if (getState(pat, out int state) < 0) return null;
            if (state == 0) return false;
            if (state == UiaToggleStateOn) return true;
            return null;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool? TryReadUiaSelectionState(IntPtr elem)
    {
        IntPtr pat = IntPtr.Zero;
        try
        {
            var getPattern = GetComMethod<UiaGetPatternAsDelegate>(elem, 14);
            if (getPattern(elem, UiaSelectionItemPatternId, in IidUiaSelectionItemPattern, out pat) < 0 || pat == IntPtr.Zero)
            {
                return null;
            }
            var getSel = GetComMethod<UiaElementGetIntDelegate>(pat, 6);
            if (getSel(pat, out int sel) < 0) return null;
            return sel != 0 ? true : null;
        }
        finally
        {
            ReleaseComObject(pat);
        }
    }

    private static bool IsProtectedCredentialApp(string app)
    {
        string lower = app.Trim().ToLowerInvariant();
        if (lower.Length == 0) return false;
        ReadOnlySpan<string> protectedApps =
        [
            "keepass", "1password", "bitwarden", "enpass", "dashlane", "lastpass",
            "credentialuibroker", "consent", "lockapp", "gpg", "pinentry"
        ];
        foreach (string tok in protectedApps)
        {
            if (lower.Contains(tok, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    private static string ReadWin32ClassName(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return "";
        var buf = new char[256];
        int len = GetClassName(hwnd, buf, buf.Length);
        return len > 0 ? new string(buf, 0, len).Trim() : "";
    }

    private static bool IsWindowsTerminalWindow(IntPtr hwnd, string app, string title)
    {
        string className = ReadWin32ClassName(hwnd);
        if (string.Equals(className, "ConsoleWindowClass", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "CASCADIA_HOSTING_WINDOW_CLASS", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "mintty", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        string stem = app.Trim().ToLowerInvariant();
        if (stem.EndsWith(".exe", StringComparison.Ordinal)) stem = stem[..^4];
        if (stem is "cmd" or "wt" or "windowsterminal" or "openconsole" or "conhost" or "mintty" or "alacritty" or "wezterm")
        {
            return true;
        }

        string psStem = "power" + "shell";
        string pwStem = "pw" + "sh";
        if (stem == psStem || stem == pwStem)
        {
            // Permit native WinForms/WPF dialogs hosted by a script runner while blocking console windows.
            bool isGuiDialogHost = className.StartsWith("WindowsForms", StringComparison.OrdinalIgnoreCase)
                || className.StartsWith("HwndWrapper", StringComparison.OrdinalIgnoreCase);
            if (!isGuiDialogHost) return true;
        }

        string titleLower = title.Trim().ToLowerInvariant();
        if (titleLower.StartsWith("command prompt", StringComparison.Ordinal)
            || titleLower.StartsWith("administrator: command prompt", StringComparison.Ordinal)
            || titleLower.StartsWith("windows " + psStem, StringComparison.Ordinal)
            || titleLower.StartsWith("administrator: windows " + psStem, StringComparison.Ordinal))
        {
            return true;
        }
        return false;
    }

    private static bool IsSensitiveFieldDescriptor(string name, string automationId)
    {
        return ContainsSensitiveDescriptor(name) || ContainsSensitiveDescriptor(automationId);
    }

    private static bool ContainsSensitiveDescriptor(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        string lower = raw.Trim().ToLowerInvariant();

        ReadOnlySpan<string> sensitiveSubstrings =
        [
            "password", "passphrase", "passwd", "secret", "credit card", "card number",
            "api key", "apikey", "private key", "seed phrase", "recovery code",
            "two-factor", "one-time", "authenticator", "social security", "security code"
        ];
        foreach (string tok in sensitiveSubstrings)
        {
            if (lower.Contains(tok, StringComparison.Ordinal)) return true;
        }

        // Whole-word checks for short sensitive acronyms to avoid false positives (e.g. "spinner").
        int start = -1;
        for (int i = 0; i <= lower.Length; i++)
        {
            bool isWordChar = i < lower.Length && char.IsLetterOrDigit(lower[i]);
            if (isWordChar)
            {
                if (start < 0) start = i;
            }
            else if (start >= 0)
            {
                ReadOnlySpan<char> word = lower.AsSpan(start, i - start);
                if (word.SequenceEqual("pin")
                    || word.SequenceEqual("cvv")
                    || word.SequenceEqual("cvc")
                    || word.SequenceEqual("otp")
                    || word.SequenceEqual("2fa")
                    || word.SequenceEqual("ssn"))
                {
                    return true;
                }
                start = -1;
            }
        }

        return false;
    }

    private static bool IsAlwaysSkippedChrome(int controlTypeId) =>
        controlTypeId is UiaControlTypeScrollBar or UiaControlTypeThumb or UiaControlTypeSeparator or UiaControlTypeTitleBar or UiaControlTypeMenuBar;

    private static bool IsStructuralContainer(int controlTypeId) =>
        controlTypeId is UiaControlTypeWindow or UiaControlTypePane or UiaControlTypeGroup;

    private static bool IsValueBearingControlType(int controlTypeId) =>
        controlTypeId is UiaControlTypeEdit or UiaControlTypeComboBox or UiaControlTypeSpinner or UiaControlTypeSlider or UiaControlTypeDocument;

    private static bool IsFillableControlType(int controlTypeId) =>
        controlTypeId is UiaControlTypeEdit or UiaControlTypeDocument or UiaControlTypeComboBox or UiaControlTypeSpinner or UiaControlTypeCustom;

    private static bool IsInteractiveControlType(int controlTypeId) =>
        controlTypeId is UiaControlTypeButton
            or UiaControlTypeCheckBox
            or UiaControlTypeComboBox
            or UiaControlTypeEdit
            or UiaControlTypeHyperlink
            or UiaControlTypeListItem
            or UiaControlTypeMenuItem
            or UiaControlTypeRadioButton
            or UiaControlTypeSlider
            or UiaControlTypeSpinner
            or UiaControlTypeTabItem
            or UiaControlTypeTreeItem
            or UiaControlTypeDataItem
            or UiaControlTypeDocument
            or UiaControlTypeSplitButton;

    private static bool IsToggleCandidate(int controlTypeId) =>
        controlTypeId is UiaControlTypeCheckBox
            or UiaControlTypeRadioButton
            or UiaControlTypeButton
            or UiaControlTypeMenuItem
            or UiaControlTypeSplitButton
            or UiaControlTypeCustom;

    private static bool IsSelectionCandidate(int controlTypeId) =>
        controlTypeId is UiaControlTypeListItem
            or UiaControlTypeTabItem
            or UiaControlTypeRadioButton
            or UiaControlTypeTreeItem
            or UiaControlTypeDataItem;

    private static bool PointInsideRect(int x, int y, RECT rect) =>
        x >= rect.Left && x < rect.Right && y >= rect.Top && y < rect.Bottom;

    private static string FoldControlName(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return "";
        string cleaned = text.Replace("&", "", StringComparison.Ordinal)
            .Replace("\u2026", "", StringComparison.Ordinal)
            .Replace("...", "", StringComparison.Ordinal)
            .Trim()
            .ToLowerInvariant();
        return string.Join(' ', cleaned.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
    }

    private static string[] SplitFilterTokens(string filter)
    {
        string folded = FoldControlName(filter);
        return string.IsNullOrEmpty(folded)
            ? Array.Empty<string>()
            : folded.Split(' ', StringSplitOptions.RemoveEmptyEntries);
    }

    private static bool MatchesAllTokens(string name, string kind, string[] tokens)
    {
        string hay = FoldControlName(name) + " " + kind.ToLowerInvariant();
        foreach (string tok in tokens)
        {
            if (!hay.Contains(tok, StringComparison.Ordinal)) return false;
        }
        return true;
    }

    private static bool MatchesRoleFilter(string kind, string roleFilter)
    {
        string norm = roleFilter.Trim().ToLowerInvariant();
        if (norm.StartsWith("controltype.", StringComparison.Ordinal))
        {
            norm = norm["controltype.".Length..];
        }
        if (norm == "field" && kind is "edit" or "document" or "combobox" or "spinner") return true;
        return string.Equals(kind, norm, StringComparison.OrdinalIgnoreCase);
    }

    private static string TruncateText(string text, int maxChars) =>
        text.Length <= maxChars ? text : text[..maxChars];

    private static IntPtr ReadExplicitHwnd(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object) return IntPtr.Zero;
        foreach (string key in new[] { "windowId", "hwnd" })
        {
            if (!payload.TryGetProperty(key, out var prop)) continue;
            if (prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out long num) && num != 0)
            {
                return new IntPtr(num);
            }
            if (prop.ValueKind == JsonValueKind.String && long.TryParse(prop.GetString()?.Trim(), out long parsed) && parsed != 0)
            {
                return new IntPtr(parsed);
            }
        }
        return IntPtr.Zero;
    }

    private static int ReadControlIndex(JsonElement payload)
    {
        int which = GetInt(payload, "which", 0);
        if (which > 0) return which;
        int idx = GetInt(payload, "index", 0);
        if (idx > 0) return idx;
        int id = GetInt(payload, "id", 0);
        return id > 0 ? id : 0;
    }

    private static string ReadRoleFilter(JsonElement payload)
    {
        string role = GetString(payload, "role");
        if (!string.IsNullOrWhiteSpace(role)) return role;
        string kind = GetString(payload, "kind");
        if (!string.IsNullOrWhiteSpace(kind)) return kind;
        return GetString(payload, "controlType");
    }

    private static bool TryReadCoords(JsonElement payload, out int x, out int y)
    {
        x = 0;
        y = 0;
        if (payload.ValueKind != JsonValueKind.Object) return false;
        if (!payload.TryGetProperty("x", out var xProp) || !payload.TryGetProperty("y", out var yProp))
        {
            return false;
        }
        if (xProp.ValueKind != JsonValueKind.Number || yProp.ValueKind != JsonValueKind.Number)
        {
            return false;
        }
        x = (int)Math.Round(xProp.GetDouble());
        y = (int)Math.Round(yProp.GetDouble());
        return true;
    }
}
