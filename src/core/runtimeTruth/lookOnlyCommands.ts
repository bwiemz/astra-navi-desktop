import { isReadOnlyCommand } from "../shell.ts";

/**
 * Which shell commands only look, for telling what may be claimed of them. Nothing is allowed to
 * run on this answer: `isReadOnlyCommand` decides that and stays strict, while a wrong answer
 * here only blunts the check of a sentence.
 *
 * It is asked after the words that change something ("rm", "nmcli radio wifi off", "> file") have
 * been recognised, so programs that can also change a setting are listed.
 */

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.trim().split(/\s+/));
}

/** Programs that print what they find, and the shell's own words, which do nothing by themselves. */
const LOOKERS = wordSet(`
  cd pushd popd export set unset local declare source . test [ [[ : true false exit return break continue shift
  read wait sleep for case done fi esac echo printf type history alias which whereis
  cat bat batcat head tail less more nl wc cut tr sort uniq comm join paste column fold fmt rev tac jq yq xmllint
  grep egrep fgrep rg ag ack zgrep zcat bzcat xzcat strings xxd hexdump od base64 awk gawk sed diff colordiff cmp
  md5sum sha1sum sha256sum sha512sum cksum shasum b2sum
  ls ll dir exa eza lsd tree fd fdfind find locate stat file du df dust ncdu basename dirname realpath readlink pwd
  id whoami who w last lastlog groups users logname finger getent uname hostname uptime date cal ncal arch nproc
  env printenv command locale tty seq expr bc dc factor man info apropos whatis tldr zipinfo
  ps pgrep pidof pstree top htop btop free vmstat iostat mpstat sar lsof fuser ldd nm objdump readelf
  sensors acpi upower lscpu lsblk lsusb lspci lshw lsmod modinfo dmidecode blkid findmnt dmesg journalctl
  neofetch fastfetch screenfetch inxi hwinfo glxinfo eglinfo vulkaninfo clinfo nvidia-smi
  ping dig nslookup host traceroute tracepath mtr whois ss netstat iwgetid iwlist arp
  identify ffprobe mediainfo pdfinfo pdffonts pdftotext exiftool fc-list fc-match xdpyinfo xprop xwininfo
  wl-paste pbpaste cloc tokei scc shellcheck mypy pyright flake8 pylint
  nmcli rfkill bluetoothctl gsettings dconf brightnessctl blueutil timedatectl localectl hostnamectl powerprofilesctl
  xrandr networksetup defaults reg xfconf-query pactl wpctl pamixer amixer playerctl mpc dunstctl makoctl
  sw_vers system_profiler mdfind mdls ioreg
  vainfo umask ulimit stty tput atq kreadconfig5 kreadconfig6 speedtest-cli hyperfine
  tasklist ipconfig systeminfo ver vol where findstr fc driverquery gci gps gsv gcm gc select measure ft fl
`);

/** `fetch` is here because it only brings what others did up to date. */
const GIT_LOOKS_RE = new RegExp(
  String.raw`^(?:-[Cc]\s+\S+\s+|--?[a-z][\w=/.-]*\s+)*(?:${[
    String.raw`(?:status|log|diff|show|blame|annotate|shortlog|describe|grep|fetch|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|name-rev|merge-base|for-each-ref|show-ref|show-branch|count-objects|check-ignore|var|whatchanged|range-diff|cherry|help|version)(?:\s|$)`,
    String.raw`reflog(?!\s+(?:expire|delete))(?:\s|$)`,
    String.raw`(?:stash|worktree|submodule|notes|bisect|remote)\s+(?:list|show|status|summary|log|get-url)(?:\s|$)`,
    String.raw`remote(?:\s+(?:-v|--verbose))?$`,
    String.raw`config\s+(?:--(?:global|local|system)\s+)?(?:(?:-l|--list|--get\S*)(?:\s|$)|[\w.-]+$)`,
    // A word after one of these options is a pattern to list by, a word without one a new branch.
    String.raw`(?:branch(?:\s+-[arvl]+(?=\s|$)|LISTS)*|tag(?:\s+-(?:l|n\d*)(?=\s|$)|LISTS)*)(?:(?<=\s-\S+)\s+\S+)?$`,
  ].join("|")})`.replaceAll(
    "LISTS",
    String.raw`\s+--(?:all|remotes|list|verbose|show-current|contains|no-contains|merged|no-merged|points-at|sort|format|column)(?:=\S*)?(?=\s|$)`,
  ),
);

const SQL_CHANGES_NOTHING = String.raw`(?![\s\S]*\b(?:insert|update|delete|drop|create|alter|replace|truncate|grant|vacuum|into)\b)`;

