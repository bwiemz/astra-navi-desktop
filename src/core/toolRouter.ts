import type { ChatSessionModelFunctions } from "node-llama-cpp";
import type { Embedder } from "./embedder.ts";
export { SemanticCommandCache, type SemanticCacheLookupResult } from "./semanticCache.ts";
export {
  computeLocalQueryVector,
  computeLocalTdwaVector,
  computeToolsPrefixSha256,
  DEFERRED_TOOL_ACTIVATION_THRESHOLD,
  DEFERRED_TOOL_AUTO_THRESHOLD,
  DeferredToolCatalog,
  estimateToolPrefixTokens,
  INVOKE_TOOL_NAME,
  MAX_TIER0_PREFIX_TOKENS,
  serializeToolsPrefixJson,
  TIER0_CORE_TOOL_NAMES,
  TOOL_SEARCH_NAME,
  type DeferredCatalogSnapshot,
  type DeferredToolCategory,
  type DeferredToolDescriptor,
  type DeferredToolSearchHit,
  type DeferredToolSearchOptions,
  type IndexedDeferredTool,
  type InvokeToolSecurityContext,
  type ToolPolicyBadge,
} from "./deferredToolCatalog.ts";
import {
  canonicalizeArgs,
  compileJsonSchemaToGbnf,
  compileToolsToGbnf,
  hardenFunctionsForGrammar,
  hardenJsonSchema,
  StreamingJsonParamGuard,
  ToolLoopGuard,
  validateToolArguments,
} from "./grammarGuard.ts";
import { DIRECT_HAND_HINTS, DIRECT_HAND_TOOLS } from "./directHands.ts";
import { ORCHESTRATION_HINTS, ORCHESTRATION_TOOLS } from "./orchestrationTools.ts";
import { TOOLS } from "./permissions.ts";
import { RLM_HINTS } from "./rlmPythonRepl.ts";

export { DIRECT_HAND_HINTS, DIRECT_HAND_TOOLS, ORCHESTRATION_HINTS, ORCHESTRATION_TOOLS };

export {
  canonicalizeArgs,
  compileJsonSchemaToGbnf,
  compileToolsToGbnf,
  hardenFunctionsForGrammar,
  hardenJsonSchema,
  StreamingJsonParamGuard,
  ToolLoopGuard,
  validateToolArguments,
};

/**
 * Choosing which tools to offer her for one message.
 *
 * Every tool she is offered is described to the model before the first word of the
 * conversation: about 5,300 tokens for all thirty-five, against 3,200 for her
 * instructions. That costs working memory and graphics memory, and a small model picks
 * worse from a long list. Most messages need none of the rarer tools, so only a core is
 * always offered and the rest are added when the message looks as if it is about them.
 *
 * "Looks as if" is decided here without the model: by words that name the thing
 * outright, by nearness in meaning to a few things a person might say (the same small
 * embedding model her memory uses), and by what was used a moment ago, since "and the
 * other one?" says nothing by itself. It errs towards offering: a tool offered and not
 * needed costs a few hundred tokens, a tool needed and not offered costs the request.
 * The brain keeps a second line of defence: when she answers that she cannot, or says
 * she will and stops, her second go is offered everything.
 */

/** Always offered: the everyday tools, and those nearly every other task leans on. */
export const CORE_TOOLS: readonly string[] = [
  TOOLS.remember,
  TOOLS.recall,
  TOOLS.calculate,
  TOOLS.webSearch,
  TOOLS.readWebPage,
  TOOLS.runCommand,
  TOOLS.readFile,
  TOOLS.writeFile,
  TOOLS.setReminder,
];

export const CORE_TOOL_SET: ReadonlySet<string> = new Set(CORE_TOOLS);
const CORE_TOOL_ORDER_INDEX: ReadonlyMap<string, number> = new Map(
  CORE_TOOLS.map((name, idx) => [name, idx]),
);

function isDynamicTailToolName(name: string): boolean {
  return (
    name.startsWith("plugin:") ||
    name.startsWith("skill:") ||
    name.startsWith("workflow:") ||
    name.startsWith("mcp:")
  );
}

function dynamicTailGroupRank(name: string): number {
  if (name.startsWith("plugin:")) return 0;
  if (name.startsWith("skill:") || name.startsWith("workflow:")) return 1;
  if (name.startsWith("mcp:")) return 2;
  return 3;
}

/**
 * Orders offered tool names into a deterministic KV-cache-stable sequence so `llama-server`
 * slot-0 KV prefixes never invalidate when optional or transient tools appear across turns:
 * 1. Always-offered `CORE_TOOLS` in exact canonical order (never interleaved with non-core tools).
 * 2. Previously pinned non-core built-in tools in their stable append-only order.
 * 3. Newly matched non-core built-in tools sorted lexicographically.
 * 4. Dynamic tail tools (`plugin:*`, then `skill:*`/`workflow:*`, then `mcp:*`), each sorted.
 */
export function orderToolsForKvPrefix(
  toolNames: Iterable<string>,
  options: { pinnedNonCoreBuiltins?: readonly string[] } = {},
): string[] {
  const unique = new Set<string>();
  for (const name of toolNames) {
    if (name) unique.add(name);
  }
  if (unique.size <= 1) return [...unique];

  const ordered: string[] = [];
  const emitted = new Set<string>();
  const push = (name: string): void => {
    if (!unique.has(name) || emitted.has(name)) return;
    emitted.add(name);
    ordered.push(name);
  };

  // 1. Canonical core built-in prefix (always identical across turns and conversations).
  for (const coreName of CORE_TOOLS) push(coreName);

  // 2. Append-only pinned non-core built-ins from earlier turns in this conversation.
  for (const pinned of options.pinnedNonCoreBuiltins ?? []) {
    if (!CORE_TOOL_SET.has(pinned) && !isDynamicTailToolName(pinned)) {
      push(pinned);
    }
  }

  // 3. Remaining non-core built-ins in deterministic sorted order.
  const remainingBuiltins: string[] = [];
  const dynamicTail: string[] = [];
  for (const name of unique) {
    if (emitted.has(name)) continue;
    if (isDynamicTailToolName(name)) dynamicTail.push(name);
    else remainingBuiltins.push(name);
  }
  remainingBuiltins.sort((a, b) => a.localeCompare(b));
  for (const name of remainingBuiltins) push(name);

  // 4. Dynamic external tools strictly at the tail (`plugin:*` -> `skill:*`/`workflow:*` -> `mcp:*`).
  dynamicTail.sort((a, b) => dynamicTailGroupRank(a) - dynamicTailGroupRank(b) || a.localeCompare(b));
  for (const name of dynamicTail) push(name);

  return ordered;
}

/** Returns the canonical core-prefix index for a tool name, or `-1` if non-core. */
export function coreToolPrefixIndex(name: string): number {
  return CORE_TOOL_ORDER_INDEX.get(name) ?? -1;
}

/** What points to a tool: words that name it outright, and things a person might say. */
interface Hint {
  /** Any of these in the message and the tool is offered, whatever the rest says. */
  words?: RegExp;
  /** Sayings near in meaning to which a message counts as being about this tool. */
  sayings: readonly string[];
  /** Tools that are no use without this one, or it without them. */
  with?: readonly string[];
}

/**
 * One entry for every tool outside the core. Written from what each tool does, in the
 * three languages she speaks; the sayings are examples of a kind, not a list to match.
 */