/** Programs that look or change depending on what follows them; the pattern is the form that looks. */
const LOOKS_WHEN: ReadonlyMap<string, RegExp> = new Map([
  ["git", GIT_LOOKS_RE],
  [
    "sqlite3",
    new RegExp(
      String.raw`\s["']?\s*(?:select|pragma\s+\w+\s*(?:;|["']|$)|explain|\.(?:tables|schema|databases|indexes|dump))\b${SQL_CHANGES_NOTHING}`,
      "i",
    ),
  ],
  [
    "psql",
    new RegExp(
      String.raw`(?:^|\s)(?:-l|--list)\b|(?:^|\s)-\w*c\s*["']?\s*(?:select|show|explain|\\\w+)\b${SQL_CHANGES_NOTHING}`,
      "i",
    ),
  ],
  [
    "mysql",
    new RegExp(
      String.raw`(?:^|\s)-\w*e\s*["']?\s*(?:select|show|explain|describe|desc)\b${SQL_CHANGES_NOTHING}`,
      "i",
    ),
  ],
  ["python", /^-m\s+(?:json\.tool|pydoc|platform|site|sysconfig|calendar)\b/],
  ["tar", /^(?:-?[a-z]*t[a-z]*(?:\s|$)|--list\b)/],
  ["unzip", /^-[lvtpZ]/],
  ["7z", /^[lt]\s/],
  ["crontab", /^(?:-u\s+\S+\s+)?-l\b/],
  ["wmctrl", /^-[lmdxpG]+(?:\s|$)/],
  ["xdotool", /^(?:get\w+|search)\b(?![\s\S]*\s(?:window\w+|key\w*|type|click|mouse\w*|set_\w+|exec)\b)/],
  ["kdeconnect-cli", /^(?:-l|-a|--list-\w+)(?:\s|$)/],
  ["xclip", /(?:^|\s)-o(?:ut)?\b/],
  ["xsel", /(?:^|\s)(?:-o|-bo|-ob|--output)\b/],
  ["sysctl", /^(?!-w|--write)[^=]*$/],
  ["pmset", /^-g\b/],
  ["scutil", /^--(?:get|dns|proxy|nwi)\b/],
  ["ip", /^(?:-\S+\s+)*\w+(?:\s+(?:show|list|ls|get)\b[\s\S]*)?$/],
  ["ifconfig", /^\S*$/],
  ["iwconfig", /^\S*$/],
  ["eslint", /^(?![\s\S]*--(?:fix|init))/],
  ["ruff", /^(?:check\b(?![\s\S]*--fix)|format\b[\s\S]*--(?:check|diff))/],
  ["prettier", /^(?![\s\S]*(?:--write|\s-w\b|^-w\b))/],
  ["black", /--(?:check|diff)\b/],
  ["npm", /^(?:(?:audit|run|run-script)(?:\s+(?!fix\b)-\S+)*$|why\b|explain\b)/],
  ["yarn", /^why\b/],
  ["pnpm", /^(?:why|audit(?![\s\S]*--fix))\b/],
  ["gh", /^(?:\w+\s+watch\b|api\b(?![\s\S]*\s(?:-[XfF]|--(?:method|field|raw-field|input)\b)))/],
  ["loginctl", /^(?:$|(?:list|show)-|(?:session|user|seat)-status\b)/],
  ["schtasks", /^\/query\b/i],
  ["hyprctl", /^(?:-\S+\s+)*(?:clients|monitors|workspaces|devices|binds|active\w+|version|layers)\b/],
  ["swaymsg", /^(?:-\S+\s+)*-t\s+["']?get_/],
  ["kscreen-doctor", /^(?:-o|--outputs|-j|--json)\b/],
  ["qdbus", /^\S*$/],
  ["at", /^-l\b/],
  ["openssl", /^(?=[\s\S]*\s-noout\b)(?:x509|req|crl|rsa|pkey|ec)\b(?![\s\S]*\s-out\b)/],
  ["iw", /^(?:dev|list|phy|reg\s+get)(?:\s+\S+\s+(?:link|info|scan|station\s+dump))?$/],
  ["route", /^(?:-\w+|print)?$/],
  ["code", /^--(?:list-extensions|status)\b/],
  ["terraform", /^(?:plan|validate|output|show|state\s+(?:list|show))\b/],
]);

/** Of the programs above, those that also look with a plain word: `npm ls`, `gh pr view 12`. */
const SAYS_IT_IN_A_WORD: ReadonlySet<string> = wordSet("npm yarn pnpm gh");

/** Programs read the way a sibling is. */
const SAME_AS: ReadonlyMap<string, string> = new Map([
  ["python3", "python"],
  ["py", "python"],
  ["mariadb", "mysql"],
  ["duckdb", "sqlite3"],
  ["qdbus6", "qdbus"],
  ["codium", "code"],
]);

/** "docker ps", "gh pr view 12", "npm outdated": a word after the program says that it looks. */
const LOOKING_WORD_RE =
  /^(?:-\S+\s+)*(?:[\w-]+\s+)?(?:ps|list|ls|status|show|get|info|logs?|inspect|describe|stats|images|search|view|query|history|is-active|is-enabled|is-failed|outdated|freeze|doctor|whoami|tree|cluster-info|api-resources|(?:list|show|get)-[\w-]+|--help|--version|-h)(?:\s|$)/i;

/** A program asked for nothing but its version or what it can do. */
const VERSION_OR_HELP_RE = /^(?:[\w-]+\s+)?(?:--?version|-[vV]|version|--?help|-h|-\?|\/\?|help|--info)$/;

/** PowerShell says in the verb what a cmdlet does; `$PSVersionTable` and `$_.Name` print a value. */
const POWERSHELL_LOOKS_RE =
  /^(?:(?:Get|Test|Sort|Where|Select|Measure|Format|Compare|Group|Find|Resolve|ConvertTo|ConvertFrom|Show|Split|Join)-\w+|Write-(?:Host|Output)|Out-(?:String|Host|Null|GridView))(?=[\s)]|$)|^\$(?:PS\w+|_\S*|\w+[.:]\w[\w.]*)$/i;

/** `(Get-Process x).Kill()` does something, `(Get-Volume C).SizeRemaining` only reads. */
const CALLS_A_METHOD_RE = /[\w)\]]\.(?!(?:ToString|Split|Trim|Substring|Replace|Contains|StartsWith|EndsWith)\()\w+\(/i;

/** Forms of the programs above that change something of their own accord. */
const CHANGES_AFTER_ALL_RE =
  /^(?:g?awk\b[\s\S]*\bsystem\s*\(|sed\b[\s\S]*\s(?:-\w*i|--in-place)|exiftool\b[\s\S]*\s-[\w:]+[+-]?=|date\s+(?:-s|--set)|dmesg\s+-[cC]\b|journalctl\b[\s\S]*\s--(?:vacuum|rotate|flush)|find\b[\s\S]*\s-(?:fprint\w*|fls)\b)/;

/** `find … -exec grep x {} +`, `fd -x wc -l`: the program they run for each file decides. */
const RUNS_FOR_EACH_RE = /^(?:find|fd|fdfind)\b[\s\S]*?\s(?:-exec(?:dir)?|-ok(?:dir)?|-[xX]|--exec(?:-batch)?)\s+([\s\S]+)$/;

/** Words that may stand before the program: `FOO=1 sudo -n timeout 5 ls`, `do npx eslint`, `xargs grep`. */
const BEFORE_THE_PROGRAM_RE =
  /^(?:[({]\s*|\$\w+\s*=\s*|(?:do|then|else|elif|if|while|until|!|\w+=\S*)\s+|(?:sudo(?:\s+-u\s+\S+)?|env|time|nohup|command(?!\s+-[vV])|timeout\s+\S+|nice|watch(?:\s+-n\s*\S+)?|npx|bunx|uvx|(?:pnpm|yarn)\s+(?:exec|dlx)|(?:uv|poetry)\s+run|xargs(?:\s+-(?:I\s*\S+|[nPL]\s*\d+))*)\s+(?:-\S+\s+)*)+/;

/** The words of a command from its program on. */
export function fromTheProgram(command: string): string {
  return command.trim().replace(BEFORE_THE_PROGRAM_RE, "");
}

/** True for one simple command, from its program on, that changes nothing. */
export function onlyLooks(command: string, windows?: boolean): boolean {
  const ranForEach = RUNS_FOR_EACH_RE.exec(command)?.[1];
  if (ranForEach !== undefined) return onlyLooks(fromTheProgram(ranForEach), windows);
  if (CHANGES_AFTER_ALL_RE.test(command)) return false;
  if (POWERSHELL_LOOKS_RE.test(command)) return !CALLS_A_METHOD_RE.test(command);
  // "(cd app && git branch -a)" leaves its bracket on the last command.
  const [, first = "", args = ""] = /^(\S+?)[)}]*(?:\s+([\s\S]*?))?[\s)}]*$/.exec(command) ?? [];
  const program = (first.split(/[\\/]/).at(-1) ?? "").replace(/\.exe$/i, "").toLowerCase();
  if (program === "" || VERSION_OR_HELP_RE.test(args)) return true;
  const looksWhen = LOOKS_WHEN.get(SAME_AS.get(program) ?? program);
  if (looksWhen?.test(args)) return true;
  // For these their own form is the whole of it; the others may still say in a word that they look.
  if (!looksWhen || SAYS_IT_IN_A_WORD.has(program)) {
    if (LOOKERS.has(program) || LOOKING_WORD_RE.test(args)) return true;
  }
  return isReadOnlyCommand(command, windows);
}