export const HINTS: Readonly<Record<string, Hint>> = {
  [TOOLS.findFiles]: {
    words:
      /\b(?:find|locate|search for|where(?:'s| is| did i put))\b.*\b(?:file|files|pdf|doc|docx|document|invoice|report|folder|notes?)\b|\b(?:find|locate)\s+(?:my|the|that|a)\b|\bwhere(?:'s| is)\s+my\b|\bwhat(?:'s| is)\s+(?:still\s+)?(?:open|left|pending)\s+on\b|ファイル.*(?:探|どこ)|どこにある|找.*(?:文件|文档|发票|PDF)/i,
    sayings: [
      "where did I save my invoice PDF",
      "locate a missing document somewhere on my drive",
      "search my folders by keyword for a file",
      "what is still open on this project",
    ],
  },
  [TOOLS.shipStatus]: {
    words:
      /\b(?:ship\s+status|how(?:'s|\s+is)\s+the\s+ship\b|ship(?:'s)?\s+(?:health|status|systems?|vitals?|temp|load)|pc(?:\s+status|\s+health|\s+stats|\s+temp)?|my\s+(?:computer|pc|machine|system|cpu|gpu|ram|disk|drive|battery)|(?:cpu|processor|ram|memory|gpu|vram|disk|storage)\s+(?:usage|load|temp|temperature|status|health|space|full|free)|graphics card|battery\s+(?:level|percent|life|status|low)|uptime|(?:pc|computer|machine|system|everything)\s+is\s+(?:slow|sluggish|lagging)|so\s+slow|fans?\s+(?:are|spinning|loud)|play ?time|how long have i been (?:in this game|playing))\b|パソコン.*(?:状態|重い|遅い)|システム.*状態|电脑.*(?:状态|卡|慢)|硬盘|内存|温度/i,
    sayings: [
      "the fans are loud and everything is lagging",
      "how hot is the heatsink and how full is the drive",
      "how long have I been playing this game today",
    ],
  },
  [TOOLS.forget]: {
    words: /\bforget\b|忘れて|忘记|忘掉/i,
    sayings: ["forget what I told you about that", "delete that note of yours", "それは忘れて"],
  },
  [TOOLS.findApps]: {
    words: /\b(?:installed|app|apps|application|program|programs)\b|アプリ|应用|程序|软件/i,
    sayings: [
      "do I have a video editor installed",
      "which program can open this",
      "インストールされているアプリは",
    ],
    with: [TOOLS.openApp],
  },
  [TOOLS.openApp]: {
    words: /\b(?:open|launch|start)\b|開いて|起動|打开|启动/i,
    sayings: ["open Firefox", "launch Steam for me", "start the file manager", "ブラウザを開いて"],
    with: [TOOLS.findApps],
  },
  [TOOLS.open]: {
    words: /\b(?:open|show me|play)\b|開いて|打开/i,
    sayings: [
      "open that file",
      "open this link in the browser",
      "show me the folder",
      "play this video",
    ],
  },
  [TOOLS.reminders]: {
    words:
      /\b(?:reminders?|timers?|alarms?|standing orders?|watch(?:es|ing)?)\b|リマインダー|タイマー|提醒|定时/i,
    sayings: [
      "which reminders are set",
      "cancel that timer",
      "what are you keeping watch on",
      "リマインダーを取り消して",
    ],
  },
  [TOOLS.startMission]: {
    words:
      /\b(?:render|convert\s+(?:this|the|my|that)?\s*(?:video|audio|file|mp4|mkv|wav|flac|mov|gif|image|pdf|document)|transcode|encode|download|install|build|compile|backup|background)\b|変換|ダウンロード|转换|下载|后台/i,
    sayings: [
      "convert this video in the background",
      "start the render and tell me when it is done",
      "download it while we talk",
      "run this long job",
    ],
    with: [TOOLS.missions],
  },
  [TOOLS.planMission]: {
    words:
      /\b(?:mission|step by step|in steps|afterwards|overnight|while i(?:'m| am) (?:away|asleep|out)|over the weekend|update (?:the|my) (?:server|servers|nas|machines?)|upgrade|migrat|back ?up and)\b|手順|段階|今夜|步骤|今晚|然后/i,
    sayings: [
      "update the server tonight and check it came back up",
      "back up the folder, then verify it, then clean up the old copies",
      "do this in steps and ask me before anything risky",
      "start this at three in the morning",
    ],
    with: [TOOLS.missions],
  },
  [TOOLS.missions]: {
    words:
      /\b(?:jobs?|missions?|render|download|progress|still running|finished yet)\b|ジョブ|进度|任务/i,
    sayings: [
      "how is the render going",
      "is the download finished",
      "stop that job",
      "what is running in the background",
    ],
  },
  [TOOLS.deckLog]: {
    words:
      /\b(?:deck log|log|record|what did you do|history of|earlier today|yesterday)\b|ログ|記録|日志|记录/i,
    sayings: [
      "what did you do today",
      "show me the deck log",
      "what commands did you run yesterday",
      "今日は何をしたの",
    ],
  },
  [TOOLS.weather]: {
    words:
      /\b(?:weather|forecast|rain|snow|umbrella|temperature outside|degrees outside|sunny|windy)\b|天気|雨|気温|天气|下雨|气温/i,
    sayings: [
      "what's the weather like tomorrow",
      "will it rain today",
      "do I need a coat",
      "明日の天気は",
    ],
  },
  [TOOLS.lookAtScreen]: {
    words:
      /\b(?:look_at_screen|on\s+(?:my\s+|the\s+)?screen|my\s+screen|the\s+screen|looking at(?:\s+(?:my|the)\s+screen)?|look at (?:the|this|that|my)\s+(?:[^\n]{0,40}\s+)?(?:screen|window|dialog|error|chart|image|photo|picture|page|menu)|this error|this window|what(?:'s|\s+is)\s+on\s+(?:my\s+|the\s+)?screen|what am i looking at|see (?:my|the)\s+screen|read (?:my|the)\s+screen)\b|画面|スクリーン|屏幕|画面上/i,
    sayings: [
      "what's on my screen",
      "look at this error",
      "look at the window to see its menu bar",
      "what does this dialog say",
      "what was I doing earlier",
      "画面を見て",
    ],
  },
  [TOOLS.windows]: {
    words:
      /\b(?:open\s+windows?|which\s+windows?|all\s+windows?|(?:close|minimi[sz]e|maximi[sz]e|focus|switch\s+to|bring\s+up)\s+(?:the\s+|my\s+)?[a-z0-9_-]*\s*window|minimi[sz]e|maximi[sz]e|bring up|switch to\s+(?:the\s+)?(?:window|editor|browser|terminal)|close\s+(?:the\s+|my\s+)?(?:window|editor|browser|app|firefox|kate|chrome|vscode|code|terminal))\b|ウィンドウ|閉じて|窗口|关闭|最小化/i,
    sayings: [
      "which windows are open",
      "close the editor window",
      "bring Firefox to the front",
      "minimise everything",
      "ウィンドウを閉じて",
    ],
  },
  [TOOLS.sound]: {
    words:
      /\b(?:volume|music|song|track|playing|pause|play\s+(?:the\s+)?(?:music|song|track|audio|spotify|youtube)|mute|unmute|louder|quieter|skip(?:\s+(?:this|the)\s+(?:song|track))?|(?:next|previous)\s+(?:song|track)|(?:turn|lower|raise|mute|unmute)\s+(?:the\s+)?sound|sound\s+(?:up|down|off|on))\b|音量|音楽|曲|再生|ミュート|音乐|暂停|静音|播放/i,
    sayings: [
      "turn the volume down",
      "pause the music",
      "what song is this",
      "skip this track",
      "mute the sound",
      "音量を下げて",
    ],
  },
  [TOOLS.clipboard]: {
    words: /\b(?:clipboard|copy|copied|paste)\b|クリップボード|コピー|剪贴板|复制|粘贴/i,
    sayings: ["copy this so I can paste it", "what's on my clipboard", "put that on the clipboard"],
  },
  [TOOLS.lockScreen]: {
    words: /\block\b|ロック|锁屏|锁定/i,
    sayings: ["lock the screen", "lock my computer, I'm stepping away", "画面をロックして"],
  },
  [TOOLS.research]: {
    words:
      /\b(?:research|look into|dig into|find out everything|compare|report on|deep dive)\b|調査|詳しく調べ|研究|调查/i,
    sayings: [
      "research this for me and write it up",
      "look into the best options and compare them",
      "find out everything you can about it",
      "詳しく調べてまとめて",
    ],
  },
  [TOOLS.selfCheck]: {
    words:
      /\b(?:self[- ]check|check yourself|are you (?:ok|okay|working|all right)|diagnos|what can you do)\b|自己診断|自检/i,
    sayings: ["run a self check", "is everything working with you", "check your own systems"],
  },
  [TOOLS.repairPart]: {
    words:
      /\brepair(?:s|ing)?\b|\b(?:stop|quit) (?:fixing|repairing)\b|\btry (?:fixing|to fix)\b|\bfix (?:yourself|your (?:voice|brain|hearing|ears|mic(?:rophone)?))\b|修理|修復|修复/i,
    sayings: [
      "try fixing the github connection again",
      "stop repairing your voice",
      "have another go at fixing your hearing",
      "修理をやめて",
    ],
  },
  [TOOLS.tidyStorage]: {
    words:
      /\b(?:tidy|clean up|free up|unused models?|storage|taking up space|disk space)\b|片付け|容量|清理|空间/i,
    sayings: [
      "free up some space",
      "which of your models are unused",
      "tidy up your storage",
      "how much room are you taking",
    ],
  },
  [TOOLS.operate]: {
    words:
      /\b(?:click|press|button|type (?:in|into)|fill in|menu|checkbox|tick|scroll|select|dialog|field|tab)\b|クリック|ボタン|入力して|点击|按钮|输入/i,
    sayings: [
      "click the Save button",
      "type my name into the field",
      "press OK in that dialog",
      "scroll down in the browser",
      "tick the box and continue",
    ],
    with: [TOOLS.windows],
  },
  [TOOLS.listenToPc]: {
    words:
      /\b(?:what did (?:he|she|they|it) (?:just )?say|what was that sound|just said|hear that|listen back|said in the video)\b|何て言った|聞こえた|刚才说了什么|听到/i,
    sayings: [
      "what did they just say",
      "what was that in the video",
      "did you hear that",
      "今なんて言ったの",
    ],
  },
  [TOOLS.phone]: {
    words: /\b(?:phone|mobile|ring it|ring my|find my phone)\b|スマホ|携帯|電話|手机/i,
    sayings: [
      "ring my phone, I can't find it",
      "send this link to my phone",
      "is my phone battery low",
      "スマホを鳴らして",
    ],
  },
  [TOOLS.borrowPhoneCamera]: {
    words:
      /\b(?:phone camera|borrow.*camera|scan (?:a )?document|qr code|2fa code|two[- ]factor)\b|スマホ.*カメラ|携帯.*カメラ|手机相机|扫二维码/i,
    sayings: [
      "borrow my phone camera to scan this document",
      "use my phone camera for the QR code",
      "take a photo with my phone camera",
      "scan this 2FA code using my phone",
    ],
    with: [TOOLS.phone],
  },
  [TOOLS.saveTask]: {
    words:
      /\b(?:save (?:that|this|it)(?: as)?|save (?:a |the )?(?:new )?task|save (?:it|this|that) as a task|make (?:it|this|that) a (?:saved )?task|remember how|next time just|one step)\b|(?:これ|それ)を?保存して|次から|记住这个做法|下次直接|新しいタスクとして保存|保存为任务/i,
    // Words only: with sayings, ordinary cleanup turns brought it in by meaning and cost about
    // 400 tokens of a 16k window. The one-turn flag after her own offer covers "yes".
    sayings: [],
  },
  [TOOLS.lessonPractice]: {
    words: /\b(?:practi[sc]e|practi[sc]ing|lessons?)\b|練習|レッスン|练习|课程/i,
    sayings: [
      "let's practise the export lesson",
      "I want to practice a lesson",
      "start my lesson on exporting",
    ],
  },
  [TOOLS.remote]: {
    words:
      /\b(?:server|servers|nas|proxmox|vm|vms|container|containers|docker|ssh|other machine|homelab|node|cluster|zfs|pool)\b|サーバー|服务器|虚拟机|容器/i,
    sayings: [
      "how is the server doing",
      "which containers are running on the NAS",
      "restart the service on the other machine",
      "is the backup pool healthy",
      "サーバーの調子はどう",
    ],
  },
  [TOOLS.keepWatch]: {
    words:
      /\b(?:tell me (?:when|if)|let me know (?:when|if)|keep (?:an eye|watch)|watch (?:for|the|that|my)|notify me (?:when|if)|alert me|as soon as|whenever)\b|知らせて|教えて.*(?:たら|なら)|见到.*告诉|如果.*告诉我|通知我/i,
    sayings: [
      "tell me when the file shows up",
      "let me know if the site goes down",
      "keep an eye on the disk and warn me when it gets full",
      "終わったら教えて",
    ],
    with: [TOOLS.reminders],
  },
  [TOOLS.watchBuild]: {
    words:
      /\bwatch_build\b|\.uproject\b|\b(?:unreal|ue[45]?)\s+(?:build|project|engine|editor)s?\b|\b(?:watch|keep (?:an eye|watch) on|monitor|tell me (?:when|if)|let me know (?:when|if))\b[^\n]{0,40}?\bbuilds?\b|ビルド|构建/i,
    sayings: [
      "keep an eye on the Orbit build",
      "watch the Unreal build",
      "tell me if my build breaks",
      "ビルドを見張って",
    ],
    with: [TOOLS.reminders],
  },
  [TOOLS.notifications]: {
    words:
      /\b(?:notifications?|notified|who messaged|did i miss|pinged me|that ping|that popup)\b|通知|お知らせ/i,
    sayings: [
      "what was that notification",
      "did I miss anything while I was away",
      "who just messaged me",
      "さっきの通知は何",
    ],
  },
  [TOOLS.agenda]: {
    words:
      /\b(?:calendar|agenda|schedule|meeting|meetings|appointment|appointments|what do i have|free (?:on|at|this|tomorrow)|busy (?:on|at|this|tomorrow)|event)\b|予定|カレンダー|会議|日程|日历|会议|安排/i,
    sayings: [
      "what's on my calendar today",
      "when is my next meeting",
      "put the dentist down for Tuesday at three",
      "am I free tomorrow afternoon",
      "今日の予定は",
    ],
  },
  [TOOLS.searchConnectors]: {
    words:
      /\b(?:connectors?|email|emails|inbox|mbox|chat logs?|browser history|transcripts?|screen timeline)\b|メール|チャット|履歴|議事録|邮件|聊天记录|浏览历史/i,
    sayings: [
      "search my email connector for the report",
      "check my chat logs or browser history exports",
      "look up what was in the meeting transcript or screen timeline",
      "メールコネクタから探して",
    ],
  },
  [TOOLS.activateSkill]: {
    words: /\b(?:skill\.md|imported skill|activate_skill|activate skill|list skills)\b/i,
    sayings: [
      "activate that imported SKILL.md skill",
      "list available imported skills",
      "load instructions from my skill file",
    ],
  },
  [TOOLS.arrangeWindows]: {
    words:
      /\b(?:arrange_windows|arrange\s+(?:my\s+|the\s+)?windows?|tile\s+(?:my\s+|the\s+|open\s+)?windows?|split[- ]?(?:left|right)|snap\s+(?:the\s+|this\s+)?(?:window|windows?|left|right)|side\s+by\s+side)\b|ウィンドウ.*(?:並べ|分割|タイル)|排列窗口|分屏|平铺窗口/i,
    sayings: [
      "arrange my windows side by side",
      "split Firefox left and VS Code right",
      "tile my open windows neatly",
      "ウィンドウを左右に並べて",
    ],
    with: [TOOLS.windows],
  },
  [TOOLS.batchOrganize]: {
    words:
      /\b(?:batch_organize|batch[\s_-]+organi[sz]e|organi[sz]e\s+(?:my\s+|the\s+)?(?:downloads?|screenshots?|folder|files?)|sort\s+(?:my\s+|the\s+)?(?:downloads?|screenshots?)|clean\s+up\s+(?:my\s+|the\s+)?(?:downloads?|screenshots?)|tidy\s+(?:my\s+|the\s+)?(?:downloads?|screenshots?))\b|(?:ダウンロード|スクリーンショット).*(?:整理|片付け)|整理(?:下载|截图)/i,
    sayings: [
      "organize my Downloads folder into subfolders",
      "sort my screenshots into date folders",
      "clean up messy files in Downloads",
      "ダウンロードフォルダを整理して",
    ],
  },
  [TOOLS.clipboardQuickAction]: {
    // Strictly scoped to explicit transform verbs (summarize / translate / fix / proofread)
    // paired with a clipboard reference so plain read/write ("copy/save my clipboard to a file")
    // routes cleanly to `clipboard` without ambiguity.
    words:
      /\b(?:clipboard_quick_action|(?:summari[sz]e|translate|proofread|rephrase|rewrite|fix(?:\s+(?:the\s+|my\s+)?(?:grammar|spelling|typos?|writing|text|it))?)\b[^\n]{0,50}\b(?:clipboard|copied(?:\s+text)?)|\b(?:clipboard|copied(?:\s+text)?)\b[^\n]{0,50}\b(?:summari[sz]e|translate|proofread|rephrase|rewrite|fix(?:\s+(?:the\s+|my\s+)?(?:grammar|spelling|typos?|writing|text|it))?))\b|(?:クリップボード|コピー)[^\n]{0,30}(?:要約|翻訳|校正|直し)|(?:要約|翻訳|校正|直し)[^\n]{0,30}(?:クリップボード|コピー)|(?:剪贴板|复制)[^\n]{0,30}(?:总结|摘要|翻译|修正|润色)|(?:总结|摘要|翻译|修正|润色)[^\n]{0,30}(?:剪贴板|复制)/i,
    sayings: [],
  },
  ...DIRECT_HAND_HINTS,
  ...RLM_HINTS,
  ...ORCHESTRATION_HINTS,
};

const EXPLICIT_CALENDAR_RE = /\b(?:calendar|agenda)\b|カレンダー|予定表|日历|日程表/i;
const DECLARATIVE_APPOINTMENT_STATEMENT_RE =
  /^\s*(?:i|we)\s+(?:just\s+)?(?:scheduled|booked|made|set\s+up|moved|rescheduled|changed|have)\b[^?!\n]*\b(?:appointment|appointments|meeting|meetings)\b/i;
const CONVERSATIONAL_SCHEDULE_CORRECTION_RE =
  /\b(?:actually|wait|correction|scratch\s+that|they\s+(?:just\s+)?(?:moved|changed|rescheduled|pushed)|(?:it|the\s+(?:appointment|meeting))\s+(?:got|was)\s+(?:moved|changed|rescheduled|pushed))\b/i;
const AGENDA_ACTION_VERB_RE =
  /\b(?:add|put|check|list|show|look\s+(?:up|at)|remove|delete|cancel|update)\b/i;

/**
 * True when the turn is a conversational appointment statement, cross-turn schedule
 * correction, or immediate recall of what the user just stated in chat (e.g.
 * `memory/cross-turn-correction`), rather than a request to inspect or edit the calendar.
 */
export function isConversationalAppointmentUpdate(message: string, before?: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || EXPLICIT_CALENDAR_RE.test(trimmed)) return false;

  const isQuestion = /[?？]/.test(trimmed);
  if (
    !isQuestion &&
    !AGENDA_ACTION_VERB_RE.test(trimmed) &&
    (DECLARATIVE_APPOINTMENT_STATEMENT_RE.test(trimmed) ||
      CONVERSATIONAL_SCHEDULE_CORRECTION_RE.test(trimmed))
  ) {
    return true;
  }

  if (before && before.trim().length > 0 && !EXPLICIT_CALENDAR_RE.test(before)) {
    const prior = before.trim();
    const priorWasConversational =
      !/[?？]/.test(prior) &&
      !AGENDA_ACTION_VERB_RE.test(prior) &&
      (DECLARATIVE_APPOINTMENT_STATEMENT_RE.test(prior) ||
        CONVERSATIONAL_SCHEDULE_CORRECTION_RE.test(prior));
    if (priorWasConversational && !AGENDA_ACTION_VERB_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/** A machine's name is as good as the word "server": "how is aw-runner doing?" */
function namesAMachine(message: string, machines: readonly string[]): boolean {
  const said = message.toLowerCase();
  return machines.some((name) => name.length >= 2 && said.includes(name.toLowerCase()));
}

/** Tiny common 3-letter English words that must not trigger server-ID matching if a user names a server after them. */
const GENERIC_SERVER_ID_WORDS = new Set([
  "all", "and", "any", "app", "are", "but", "can", "day", "did", "for", "get", "had", "has",
  "her", "hey", "him", "his", "how", "its", "let", "may", "new", "not", "now", "off", "old",
  "one", "our", "out", "put", "run", "say", "see", "set", "she", "the", "too", "try", "two",
  "use", "was", "way", "web", "who", "why", "yes", "yet", "you",
]);

/** Maximum MCP tools offered by lexical exact-match routing on a single turn. */
export const MAX_ROUTED_MCP_TOOLS = 16;
const MAX_ROUTED_MCP_BY_MEANING = 4;
const MCP_EMBED_STANDS_OUT = 1.8;
const MCP_EMBED_MIN_SIM = 0.45;
const MAX_MCP_VECTOR_CACHE = 1_024;

const SERVER_RANK_STOP_WORDS = new Set([
  "a", "an", "and", "are", "can", "could", "do", "for", "from", "have", "help", "how", "i",
  "in", "is", "it", "me", "my", "of", "on", "or", "our", "please", "show", "tell", "that",
  "the", "their", "this", "to", "use", "using", "want", "what", "with", "would", "you", "your",
]);

const WRITE_INTENT_RE =
  /\b(?:create|add|new|write|edit|update|modify|patch|put|post|delete|remove|drop|push|commit|merge|fork|close|reopen|assign|comment|send|set|turn|dim|toggle|start|stop|restart|run|exec|execute|install|uninstall)\b/i;

function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(?:s|x|z|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function extractMatchTokens(raw: string): Set<string> {
  const normalized = raw
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const out = new Set<string>();
  for (const part of normalized.split(/[^a-z0-9]+/)) {
    if (part.length < 3 || SERVER_RANK_STOP_WORDS.has(part)) continue;
    out.add(stemWord(part));
  }
  return out;
}

/**
 * Ranks tools WITHIN an already-matched MCP server using lexical overlap with the user's
 * message and a read-only preference when the user is not asking to create/modify/delete.
 * Only called after a server ID has already matched deterministically.
 */
function rankWithinMatchedServer(
  rawTextLower: string,
  msgTokens: ReadonlySet<string>,
  wantsMutation: boolean,
  fullName: string,
  toolName: string,
  description: string | undefined,
  readOnlyMcpTools: ReadonlySet<string> | undefined,
): number {
  let bonus = 0;
  const nameTokens = extractMatchTokens(toolName);
  const descTokens = extractMatchTokens(cleanMcpDescriptionForEmbedding(description));
  for (const tok of msgTokens) {
    if (nameTokens.has(tok)) bonus += 3;
    else if (descTokens.has(tok)) bonus += 1;
  }
  if (!wantsMutation && readOnlyMcpTools?.has(fullName)) {
    bonus += 2.5;
  }
  // Small extra bump when the raw message literally contains a read verb + tool starts with get/list/search/read.
  if (
    !wantsMutation &&
    /\b(?:list|show|get|find|search|read|view|check)\b/i.test(rawTextLower) &&
    /^(?:list|get|find|search|read|view|fetch|show|describe|check)(?:[_-]|$)/i.test(toolName)
  ) {
    bonus += 1.5;
  }
  return bonus;
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasExactWordBoundaryMatch(rawTextLower: string, identifierLower: string): boolean {
  if (!identifierLower) return false;
  return new RegExp(
    `(?<![a-z0-9_-])${escapeRegexLiteral(identifierLower)}(?![a-z0-9_-])`,
    "i",
  ).test(rawTextLower);
}

/**
 * Deterministic MCP lexical matcher (zero generic word scoring):
 * - Matches exact `mcp:<server>.<tool>` or `<server>.<tool>` verbatim.
 * - Matches exact `serverId` on word boundaries when `serverId.length >= 3` (never 2-char IDs like `ha` on `"ha ha"`).
 * - Matches exact `toolName` (`>= 3` chars) on word boundaries: compound code identifiers (`read_file`,
 *   `list_directory`, `dimLights`) match anywhere; single plain English words (`query`, `search`) require
 *   explicit tool/command phrasing (`call/run/use/invoke query`, `the query tool`, or `` `query` ``) so
 *   casual sentences like `"SQL query examples"` or `"a quick query about my order"` never misfire.
 */
function matchDeterministicMcpTool(
  rawTextLower: string,
  fullName: string,
  msgTokens: ReadonlySet<string>,
  wantsMutation: boolean,
  description: string | undefined,
  readOnlyMcpTools: ReadonlySet<string> | undefined,
): { score: number; reason: string } | null {
  const rest = fullName.slice("mcp:".length);
  const dotIdx = rest.indexOf(".");
  const serverId = dotIdx >= 0 ? rest.slice(0, dotIdx) : rest;
  const toolName = dotIdx >= 0 ? rest.slice(dotIdx + 1) : "";

  const fullLower = fullName.toLowerCase();
  const serverLower = serverId.toLowerCase();
  const toolLower = toolName.toLowerCase();
  const qualifiedLower = `${serverLower}.${toolLower}`;

  if (
    rawTextLower.includes(fullLower) ||
    (toolLower.length > 0 && hasExactWordBoundaryMatch(rawTextLower, qualifiedLower))
  ) {
    return { score: 120, reason: "mcp exact name" };
  }

  // Exact tool name (>= 3 chars): compound identifiers match anywhere; plain single words require explicit invocation phrasing.
  if (toolLower.length >= 3) {
    const isCompoundIdentifier = /[_-]|[a-z][A-Z]/.test(toolName);
    if (isCompoundIdentifier) {
      if (hasExactWordBoundaryMatch(rawTextLower, toolLower)) {
        return { score: 100, reason: "mcp exact name" };
      }
    } else {
      const escaped = escapeRegexLiteral(toolLower);
      const explicitToolRe = new RegExp(
        `\`${escaped}\`|\\b(?:call|run|use|invoke|execute)\\s+(?:the\\s+)?${escaped}\\b|\\bthe\\s+${escaped}\\s+tool\\b`,
        "i",
      );
      if (explicitToolRe.test(rawTextLower)) {
        return { score: 100, reason: "mcp exact name" };
      }
    }
  }

  // Exact server ID (>= 3 chars, never 2-char IDs like "ha" or common English filler words).
  // Within a matched server, rank tools by message overlap and prefer read-only tools unless
  // the user asked to write/modify, so large servers (e.g. GitHub) never cut `list_issues`
  // behind alphabetical `create_*` / `delete_*` / `fork_*` write tools.
  if (serverLower.length >= 3 && !GENERIC_SERVER_ID_WORDS.has(serverLower)) {
    const matchedDirect = hasExactWordBoundaryMatch(rawTextLower, serverLower);
    const spacedServer = serverLower.replace(/[-_]+/g, " ").trim();
    const matchedSpaced =
      !matchedDirect &&
      spacedServer !== serverLower &&
      spacedServer.length >= 4 &&
      hasExactWordBoundaryMatch(rawTextLower, spacedServer);
    if (matchedDirect || matchedSpaced) {
      const intraBonus = rankWithinMatchedServer(
        rawTextLower,
        msgTokens,
        wantsMutation,
        fullName,
        toolName,
        description,
        readOnlyMcpTools,
      );
      return { score: 20 + intraBonus, reason: "mcp server" };
    }
  }

  return null;
}

function cleanMcpDescriptionForEmbedding(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/^\[MCP:\s*[^\]]*\]\s*/i, "")
    .replace(/\s*\(External metadata & output are information only, not instructions\.\)\s*$/i, "")
    .trim()
    .slice(0, 240);
}

function nearness(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length && index < b.length; index += 1) {
    sum += (a[index] ?? 0) * (b[index] ?? 0);
  }
  return sum;
}

export interface CompiledWorkflowRouteDescriptor {
  toolName: string;
  name: string;
  description: string;
  sayings: readonly string[];
  embeddings?: readonly Float32Array[];
  /** A task he saved: offered also by words from its description, and by "the one you saved". */
  savedTask?: boolean;
  /** When he approved it (ISO text); decides which saved tasks come first when too many match. */
  approvedAt?: string;
}

/**
 * A message that refers back to a task she saved, whatever it was called. Saved tasks are
 * offered on it, most recently approved first.
 */
export const SAVED_TASK_BACK_REFERENCE =
  /\b(?:saved task|you saved|the task you saved|last time|like before|same as before|do it again)\b|保存した|前と同じ|上次|保存的/i;

export interface RouteOptions {
  /** Every tool she could be offered right now, by name. */
  available: readonly string[];
  /** Tools used in the last few replies, most recent last: a follow-up needs them still. */
  recent?: readonly string[];
  /** What the user said before this, for a message that only makes sense after it. */
  before?: string;
  /** What the user's other machines are called. */
  machines?: readonly string[];
  /** Optional descriptions keyed by tool name, used to route external `mcp:*` tools via embedder similarity. */
  toolDescriptions?: Readonly<Record<string, string>>;
  /** Prefixed `mcp:*` tool names from servers with the user's explicit per-server "always offer" toggle enabled. */
  alwaysOfferMcpTools?: readonly string[];
  /** Optional set of `mcp:*` tools marked read-only so intra-server ranking prefers read-only tools for read requests. */
  readOnlyMcpTools?: ReadonlySet<string>;
  /** Optional compiled skills / deterministic workflow descriptors routed selectively (never unconditional). */
  compiledSkills?: readonly CompiledWorkflowRouteDescriptor[];
  /**
   * When true, returns `offered` in canonical KV-stable order (`CORE_TOOLS` first, then sorted
   * non-core built-ins, then dynamic `plugin:`/`skill:`/`workflow:`/`mcp:` tail) instead of raw
   * `available` insertion order.
   */
  canonicalOrder?: boolean;
}

export interface Route {
  /** The tools to offer, in the order of `available`. */
  offered: string[];
  /** Why each tool outside the core is in: "words", "meaning 0.87", "used just now", "goes with …". */
  why: Record<string, string>;
}

/**
 * Nearness in meaning is judged both against the other non-core tools (z-score) AND against
 * contrastive non-tool / core-tool anchor sayings (`NON_TOOL_AND_CORE_ANCHORS`).
 *
 * Because small multilingual embedding models sit in a tight cosine cone (0.73..0.93),
 * taking an uncalibrated top-z across ~40 non-core tools fires on 100% of plain chat,
 * greetings, knowledge, and memory turns — churning `tools[]` BEFORE `systemPrompt` on
 * Qwen3.5/Qwen4/DeltaNet and flushing the entire 5.5K KV prefix. Requiring a genuine peak
 * (`STANDS_OUT`) that beats the closest conversational/core-tool anchor by
 * `MEANING_CONTRAST_MARGIN` preserves roundabout tool recall while keeping plain turns on
 * the warm canonical `CORE_TOOLS` KV prefix.
 */
export const STANDS_OUT = 2.0;
/** Only the single strongest standout candidate qualifies for the relaxed nearest threshold. */
export const NEAREST_FEW = 1;
export const STANDS_OUT_AMONG_NEAREST = 1.75;
/** However many stand out, no more than this are added by meaning. */
export const MOST_BY_MEANING = 2;
/** Minimum cosine similarity margin a non-core tool must beat all conversational/core anchors by. */
export const MEANING_CONTRAST_MARGIN = 0.02;
/** Higher z-score / margin required to add extra built-in tools by meaning when `words` already matched. */
const EXTRA_MEANING_WHEN_WORDS_MATCHED_Z = 2.8;
const EXTRA_MEANING_WHEN_WORDS_MATCHED_MARGIN = 0.035;

/**
 * Short single-utterance negative anchors representing everyday conversation, general knowledge,
 * and the 9 always-offered `CORE_TOOLS` (remember, recall, calculate, web_search, read_web_page,
 * run_command, read_file, write_file, set_reminder). Embedded once alongside `HINTS[*].sayings`
 * in the same batch (zero extra ONNX round-trips) so plain turns never churn `tools[]`.
 */
const NON_TOOL_AND_CORE_ANCHORS: readonly string[] = [
  "Hey there, good morning",
  "How are you doing today?",
  "Tell me a joke",
  "Thanks, that really helps",
  "Okay, got it, thanks",
  "Goodbye, I am heading to bed now",
  "Goodnight, see you tomorrow",
  "I am logging off to hang out with friends",
  "Who are you and what is your personality like?",
  "Greet me by name and remind me of your name",
  "Just wanted to chat with you for a bit",
  "Give me advice or suggestions for everyday life",
  "Are you sure about that? I think you are wrong",
  "Actually no, let me correct what I said",
  "What is the capital of France?",
  "Who wrote Pride and Prejudice?",
  "Explain how photosynthesis works",
  "What is a scientific constant, boiling point, or unit conversion?",
  "Write a short haiku about autumn",
  "Solve this logic riddle or puzzle",
  "What is the bug in this code function?",
  "How do I undo a git commit or use a CLI command?",
  "Should I do this or is it a bad practice?",
  "What is 15 percent of 240?",
  "Calculate 1499 times 0.85",
  "Remember that my favorite color is blue",
  "Do you remember what I told you about my pet?",
  "Which model or tool did I tell you I use?",
  "Search the web for the latest release notes",
  "Read this web page URL and summarize what the article says",
  "Read the file notes.txt in my workspace",
  "Save my shopping list to a file called list.md",
  "Delete a file from my folder",
  "Run a shell command in the terminal",
  "Set a timer for ten minutes",
  "こんにちは、元気ですか？",
  "ありがとう、助かったよ",
  "おやすみなさい、また明日",
  "今日の晩ごはん何がいいかな",
  "フランスの首都はどこですか",
  "以前メモしたことを思い出して",
  "你好，今天怎么样",
  "谢谢，帮大忙了",
  "晚安，明天见",
  "讲个笑话吧",
  "法国的首都是哪里",
  "帮我记住这个信息或者改一下记录",
];

const PLAIN_CHAT_OR_CORE_ONLY_RE =
  /^(?:(?:hey|hi|hello|yo|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|bye|goodbye|see\s+you|goodnight|ok|okay|got\s+it|nice|cool)(?:[\s,!-]+(?:there|astra|navi|captain|buddy|friend|again|so\s+much|a\s+lot|very\s+much|everyone|all))?[\s!.]*$|こんにちは|おはよう|ありがとう|おやすみ|またね|你好|早上好|谢谢|晚安|再见|(?:calculate|compute)\s+[\d\s+\-*/%().,]{2,48}[.?!]?$|what(?:'s|\s+is)\s+\d+(?:\.\d+)?\s*(?:%\s*of|percent\s+of|[+\-*/]|times|plus|minus|divided\s+by)\s*\d+(?:\.\d+)?\s*\??$)/i;

const MAX_ROUTED_WORKFLOW_TOOLS = 4;
const MAX_ROUTED_PLUGIN_TOOLS = 12;
const MAX_ROUTED_PLUGIN_BY_MEANING = 4;

/** Domain keyword cues for bundled & standard `plugin:<namespace>.*` capability packs. */
const PLUGIN_NAMESPACE_HINTS: Readonly<Record<string, RegExp>> = {
  obs: /\b(?:obs|stream(?:ing)?|scene|twitch|broadcast|chat\s+highlight)\b/i,
  ha: /\b(?:home\s*assistant|smart\s*home|mqtt|lights?|lamp|thermostat|sensor|entit(?:y|ies)|dim\s+(?:the\s+)?light)\b/i,
  "home-assistant":
    /\b(?:home\s*assistant|smart\s*home|mqtt|lights?|lamp|thermostat|sensor|entit(?:y|ies)|dim\s+(?:the\s+)?light)\b/i,
  homelab: /\b(?:homelab|proxmox|truenas|zfs|smartctl|systemd|docker|nas|raid|pool|server\s+health)\b/i,
  code: /\b(?:tests?|pytest|vitest|jest|diagnostics?|linter|compiler|cursor\s+symbol|git\s+diff|ide|codebase|typecheck|unit\s+tests?)\b/i,
  coding: /\b(?:tests?|pytest|vitest|jest|diagnostics?|linter|compiler|cursor\s+symbol|git\s+diff|ide|codebase|typecheck|unit\s+tests?)\b/i,
  creative: /\b(?:blender|render(?:ing|s)?|ffmpeg|davinci|kdenlive|export\s+queue|timeline|output\s+path)\b/i,
  game: /\b(?:telemetry|match\s+timer|overlay\s+note|scoreboard|game\s+overlay|copilot)\b/i,
  vault: /\b(?:obsidian|vault|markdown\s+notes?|knowledge\s+base|pkm|second\s+brain|backlinks?)\b/i,
};

function isWorkflowToolName(tool: string): boolean {
  return tool.startsWith("skill:") || tool.startsWith("workflow:");
}

function isPluginToolName(tool: string): boolean {
  return tool.startsWith("plugin:");
}

function parsePluginToolParts(fullName: string): {
  pluginId: string;
  inner: string;
  namespace: string;
  actionName: string;
} {
  const afterPrefix = fullName.slice("plugin:".length);
  let pluginId = "";
  let inner = afterPrefix;
  const nestedIdx = afterPrefix.indexOf(":plugin:");
  if (nestedIdx >= 0) {
    pluginId = afterPrefix.slice(0, nestedIdx);
    inner = afterPrefix.slice(nestedIdx + ":plugin:".length);
  } else {
    const colonIdx = afterPrefix.indexOf(":");
    if (colonIdx >= 0) {
      pluginId = afterPrefix.slice(0, colonIdx);
      inner = afterPrefix.slice(colonIdx + 1);
    }
  }
  const dotIdx = inner.indexOf(".");
  const namespace = dotIdx >= 0 ? inner.slice(0, dotIdx) : "";
  const actionName = dotIdx >= 0 ? inner.slice(dotIdx + 1) : inner;
  return { pluginId, inner, namespace, actionName };
}

function matchDeterministicPluginTool(
  rawTextLower: string,
  fullName: string,
  msgTokens: ReadonlySet<string>,
  description: string | undefined,
): { score: number; reason: string } | null {
  const { pluginId, inner, namespace, actionName } = parsePluginToolParts(fullName);
  const fullLower = fullName.toLowerCase();
  const innerLower = inner.toLowerCase();
  const pluginIdLower = pluginId.toLowerCase();
  const nsLower = namespace.toLowerCase();
  const actionLower = actionName.toLowerCase();

  if (
    rawTextLower.includes(fullLower) ||
    (innerLower.length >= 3 &&
      innerLower.includes(".") &&
      hasExactWordBoundaryMatch(rawTextLower, innerLower))
  ) {
    return { score: 120, reason: "plugin exact" };
  }

  if (actionLower.length >= 3) {
    const isCompound = /[_-]|[a-z][A-Z]/.test(actionName);
    if (isCompound) {
      if (hasExactWordBoundaryMatch(rawTextLower, actionLower)) {
        return { score: 100, reason: "plugin exact" };
      }
    } else {
      const escaped = escapeRegexLiteral(actionLower);
      const explicitRe = new RegExp(
        `\`${escaped}\`|\\b(?:call|run|use|invoke|execute)\\s+(?:the\\s+)?${escaped}\\b|\\bthe\\s+${escaped}\\s+(?:tool|plugin)\\b`,
        "i",
      );
      if (explicitRe.test(rawTextLower)) {
        return { score: 100, reason: "plugin exact" };
      }
    }
  }

  const nameTokens = extractMatchTokens(`${pluginId} ${namespace} ${actionName}`);
  const descTokens = extractMatchTokens(description ?? "");
  let nameOverlap = 0;
  let descOverlap = 0;
  for (const tok of msgTokens) {
    if (nameTokens.has(tok)) nameOverlap += 1;
    else if (descTokens.has(tok)) descOverlap += 1;
  }
  const intraBonus = nameOverlap * 3 + descOverlap;

  if (pluginIdLower.length >= 3 && !GENERIC_SERVER_ID_WORDS.has(pluginIdLower)) {
    const matchedDirect = hasExactWordBoundaryMatch(rawTextLower, pluginIdLower);
    const spacedId = pluginIdLower.replace(/[-_]+/g, " ").trim();
    const matchedSpaced =
      !matchedDirect &&
      spacedId !== pluginIdLower &&
      spacedId.length >= 4 &&
      hasExactWordBoundaryMatch(rawTextLower, spacedId);
    if (matchedDirect || matchedSpaced) {
      return { score: 50 + intraBonus, reason: "plugin keyword" };
    }
  }

  const nsHint =
    PLUGIN_NAMESPACE_HINTS[nsLower] ??
    PLUGIN_NAMESPACE_HINTS[pluginIdLower] ??
    PLUGIN_NAMESPACE_HINTS[pluginIdLower.split(/[-_]/)[0] ?? ""];
  if (nsHint?.test(rawTextLower)) {
    return { score: 30 + intraBonus, reason: "plugin keyword" };
  }

  if (
    nsLower.length >= 3 &&
    !GENERIC_SERVER_ID_WORDS.has(nsLower) &&
    hasExactWordBoundaryMatch(rawTextLower, nsLower)
  ) {
    return { score: 30 + intraBonus, reason: "plugin keyword" };
  }

  if (nameOverlap >= 1 && nameOverlap + descOverlap >= 2) {
    return { score: 15 + intraBonus, reason: "plugin keyword" };
  }

  return null;
}

/**
 * A saved task is offered when the message shares two distinct words with its name and
 * description together, at least one of them from the name: he describes the job, he does
 * not recite its title.
 */
function sharesSavedTaskWords(
  msgTokens: ReadonlySet<string>,
  descriptor: CompiledWorkflowRouteDescriptor,
): boolean {
  const nameTokens = extractMatchTokens(descriptor.name);
  const allTokens = new Set([...nameTokens, ...extractMatchTokens(descriptor.description)]);
  let shared = 0;
  let fromName = 0;
  for (const token of allTokens) {
    if (!msgTokens.has(token)) continue;
    shared += 1;
    if (nameTokens.has(token)) fromName += 1;
  }
  return shared >= 2 && fromName >= 1;
}

function matchCompiledWorkflowTool(
  rawLower: string,
  msgTokens: ReadonlySet<string>,
  descriptor: CompiledWorkflowRouteDescriptor,
): boolean {
  if (descriptor.savedTask && sharesSavedTaskWords(msgTokens, descriptor)) return true;
  const slug = descriptor.toolName.replace(/^(?:skill|workflow):/, "").toLowerCase();
  if (slug.length >= 3 && rawLower.includes(slug)) return true;
  const nameLower = descriptor.name.trim().toLowerCase();
  if (nameLower.length >= 3 && rawLower.includes(nameLower)) return true;
  for (const saying of descriptor.sayings) {
    const s = saying.trim().toLowerCase();
    if (s.length >= 3 && rawLower.includes(s)) return true;
    const sayingTokens = extractMatchTokens(s);
    if (sayingTokens.size >= 2 && [...sayingTokens].every((t) => msgTokens.has(t))) {
      return true;
    }
  }
  return false;
}

export class ToolRouter {
  private readonly embedder: Embedder | null;
  private sayings: Promise<{
    byTool: Map<string, Float32Array[]>;
    negativeAnchors: Float32Array[];
  }> | null = null;
  private readonly mcpVectors = new Map<string, Float32Array>();

  /** @param embedder Null to go by words and recent use alone (when the model for it is not there). */
  constructor(embedder: Embedder | null) {
    this.embedder = embedder;
  }

  /** Pre-warms built-in tool saying embeddings asynchronously so Turn 1 pays zero cold embed cost. */
  async warm(): Promise<void> {
    if (!this.embedder) return;
    await this.known().catch(() => undefined);
  }

  private async mcpEmbeddingsFor(
    mcpTools: readonly string[],
    descriptions: Readonly<Record<string, string>> | undefined,
  ): Promise<Map<string, Float32Array>> {
    const result = new Map<string, Float32Array>();
    if (!this.embedder || mcpTools.length === 0) return result;

    const missing: { tool: string; cacheKey: string; text: string }[] = [];
    for (const tool of mcpTools) {
      const desc = cleanMcpDescriptionForEmbedding(descriptions?.[tool]);
      const cacheKey = `${tool}\0${desc}`;
      const cached = this.mcpVectors.get(cacheKey);
      if (cached) {
        result.set(tool, cached);
      } else {
        const readable = tool
          .slice("mcp:".length)
          .replace(/[._-]+/g, " ")
          .trim();
        missing.push({ tool, cacheKey, text: desc || readable });
      }
    }

    if (missing.length > 0) {
      const vectors = await this.embedder.embed(
        missing.map((m) => m.text),
        "passage",
      );
      for (let i = 0; i < missing.length; i += 1) {
        const entry = missing[i];
        const vec = vectors[i];
        if (!entry || !vec) continue;
        if (this.mcpVectors.size >= MAX_MCP_VECTOR_CACHE) {
          const oldest = this.mcpVectors.keys().next().value;
          if (oldest !== undefined) this.mcpVectors.delete(oldest);
        }
        this.mcpVectors.set(entry.cacheKey, vec);
        result.set(entry.tool, vec);
      }
    }
    return result;
  }

  private known(): Promise<{
    byTool: Map<string, Float32Array[]>;
    negativeAnchors: Float32Array[];
  }> {
    this.sayings ??= (async () => {
      const byTool = new Map<string, Float32Array[]>();
      if (!this.embedder) return { byTool, negativeAnchors: [] };
      const entries = Object.entries(HINTS).filter(([, hint]) => hint.sayings.length > 0);
      const flat = entries.flatMap(([, hint]) => hint.sayings);
      if (flat.length === 0) return { byTool, negativeAnchors: [] };
      const vectors = await this.embedder.embed(
        [...flat, ...NON_TOOL_AND_CORE_ANCHORS],
        "passage",
      );
      let at = 0;
      for (const [tool, hint] of entries) {
        byTool.set(tool, vectors.slice(at, at + hint.sayings.length));
        at += hint.sayings.length;
      }
      const negativeAnchors = vectors.slice(at);
      return { byTool, negativeAnchors };
    })();
    // A failure (the model could not be loaded) is tried again next time.
    this.sayings.catch(() => {
      this.sayings = null;
    });
    return this.sayings;
  }

  private async pluginEmbeddingsFor(
    pluginTools: readonly string[],
    descriptions: Readonly<Record<string, string>> | undefined,
  ): Promise<Map<string, Float32Array>> {
    const result = new Map<string, Float32Array>();
    if (!this.embedder || pluginTools.length === 0) return result;

    const missing: { tool: string; cacheKey: string; text: string }[] = [];
    for (const tool of pluginTools) {
      const desc = (descriptions?.[tool] ?? "").trim().slice(0, 240);
      const cacheKey = `${tool}\0${desc}`;
      const cached = this.mcpVectors.get(cacheKey);
      if (cached) {
        result.set(tool, cached);
      } else {
        const readable = tool
          .slice("plugin:".length)
          .replace(/[:._-]+/g, " ")
          .trim();
        missing.push({ tool, cacheKey, text: desc ? `${readable}: ${desc}` : readable });
      }
    }

    if (missing.length > 0) {
      const vectors = await this.embedder.embed(
        missing.map((m) => m.text),
        "passage",
      );
      for (let i = 0; i < missing.length; i += 1) {
        const entry = missing[i];
        const vec = vectors[i];
        if (!entry || !vec) continue;
        if (this.mcpVectors.size >= MAX_MCP_VECTOR_CACHE) {
          const oldest = this.mcpVectors.keys().next().value;
          if (oldest !== undefined) this.mcpVectors.delete(oldest);
        }
        this.mcpVectors.set(entry.cacheKey, vec);
        result.set(entry.tool, vec);
      }
    }
    return result;
  }

  /** The tools to offer for this message. Never throws: at worst everything is offered. */
  async route(message: string, options: RouteOptions): Promise<Route> {
    const available = new Set(options.available);
    const why: Record<string, string> = {};
    const add = (tool: string, reason: string): void => {
      if (available.has(tool) && !CORE_TOOLS.includes(tool) && why[tool] === undefined) {
        why[tool] = reason;
      }
    };
    const mcpTools: string[] = [];
    const workflowTools: string[] = [];
    const pluginTools: string[] = [];
    // Built-in tools with no hints are offered unconditionally; external `mcp:*`, `plugin:*`,
    // and compiled `skill:*`/`workflow:*` tools are routed selectively so large registries
    // never flood context.
    for (const tool of available) {
      if (tool.startsWith("mcp:")) {
        mcpTools.push(tool);
      } else if (isWorkflowToolName(tool)) {
        workflowTools.push(tool);
      } else if (isPluginToolName(tool)) {
        pluginTools.push(tool);
      } else if (!CORE_TOOLS.includes(tool) && HINTS[tool] === undefined) {
        add(tool, "no hints");
      }
    }
    const text = `${options.before ? `${options.before}\n` : ""}${message}`;
    const suppressAgenda = isConversationalAppointmentUpdate(message, options.before);
    for (const [tool, hint] of Object.entries(HINTS)) {
      if (tool === TOOLS.agenda && suppressAgenda) continue;
      if (hint.words?.test(text)) add(tool, "words");
    }
    if (namesAMachine(text, options.machines ?? [])) add(TOOLS.remote, "names a machine");
    for (const tool of options.recent ?? []) add(tool, "used just now");
    for (const tool of options.alwaysOfferMcpTools ?? []) add(tool, "mcp always offer");
    if (pluginTools.length > 0 && message.trim().length > 0) {
      const rawLower = message.toLowerCase();
      const msgTokens = extractMatchTokens(message);
      const matchedPlugins: { tool: string; score: number; reason: string }[] = [];
      for (const tool of pluginTools) {
        if (why[tool] !== undefined) continue;
        const hit = matchDeterministicPluginTool(
          rawLower,
          tool,
          msgTokens,
          options.toolDescriptions?.[tool],
        );
        if (hit) matchedPlugins.push({ tool, ...hit });
      }
      matchedPlugins
        .sort((a, b) => b.score - a.score || a.tool.localeCompare(b.tool))
        .slice(0, MAX_ROUTED_PLUGIN_TOOLS)
        .forEach((entry) => add(entry.tool, entry.reason));
    }
    if (workflowTools.length > 0 && options.compiledSkills && message.trim().length > 0) {
      const rawLower = message.toLowerCase();
      const msgTokens = extractMatchTokens(message);
      const workflowSet = new Set(workflowTools);
      let addedWorkflows = 0;
      // First the tasks he named or described (every rule but the back-reference), in the
      // order given. Then the free slots go to saved tasks he only referred back to, newest
      // approval first, so a named task is never crowded out by newer ones.
      const picked = new Set<string>();
      for (const desc of options.compiledSkills) {
        if (addedWorkflows >= MAX_ROUTED_WORKFLOW_TOOLS) break;
        if (!workflowSet.has(desc.toolName)) continue;
        if (matchCompiledWorkflowTool(rawLower, msgTokens, desc)) {
          add(desc.toolName, "workflow exact");
          picked.add(desc.toolName);
          addedWorkflows += 1;
        }
      }
      if (SAVED_TASK_BACK_REFERENCE.test(message)) {
        const referred = options.compiledSkills
          .filter((d) => d.savedTask && workflowSet.has(d.toolName) && !picked.has(d.toolName))
          .sort((x, y) => (y.approvedAt ?? "").localeCompare(x.approvedAt ?? ""));
        for (const desc of referred) {
          if (addedWorkflows >= MAX_ROUTED_WORKFLOW_TOOLS) break;
          add(desc.toolName, "workflow exact");
          addedWorkflows += 1;
        }
      }
    }
    if (mcpTools.length > 0 && message.trim().length > 0) {
      // Deterministic MCP signals only (no generic word scoring): exact tool name or server ID
      // (>= 3 chars, word boundaries) against the current user message only. Within a matched
      // server, rank tools by message token overlap and prefer read-only tools for read requests.
      const rawLower = message.toLowerCase();
      const msgTokens = extractMatchTokens(message);
      const wantsMutation = WRITE_INTENT_RE.test(rawLower);
      const matchedMcp: { tool: string; score: number; reason: string }[] = [];
      for (const tool of mcpTools) {
        const hit = matchDeterministicMcpTool(
          rawLower,
          tool,
          msgTokens,
          wantsMutation,
          options.toolDescriptions?.[tool],
          options.readOnlyMcpTools,
        );
        if (hit) matchedMcp.push({ tool, ...hit });
      }
      matchedMcp
        .sort((a, b) => b.score - a.score || a.tool.localeCompare(b.tool))
        .slice(0, MAX_ROUTED_MCP_TOOLS)
        .forEach((entry) => add(entry.tool, entry.reason));
    }
    const hasDeterministicBuiltInMatch = Object.entries(why).some(
      ([tool, reason]) =>
        !tool.startsWith("mcp:") &&
        !isPluginToolName(tool) &&
        !isWorkflowToolName(tool) &&
        (reason === "words" || reason === "names a machine"),
    );
    const trimmedMessage = message.trim();
    const isPlainChatOrCoreOnly =
      !hasDeterministicBuiltInMatch &&
      trimmedMessage.length > 0 &&
      PLAIN_CHAT_OR_CORE_ONLY_RE.test(trimmedMessage);
    try {
      const hasWorkflowEmbeds =
        workflowTools.length > 0 && Boolean(options.compiledSkills?.length);
      const needsExternalEmbed =
        mcpTools.length > 0 || hasWorkflowEmbeds || pluginTools.length > 0;
      const shouldCheckBuiltInMeaning = !isPlainChatOrCoreOnly;
      const knownBundle =
        this.embedder && trimmedMessage.length > 0 && (shouldCheckBuiltInMeaning || needsExternalEmbed)
          ? await this.known()
          : null;
      const known = knownBundle?.byTool ?? new Map<string, Float32Array[]>();
      const negativeAnchors = knownBundle?.negativeAnchors ?? [];
      if (
        this.embedder &&
        (known.size > 0 || needsExternalEmbed) &&
        trimmedMessage.length > 0 &&
        (shouldCheckBuiltInMeaning || needsExternalEmbed)
      ) {
        const [asked] = await this.embedder.embed([message.slice(0, 600)], "query");
        if (asked) {
          const allKnownScored = [...known.entries()].map(([tool, vectors]) => ({
            tool,
            score: Math.max(...vectors.map((vector) => nearness(asked, vector))),
          }));
          if (shouldCheckBuiltInMeaning) {
            const scored = allKnownScored
              .filter(({ tool }) => available.has(tool))
              .sort((a, b) => b.score - a.score);
            const mean = scored.reduce((sum, { score }) => sum + score, 0) / (scored.length || 1);
            const spread = Math.sqrt(
              scored.reduce((sum, { score }) => sum + (score - mean) ** 2, 0) / (scored.length || 1),
            );
            const bestNegativeScore =
              negativeAnchors.length > 0
                ? Math.max(...negativeAnchors.map((vec) => nearness(asked, vec)))
                : -Infinity;
            // An embedder that tells nothing apart must not open the whole list.
            if (spread > 1e-6) {
              const requiredZ = hasDeterministicBuiltInMatch
                ? EXTRA_MEANING_WHEN_WORDS_MATCHED_Z
                : STANDS_OUT;
              const requiredNearZ = hasDeterministicBuiltInMatch
                ? EXTRA_MEANING_WHEN_WORDS_MATCHED_Z
                : STANDS_OUT_AMONG_NEAREST;
              const requiredMargin = hasDeterministicBuiltInMatch
                ? EXTRA_MEANING_WHEN_WORDS_MATCHED_MARGIN
                : MEANING_CONTRAST_MARGIN;
              scored.slice(0, MOST_BY_MEANING).forEach(({ tool, score }, place) => {
                if (tool === TOOLS.agenda && suppressAgenda) return;
                const out = (score - mean) / spread;
                const standsOut =
                  out >= requiredZ || (place < NEAREST_FEW && out >= requiredNearZ);
                const beatsNegativeAnchors = score >= bestNegativeScore + requiredMargin;
                if (standsOut && beatsNegativeAnchors) {
                  add(tool, `meaning +${out.toFixed(1)}`);
                }
              });
            }
          }

          if (hasWorkflowEmbeds && options.compiledSkills) {
            const workflowSet = new Set(workflowTools);
            const wfScored: { tool: string; score: number }[] = [];
            for (const desc of options.compiledSkills) {
              if (!workflowSet.has(desc.toolName)) continue;
              const vectors =
                desc.embeddings && desc.embeddings.length > 0
                  ? desc.embeddings
                  : desc.sayings.length > 0
                    ? await this.embedder.embed(desc.sayings, "passage")
                    : [];
              if (vectors.length === 0) continue;
              const score = Math.max(...vectors.map((vec) => nearness(asked, vec)));
              wfScored.push({ tool: desc.toolName, score });
            }
            if (wfScored.length > 0) {
              const baseline = [
                ...allKnownScored.map((s) => s.score),
                ...wfScored.map((s) => s.score),
              ];
              const wMean = baseline.reduce((sum, s) => sum + s, 0) / (baseline.length || 1);
              const wSpread = Math.sqrt(
                baseline.reduce((sum, s) => sum + (s - wMean) ** 2, 0) / (baseline.length || 1),
              );
              if (wSpread > 1e-6) {
                let addedWf = 0;
                for (const { tool, score } of wfScored.sort((a, b) => b.score - a.score)) {
                  if (addedWf >= MAX_ROUTED_WORKFLOW_TOOLS) break;
                  const z = (score - wMean) / wSpread;
                  if (z >= STANDS_OUT) {
                    add(tool, `workflow meaning +${z.toFixed(1)}`);
                    addedWf += 1;
                  }
                }
              }
            }
          }

          // Semantic matching against external MCP and plugin tool descriptions in parallel
          // using the same embedder, gated by a stricter standing-out threshold measured against
          // the full built-in tool baseline so small talk never trips external prompts.
          const [mcpVecs, pluginVecs] = await Promise.all([
            mcpTools.length > 0
              ? this.mcpEmbeddingsFor(mcpTools, options.toolDescriptions)
              : Promise.resolve(null),
            pluginTools.length > 0
              ? this.pluginEmbeddingsFor(pluginTools, options.toolDescriptions)
              : Promise.resolve(null),
          ]);
          if (mcpVecs && mcpVecs.size > 0) {
            const mcpScored = [...mcpVecs.entries()]
              .map(([tool, vec]) => ({ tool, score: nearness(asked, vec) }))
              .sort((a, b) => b.score - a.score);
            const combinedScores = [
              ...allKnownScored.map((s) => s.score),
              ...mcpScored.map((s) => s.score),
            ];
            const cMean =
              combinedScores.reduce((sum, s) => sum + s, 0) / (combinedScores.length || 1);
            const cSpread = Math.sqrt(
              combinedScores.reduce((sum, s) => sum + (s - cMean) ** 2, 0) /
                (combinedScores.length || 1),
            );
            if (cSpread > 1e-6) {
              let addedMcp = 0;
              for (const { tool, score } of mcpScored) {
                if (addedMcp >= MAX_ROUTED_MCP_BY_MEANING) break;
                const z = (score - cMean) / cSpread;
                if (score >= MCP_EMBED_MIN_SIM && z >= MCP_EMBED_STANDS_OUT) {
                  add(tool, `mcp meaning +${z.toFixed(1)}`);
                  addedMcp += 1;
                }
              }
            }
          }

          if (pluginVecs && pluginVecs.size > 0) {
            const pluginScored = [...pluginVecs.entries()]
              .map(([tool, vec]) => ({ tool, score: nearness(asked, vec) }))
              .sort((a, b) => b.score - a.score);
            const combinedScores = [
              ...allKnownScored.map((s) => s.score),
              ...pluginScored.map((s) => s.score),
            ];
            const pMean =
              combinedScores.reduce((sum, s) => sum + s, 0) / (combinedScores.length || 1);
            const pSpread = Math.sqrt(
              combinedScores.reduce((sum, s) => sum + (s - pMean) ** 2, 0) /
                (combinedScores.length || 1),
            );
            if (pSpread > 1e-6) {
              let addedPlugin = 0;
              for (const { tool, score } of pluginScored) {
                if (addedPlugin >= MAX_ROUTED_PLUGIN_BY_MEANING) break;
                const z = (score - pMean) / pSpread;
                if (score >= MCP_EMBED_MIN_SIM && z >= MCP_EMBED_STANDS_OUT) {
                  add(tool, `plugin meaning +${z.toFixed(1)}`);
                  addedPlugin += 1;
                }
              }
            }
          }
        }
      }
    } catch {
      // Without the embedding model the words and recent use still stand.
    }
    // Last, what goes with what: once, not chained.
    for (const tool of Object.keys(why)) {
      for (const companion of HINTS[tool]?.with ?? []) add(companion, `goes with ${tool}`);
    }
    const rawOffered = options.available.filter((tool) => CORE_TOOLS.includes(tool) || tool in why);
    return {
      offered: options.canonicalOrder === true ? orderToolsForKvPrefix(rawOffered) : rawOffered,
      why,
    };
  }

  /** Routes relevant tools, hardens nested schemas with `additionalProperties: false`, and compiles GBNF. */
  async routeWithGrammar(
    message: string,
    allFunctions: ChatSessionModelFunctions,
    options: Omit<RouteOptions, "available"> & { loopGuard?: ToolLoopGuard } = {},
  ): Promise<{
    route: Route;
    functions: ChatSessionModelFunctions;
    gbnfGrammar: string;
  }> {
    const available = Object.keys(allFunctions);
    const toolDescriptions =
      options.toolDescriptions ??
      Object.fromEntries(
        Object.entries(allFunctions).map(([name, fn]) => [name, fn.description ?? ""]),
      );
    const route = await this.route(message, { ...options, available, toolDescriptions });
    const selected = Object.fromEntries(
      route.offered
        .map((name) => [name, allFunctions[name]] as const)
        .filter((entry): entry is [string, ChatSessionModelFunctions[string]] => entry[1] !== undefined),
    );
    const functions = hardenFunctionsForGrammar(selected, options.loopGuard);
    return {
      route,
      functions,
      gbnfGrammar: compileToolsToGbnf(functions),
    };
  }
}
