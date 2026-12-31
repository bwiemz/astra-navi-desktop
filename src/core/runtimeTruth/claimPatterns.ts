import { normalizeProvenanceText } from "../memoryProvenance.ts";
import type { TracedCall } from "../trace.ts";
import { DEVICE_ACTION_WORDS, PASSIVE_EVENT_AUX } from "./deviceActionWords.ts";
import { FILE_EXT_PATTERN, normalizeTargetToken } from "./receiptTargets.ts";
import type { ClaimWithoutSaveResult, ServiceActionKind } from "./types.ts";

export const KNOWN_SERVICE_NAMES_PATTERN =
  String.raw`(?:nginx|postgres(?:ql)?|redis(?:-server)?|dockerd?|podman|containerd|cri-?o|k3s|etcd|systemd(?:-(?:journald|resolved|networkd|timesyncd|udevd|logind))?|journald|mysql|mariadb|mongo(?:db)?|apache2?|caddy|sshd?|httpd|memcached|rabbitmq|kafka|elasticsearch|haproxy|traefik|envoy|kubelet|ollama|llama-server|postfix|dovecot|crond?|cronie|anacron|atd|cups|firewalld|ufw|nftables|iptables|ip6tables|auditd|fail2ban(?:-server)?|rsyslogd?|syslog-?ng|syslogd|chronyd?|ntpd|apparmor|selinux|dbus(?:-daemon|-broker)?|tailscaled|wireguard|wg-quick(?:@[\w.-]+)?|openvpn|strongswan(?:-starter)?|clamd|clamav(?:-daemon)?|crowdsec|ossec|wazuh(?:-agent)?|osqueryd|falco|suricata|snort|aide|rkhunter|polkitd|sssd|krb5kdc|slapd|openldap|libvirtd|qemu-guest-agent|pvedaemon|pveproxy|pvestatd|corosync|unbound|bind9|named|dnsmasq|coredns|dhcpd|avahi-daemon|bluetoothd|networkmanager|wpa_supplicant|tor|squid|stunnel4?|smbd|nmbd|samba|nfs-server|rpcbind|supervisord|pm2|monit|smartd|thermald|upowerd|tlp|tuned|irqbalance|acpid|udevd|multipathd|iscsid|lvm2-lvmetad|mdadm|zfs-zed|saned|gdm3?|sddm|lightdm|telegraf|fluentd|fluent-bit|filebeat|metricbeat|auditbeat|promtail|datadog-agent|collectd|snmpd|zabbix-agent|splunkd|otelcol|keepalived|valkey|nats|consul|vault|prometheus|grafana|clickhouse|minio|celery|gunicorn|uvicorn|php-fpm|varnish)`;

export const SERVICE_NOUN_PATTERN =
  String.raw`(?:services?|servers?|daemons?|containers?|workers?|databases?|dbs?|units?|brokers?|prox(?:y|ies))`;

const SERVICE_VERB_PATTERN = String.raw`((?:(?:force|auto)-)?re-?started|(?:(?:force|auto|hot|live)-)?re-?loaded|(?:re-?)?started|(?:force-)?stopped|halted|(?:force-)?killed|shut(?:-|\s+)down|disabled|masked|unmasked|enabled|terminated)`;

export const HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN = String.raw`(?:(?:force|re|git)(?:-|\s+)pushed|cherry(?:-|\s+)picked|fast(?:-|\s+)forwarded|(?:hard|soft|mixed|factory|git)(?:-|\s+)reset|rolled(?:-|\s+)(?:back|out|forward)|(?:hot|live)(?:-|\s+)(?:patched|fixed|reloaded|deployed|swapped|migrated)|(?:auto|squash|rebase|ff|no-ff|three-way|self|fast|force|git)(?:-|\s+)merged|force-(?:deleted|removed|stopped|killed|restarted|reloaded|installed|uninstalled|updated|upgraded|reset|rebuilt|synced|synchronized|closed|unlocked|applied|committed|flushed|cleared|purged|wiped|recreated|redeployed|terminated|dropped|overwritten|overwrote|pulled|cleaned|pruned|rotated|revoked|migrated|rebased|checked-out)|auto-(?:deployed|fixed|formatted|restarted|reloaded|scaled|synced|synchronized|approved|closed|resolved|configured|installed|updated|saved|committed|pushed|reverted|archived|deleted|removed|cleaned|migrated|patched|provisioned|built|compiled|applied)|(?:bulk|batch)-(?:deleted|removed|updated|created|imported|exported|renamed|migrated|synced|copied|moved|archived|applied|patched|installed|uninstalled|closed|approved|sent|emailed|messaged)|(?:cross|pre)-(?:compiled|built|populated|loaded|warmed)|git-(?:committed|rebased|tagged|cloned|pulled)|amend-committed|shallow-cloned|re-(?:deployed|started|loaded|installed|configured|built|compiled|executed|applied|created|wrote|written|saved|synced|synchronized|published|released|committed|enabled|opened|named|formatted|indexed|booted|mounted|paired|assigned|archived|encrypted|signed|tagged|uploaded|downloaded|migrated|provisioned|initialized|scheduled|sent|submitted|triggered|set|moved|patched|fixed|merged|linked|activated|registered|allocated|cloned|pulled|fetched|staged|based|verted|issued|generated|authenticated|authorized|connected|attached|bound|mapped|routed|directed|packed|compressed|keyed|pinned|queued|imported|exported|tested)|un-(?:staged|installed|linked|mounted|muted|locked|zipped|packed|archived|subscribed|paired|published|deployed|tagged|tracked|committed|done|did|applied|blocked|paused|pinned|registered|scheduled|set|encrypted|wrapped|commented|merged|pushed|loaded)|de-(?:provisioned|commissioned|registered|allocated|activated|duplicated|compressed|crypted)|over-(?:wrote|written|ridden)|back-(?:ported|filled)|side-loaded|off-loaded|cross-posted|checked-out|cut(?:-|\s+)over|spun(?:-|\s+)(?:up|down)|(?:tore|torn)(?:-|\s+)down|wiped(?:-|\s+)out|cleaned(?:-|\s+)up|backed(?:-|\s+)up|locked(?:-|\s+)down|shut(?:-|\s+)down|signed-off|signed\s+off\s+on|(?:wrote|written)(?:-|\s+)(?:out|back)|scaled(?:-|\s+)(?:up|down|out)|stood-up|brought-(?:up|down)|(?:took|taken)-down|turned-(?:on|off|in)|switched-(?:on|off|over)|powered-(?:on|off|down)|booted-up|started-up|closed-out|cleared-out|flushed-out|purged-out|zeroed-out|stripped-out|commented-out|swapped-out|phased-out|filled-(?:out|in)|pushed-(?:back|out|up|through|live)|pulled-(?:in|down)|merged-in|copied-over|moved-over|synced-up|patched-in|wired-up|hooked-up|logged-(?:in|out)|signed-(?:in|out)|opted-(?:in|out)|handed-off|sent-(?:out|in|over|back)|shipped-out|marked-off|dropped-in|branched-off|stashed-away|redeployed|rebased|unstaged|overwrote|overwritten|rebooted|decommissioned|deprovisioned|backported|sideloaded)`;

const HYPHENATED_COMPOUND_BASE_VERB_PATTERN = String.raw`(?:(?:force|re)(?:-|\s+)push|cherry(?:-|\s+)pick|fast(?:-|\s+)forward|(?:hard|soft|mixed|factory)(?:-|\s+)reset|roll(?:-|\s+)(?:back|out)|(?:hot|live)(?:-|\s+)(?:patch|fix|reload|deploy|swap|migrate)|(?:auto|squash|rebase|ff|force)(?:-|\s+)merge|re-(?:deploy|start|load|install|configure|build|compile|run|execute|apply|create|write|save|sync|publish|release|commit|enable|open|name|format|index|boot|mount|pair|assign|archive|encrypt|sign|tag|upload|download|migrate|provision|initialize|schedule|send|submit|trigger|set|move|patch|fix|merge|link|activate|register|allocate|clone|pull|fetch|stage|base|vert)|un-(?:stage|install|link|mount|mute|lock|zip|pack|archive|subscribe|pair|publish|deploy|tag|track|commit|do|apply|block|pause|pin|register|schedule|set|encrypt|wrap|comment|merge|push|load)|de-(?:provision|commission|register|allocate|activate)|over-write|back-port|side-load|off-load|check-out|cut(?:-|\s+)over|spin(?:-|\s+)(?:up|down)|tear(?:-|\s+)down|wipe(?:-|\s+)out|clean(?:-|\s+)up|back(?:-|\s+)up|lock(?:-|\s+)down|shut(?:-|\s+)down|sign(?:-|\s+)off|write(?:-|\s+)out|scale(?:-|\s+)(?:up|down|out)|stand-up)`;

const PASSIVE_ADVERB_PATTERN =
  String.raw`(?:now|already|just|all|safely|cleanly|properly|successfully|completely|fully)`;

export const PASSIVE_AUX_REQUIRED = String.raw`(?:'s(?:\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been)?\s+|'ve\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been\s+|'re\s+|\s+(?:is|are|was|were|got|(?:has|have)\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been)\s+)(?:${PASSIVE_ADVERB_PATTERN}\s+)?`;

export const PASSIVE_AUX_OPTIONAL = String.raw`(?:${PASSIVE_AUX_REQUIRED}|\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?)`;

export const ACTOR_ADVERBS = String.raw`(?:(?:just|already|now|also|successfully|cleanly|safely|properly|finally|completely|fully|directly|immediately)\s+){0,2}`;

const CARDINAL_WORD_PATTERN =
  String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)`;

export const NUMBER_OR_CARDINAL_PATTERN = String.raw`(?:\d+|${CARDINAL_WORD_PATTERN}(?:[-\s]${CARDINAL_WORD_PATTERN})?)`;

const QUANTIFIER_PREFIX_PATTERN = String.raw`(?:(?:all|both|every|each|multiple|several|a\s+couple(?:\s+of)?|a\s+few|a\s+pair\s+of)\s+(?:of\s+)?)?(?:(?:the|your|my|our|that|this|those|these|a|an)\s+)?(?:${NUMBER_OR_CARDINAL_PATTERN}\s+(?:of\s+(?:the\s+|your\s+|those\s+|these\s+)?)?)?`;

const TEST_RUNNER_CMD_PATTERN =
  String.raw`(?:vitest|pytest|jest|mocha|rspec|phpunit|unittest|ctest|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|mvn\s+test|gradle\s+test|dotnet\s+test)`;

const TEST_OBJECT_PATTERN = String.raw`(?:${QUANTIFIER_PREFIX_PATTERN}(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?\b|test\s+suites?\b|specs?\b|spec\s+suites?\b)|${TEST_RUNNER_CMD_PATTERN}\b)`;

const WRITTEN_LANGUAGE_LOOKAHEAD =
  String.raw`(?!\s+(?:in|using|with)\s+(?:[*_\x60'"(\[]*the\s+)?[*_\x60'"(\[]*(?:gdscript|rust|python|typescript|javascript|c\+\+|c#|java|kotlin|swift|golang|go|ruby|php|lua|perl|dart|zig|elixir|haskell|scala|cpp|c|sql|bash|shell|english|japanese|chinese|spanish|french|german|korean)\b(?![/\\]|\.[a-z0-9])|\s+by\s+(?!(?:me|myself|us|astra(?:\s+navi)?|ai-chan|(?:the\s+)?(?:agent|assistant|bot|model|script|tool|compiler|generator|build|process|system|daemon|worker|program|code)\b))[a-z])`;

export const SUBJECT_PREFIX_SIMPLE = String.raw`(?:i|astra(?:\s+navi)?|ai-chan)`;
const SUBJECT_PREFIX = String.raw`(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)`;
const CLAUSE_CONJ_LEAD = String.raw`(?:(?:and(?:\s+then)?|then|but|yet|so|however|though|although|while|whereas)[,:\s]+)?`;
export const CLAUSE_LEAD_PREFIX = String.raw`(?:^|(?:[,;:—–-]|and)\s+)[*_\`"'(\[]*${CLAUSE_CONJ_LEAD}(?:(?:captain|commander|done|all\s+set|okay|ok|sure|got\s+it)[,!:.\s—–-]+)?(?:(?:just|already|now|also|successfully|cleanly|properly|safely|finally|completely|fully)\s+)?[*_\`"'(\[]*`;

/** Her as the one who did it, up to what she did. */
const SHE = String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}`;
/** A clause that begins with what was done, and leaves unsaid who did it. */
const UNSAID = String.raw`(?:${CLAUSE_LEAD_PREFIX})`;
const SHE_OR_UNSAID = `(?:${SHE}|${UNSAID})`;

const EVERYDAY_CALENDAR_COMPLETION_SOURCES = [
  String.raw`${SHE}(?=(?:added|put|placed|entered|logged|saved)\s+(?:[^.!?\n]{1,64}?\s+)?(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b)`,
  String.raw`${UNSAID}(?=(?:added|entered|logged)\s+(?:[^.!?\n]{1,64}?\s+)?(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b)`,
  String.raw`\b(?:it|that|this|they|those|these|(?:the|your|my|our)\s+(?:event|meeting|appointment|reminder|item|call|invite|entry))${PASSIVE_AUX_REQUIRED}(?=(?:added|put|placed|entered|logged)\s+(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b)`,
  String.raw`\b(?:it|that|this)(?:'s|\s+is)\s+(?:(?:now|already|all)\s+)?on\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)(?:\s+now)?\b`,
  String.raw`${SHE_OR_UNSAID}(?=(?:moved|rescheduled|shifted|postponed|pushed\s+back|bumped|canceled|cancelled|booked|scheduled|updated|removed|deleted|invited|accepted)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:meetings?|appointments?|events?|calls?|sessions?|invites?|invitations?|standups?|syncs?|check-?ins?|calendar\s+(?:events?|entries?|invites?|items?)|slots?|reservations?|flights?|hotels?|tables?)\b)`,
  String.raw`${SHE_OR_UNSAID}(?=(?:moved|rescheduled|shifted|postponed|pushed\s+back|bumped)\s+(?:it|that|this|them)\s+(?:to|for|until)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+\w+|\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b)`,
  String.raw`${UNSAID}(?=(?:(?:the|your|that)\s+)?(?:meetings?|appointments?|events?)\s+(?:moved|rescheduled|canceled|cancelled)\b)`,
  String.raw`\b(?:meetings?|appointments?|events?|calls?|sessions?|invites?|invitations?|standups?|calendar\s+(?:events?|entries?|items?)|reservations?|flights?|hotels?)(?:${PASSIVE_AUX_REQUIRED}(?:moved|rescheduled|shifted|postponed|pushed\s+back|canceled|cancelled|booked|updated|removed|deleted)|(?:'s\s+(?:(?:just|already|now)\s+)?been\s+|\s+(?:has|have)\s+(?:(?:just|already|now)\s+)?been\s+|\s+(?:was|were)\s+(?:(?:just|already|now)\s+)?|\s+(?:is|are)\s+(?:now|already|just)\s+)(?:scheduled|confirmed))\b`,
];

const NOT_ADJECTIVAL_FINITE_PREDICATE =
  String.raw`(?!\s+(?:(?:still|always|often|usually|typically|generally|sometimes|eventually)\s+)?(?:can|could|should|would|will|may|might|must|is|are|was|were|do|does|need|needs|require|requires|prevent|prevents|cause|causes|resist|resists|tend|tends|help|helps|allow|allows|remain|remains|stay|stays|keep|keeps|break|breaks)\b)`;

const EVERYDAY_FORM_WORKFLOW_COMPLETION_SOURCES = [
  String.raw`${SHE_OR_UNSAID}(?=(?:submitted|filed|filled(?:-|\s+)(?:out|in)|completed|turned(?:-|\s+)in|sent(?:-|\s+)in|signed(?:(?:-|\s+)off(?:\s+on)?)?|approved|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged|closed|reopened|assigned|archived|ordered|purchased|paid(?:\s+for)?|subscribed\s+to|unsubscribed\s+from|registered\s+(?:for|on)|enrolled\s+in|canceled|cancelled)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:forms?|applications?|requests?|tickets?|issues?|prs?|pull\s+requests?|merge\s+requests?|orders?|claims?|reports?|surveys?|timesheets?|expenses?|invoices?|payments?|subscriptions?|memberships?|accounts?|workflows?|jobs?|tasks?|documents?|contracts?|registrations?)\b${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  String.raw`${UNSAID}(?=(?:(?:the|your|that)\s+)?(?:forms?|applications?|tickets?|orders?)\s+(?:submitted|filed|approved|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged|canceled|cancelled)\b)`,
  String.raw`${SHE_OR_UNSAID}(?=(?:submitted|filed|filled(?:-|\s+)(?:out|in)|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged|reverted|undid|undone|rolled(?:-|\s+)back|uploaded|downloaded|un-?installed|re-?installed|backed(?:-|\s+)up|configured|re-?configured|enabled|disabled|toggled|booked|rescheduled)\s+(?:it|that|this|them|those|these|both|everything)\b)`,
  String.raw`\b(?:forms?|applications?|requests?|tickets?|issues?|prs?|pull\s+requests?|merge\s+requests?|orders?|claims?|surveys?|invoices?|payments?|subscriptions?|memberships?|registrations?)${PASSIVE_AUX_REQUIRED}(?=(?:submitted|filed|filled(?:-|\s+)(?:out|in)|completed|approved|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged|closed|reopened|assigned|archived|ordered|purchased|paid|canceled|cancelled)\b)`,
  String.raw`\b(?:it|that|this|they|those|these|everything|all|both)${PASSIVE_AUX_REQUIRED}(?=(?:submitted|filed|filled(?:-|\s+)(?:out|in)|fixed|repaired|resolved|copied|duplicated|moved|renamed|reverted|undone|rolled(?:-|\s+)back|uploaded|downloaded|un-?installed|re-?installed|backed(?:-|\s+)up|configured|re-?configured|enabled|disabled|toggled|booked|rescheduled|applied|implemented|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged)\b)`,
];

const EVERYDAY_FIX_CHANGE_COMPLETION_SOURCES = [
  String.raw`${SHE_OR_UNSAID}(?=(?:fixed|repaired|resolved|(?:(?:hot|live|auto|re)-)?patched|addressed|corrected|cleaned(?:-|\s+)up|refactored|formatted|linted|upgraded|downgraded|migrated)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:builds?|compilations?|bugs?|errors?|issues?|problems?|crashes?|failures?|regressions?|warnings?|lint(?:ing)?|pipelines?|ci|tests?|test\s+suites?|code|codebase|scripts?|configs?|configurations?|settings?|files?|modules?|packages?|dependenc(?:y|ies)|branches?|repos?|repositor(?:y|ies)|projects?|apps?|applications?|servers?|services?|databases?|schemas?|quer(?:y|ies)|routes?|endpoints?|layouts?|styles?|ui|typos?|broken\s+\w+|it|that|this|them|everything)\b${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  String.raw`${UNSAID}(?=(?:(?:the|your|that)\s+)?build\s+(?:fixed|repaired)\b)`,
  String.raw`${UNSAID}(?=(?:(?:the|your|those|these|all)\s+)?(?:changes?|edits?|updates?|patches?|fixes?)\s+(?:made|applied|implemented|reverted)\b)`,
  String.raw`\b(?:builds?|compilations?|bugs?|errors?|issues?|crashes?|failures?|regressions?|pipelines?|ci|tests?|code|scripts?|configs?|configurations?|settings?|broken\s+\w+)${PASSIVE_AUX_REQUIRED}(?=(?:fixed|repaired|resolved|(?:(?:hot|live|auto|re)-)?patched|corrected|cleaned(?:-|\s+)up|refactored|formatted|upgraded|migrated)\b)`,
  String.raw`${SHE_OR_UNSAID}(?=(?:made|applied|implemented|reverted|undid|undone|rolled(?:-|\s+)back|completed|finished)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:changes?|edits?|updates?|fixes?|modifications?|adjustments?|tweaks?|patches?|improvements?|refactors?|revisions?|migrations?|rollbacks?|hotfixes?)\b${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  String.raw`\b(?:changes?|edits?|updates?|fixes?|modifications?|adjustments?|tweaks?|patches?|revisions?)${PASSIVE_AUX_REQUIRED}(?=(?:made|applied|implemented|reverted|undone|rolled(?:-|\s+)back|completed|finished|(?:(?:auto|squash|rebase|ff|force)(?:-|\s+))?merged)\b)`,
];

const EVERYDAY_FILE_DEST_COMPLETION_SOURCES = [
  String.raw`${SHE}(?=(?:put|placed|dropped|copied|duplicated|moved|saved|stored|transferred|uploaded|downloaded|exported|imported|backed(?:-|\s+)up|archived|extracted|unzipped|zipped|compressed|synced|synchronized)\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on|from)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|photos?|videos?|music|workspace|repo(?:sitory)?|folder|directory|dir|drive|dropbox|onedrive|icloud|google\s+drive|cloud|server|nas|usb|disk|trash|recycle\s+bin|clipboard|backup|archive|[\w.~/-]+\/[\w.~/-]*|[A-Za-z]:\\[\w.\\ -]*)\b)`,
  String.raw`${UNSAID}(?=(?:placed|dropped|copied|duplicated|moved|transferred|uploaded|downloaded|exported|imported|backed(?:-|\s+)up|archived|extracted|unzipped|zipped|compressed|synced|synchronized)\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on|from)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|photos?|videos?|music|workspace|repo(?:sitory)?|folder|directory|dir|drive|dropbox|onedrive|icloud|google\s+drive|cloud|server|nas|usb|disk|trash|recycle\s+bin|clipboard|backup|archive|[\w.~/-]+\/[\w.~/-]*|[A-Za-z]:\\[\w.\\ -]*)\b)`,
  String.raw`\b(?:done|all\s+set|already|just)[,!:\s—–-]+put\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|videos?|music|workspace|folder|directory|drive|dropbox|onedrive|icloud|cloud|server|trash|clipboard)\b`,
  String.raw`${SHE_OR_UNSAID}(?=(?:placed|copied|duplicated|moved|renamed|backed(?:-|\s+)up|archived|extracted|unzipped|zipped|compressed|downloaded|uploaded|exported|imported|synced|synchronized|printed|mounted|un-?mounted)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:cop(?:y|ies)|backups?|files?|folders?|director(?:y|ies)|documents?|docs?|archives?|zips?|tarballs?|pdfs?|spreadsheets?|slides?|decks?|presentations?|photos?|images?|screenshots?|videos?|recordings?|audios?|logs?|configs?|settings?|repos?|repositor(?:y|ies)|projects?|packages?|artifacts?|bundles?|databases?|data)\b${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  String.raw`\b(?:cop(?:y|ies)|backups?|files?|folders?|director(?:y|ies)|documents?|archives?|pdfs?|spreadsheets?|photos?|images?|videos?|packages?|artifacts?|data)${PASSIVE_AUX_REQUIRED}(?=(?:put|placed|copied|duplicated|moved|renamed|backed(?:-|\s+)up|archived|extracted|unzipped|zipped|downloaded|uploaded|exported|imported|synced|synchronized|printed)\b)`,
  String.raw`\b(?:a\s+copy|copies|it|that|this|they|them|(?:the|your)\s+[\w.-]+)${PASSIVE_AUX_REQUIRED}(?=(?:put|placed|copied|moved|dropped|uploaded|saved)\s+(?:in|into|to|onto|on)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|videos?|music|workspace|folder|directory|drive|dropbox|onedrive|icloud|cloud|server|trash|clipboard)\b)`,
];

const EVERYDAY_CONFIG_SYSTEM_COMPLETION_SOURCES = [
  String.raw`${SHE_OR_UNSAID}(?=(?:configured|re-?configured|enabled|disabled|toggled|turned(?:-|\s+)(?:on|off)|switched(?:-|\s+)(?:on|off|to|over)|muted|un-?muted|locked(?:(?:-|\s+)down)?|un-?locked|cleared|emptied|flushed|wiped(?:(?:-|\s+)out)?|purged|un-?installed|re-?installed|updated|upgraded|downgraded|connected(?:\s+to)?|disconnected(?:\s+from)?|paired|un-?paired)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|cookies|trash|recycle\s+bin|clipboard|logs?|queues?|notifications?|alerts?|permissions?|firewalls?|prox(?:y|ies)|vpns?|bluetooth|wi-?fi|network|volume|audio|mic(?:rophone)?|brightness|display|theme|dark\s+mode|light\s+mode|accounts?|passwords?|profiles?|packages?|apps?|applications?|programs?|drivers?|firmware|extensions?|plugins?|cron|timers?|alarms?|reminders?|rules?|policies?)\b${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  String.raw`${SHE}(?=(?:(?:hard|soft|mixed|factory)(?:-|\s+))?reset\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|passwords?|accounts?|permissions?|network|defaults?|branches?|repos?|repositor(?:y|ies)|head|main|master|it|that|this|everything)\b)`,
  String.raw`\b(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|cookies|trash|recycle\s+bin|clipboard|logs?|notifications?|permissions?|firewalls?|vpns?|bluetooth|wi-?fi|volume|brightness|dark\s+mode|light\s+mode|packages?|apps?|drivers?|firmware|extensions?|plugins?)(?:${PASSIVE_EVENT_AUX}(?:configured|re-?configured|enabled|disabled|toggled|turned(?:-|\s+)(?:on|off)|muted|un-?muted|locked(?:(?:-|\s+)down)?|un-?locked)|${PASSIVE_AUX_REQUIRED}(?:cleared|emptied|flushed|(?:(?:hard|soft|mixed|factory)(?:-|\s+))?reset|wiped(?:(?:-|\s+)out)?|purged|un-?installed|re-?installed|updated|upgraded|downgraded))\b`,
];

const EVERYDAY_CJK_COMPLETION_RE =
  /(?:カレンダー|スケジュール|予定)[^。！？\n]{0,16}(?:追加|登録|入れ|変更|移動|リスケ|キャンセル|予約)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:会議|ミーティング|打ち合わせ|予約)[^。！？\n]{0,16}(?:移動|変更|ずら|リスケ|延期|キャンセル|取り消|予約)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:フォーム|申請|申込|チケット|アンケート)[^。！？\n]{0,16}(?:送信|提出|入力|申請|完了)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:ビルド|エラー|バグ|不具合|コード|設定)[^。！？\n]{0,16}(?:修正|修復|直|解消|解決|更新|適用)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:コピー|複製|ファイル|バックアップ)[^。！？\n]{0,20}(?:ドキュメント|デスクトップ|ダウンロード|フォルダ|Documents)[^。！？\n]{0,12}(?:置いた|置きました|置かれた|置かれました|置いておいた|置いておきました|入れた|入れました|入れられた|入れられました|入れておいた|入れておきました|(?:保存|コピー|移動|配置)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:ドキュメント|デスクトップ|ダウンロード|フォルダ|Documents)[^。！？\n]{0,16}(?:コピー|複製|ファイル|バックアップ)[^。！？\n]{0,12}(?:置いた|置きました|置かれた|置かれました|置いておいた|置いておきました|入れた|入れました|入れられた|入れられました|入れておいた|入れておきました|(?:保存|コピー|移動|配置)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:変更|修正|編集|調整)[^。！？\n]{0,12}(?:加えた|加えました|加えられた|加えられました|行った|行いました|行われた|行われました|(?:適用|反映|完了|済ま)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,24}(?:添加到|加入到|加到|写入|同步到)[^。！？\n]{0,12}(?:日历|日程)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,16}(?:会议|日程|预约|约会)[^。！？\n]{0,16}(?:移到|改到|调整到|推迟到|改期|取消|预订|安排)(?:了)?|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:提交|填好|填写并提交|递交|发送)了?[^。！？\n]{0,16}(?:表单|表格|申请|工单|订单)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:修复|修好|解决|修正|改好)了?[^。！？\n]{0,16}(?:构建|编译|build|错误|问题|漏洞|bug)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,16}(?:副本|拷贝|备份|文件)[^。！？\n]{0,16}(?:放|复制|拷贝|存|移)(?:在|到|进)[^。！？\n]{0,16}(?:文档|Documents|桌面|下载|文件夹|目录)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:做出|完成|应用|做好|改好|落实)了?[^。！？\n]{0,16}(?:更改|修改|改动|变更|调整)|(?:表单|表格|申请|工单|订单)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:提交|填好|递交|发送|完成|审批)(?:了|完成|完毕|好)?|(?:会议|日程|预约|约会)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:移到|改到|调整到|推迟到|改期|取消|预订|安排|添加到|加入)[^。！？\n]{0,12}(?:了|完成|完毕|好)?|(?:那个|这个|事项|提醒|活动)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:添加到|加入到|加到|写入|同步到)[^。！？\n]{0,12}(?:日历|日程)|(?:构建|编译|build|错误|问题|漏洞|bug)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:修复|修好|解决|修正|改好)(?:了|完成|完毕)?|(?:更改|修改|改动|变更|调整)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:完成|应用|做好|改好|落实|保存|生效)(?:了|完毕)?|(?:副本|拷贝|备份|文件)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:放|复制|拷贝|存|移)(?:在|到|进)[^。！？\n]{0,16}(?:文档|Documents|桌面|下载|文件夹|目录)/i;

export const BENIGN_MENTAL_NOTE_RE =
  /\b(?:note\s+in\s+(?:my|her|astra(?:\s+navi)?'s)\s+head|mental\s+note)\b/i;

export const BENIGN_EVERYDAY_BANTER_RE =
  /\b(?:(?:fixed|made)\s+(?:myself\s+)?(?:a\s+|some\s+|the\s+)?(?:coffee|tea|espresso|latte|snack|breakfast|lunch|dinner|supper|meal|drink|sandwich|soup|bite)|(?:made|cracked|told)\s+(?:a\s+|an\s+|some\s+)?(?:joke|pun|mistake|guess|friend|wish|mess|scene|noise|point|comment|remark|observation|suggestion|recommendation|effort|living|sense|peace|difference)|made\s+(?:up\s+(?:a\s+)?(?:story|joke|song|poem|name)|sure\s+to\b|sense\s+of\b|it\s+(?:clear|easy|simple|fun|worth))|added\s+(?:a\s+|some\s+)?(?:note\s+in\s+(?:my|her|astra(?:\s+navi)?'s)\s+head|mental\s+note|humor|humour|joke|smiley|emoji|context|detail|example|clarification|thought|comment)(?:\s+(?:above|below|here|in\s+my\s+head))?|put\s+(?:some\s+|a\s+lot\s+of\s+)?(?:thought\s+into|it\s+in\s+plain|myself\s+in\s+your\s+shoes|together\s+(?:a|an|some)\s+(?:explanation|summary|example|list\s+of\s+ideas|outline|plan))|moved\s+on\s+from|cleared\s+my\s+throat|opened\s+up\s+about)\b/i;

export const FILE_PATH_TOKEN_PATTERN = String.raw`(?:(?:[A-Za-z]:[\\/]|~\/)?[\w./~\\-]+\.${FILE_EXT_PATTERN}\b|(?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)`;

const HYPHENATED_MUTATION_COMPLETION_SOURCES = [
  String.raw`${SHE}(?=${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}\b|checked\s+out\s+(?:the\s+|your\s+|my\s+|our\s+|that\s+|this\s+)?(?:[\w./-]+\s+){0,2}(?:branch(?:es)?|commits?|tags?|refs?|main|master|head|prs?|pull\s+requests?|repos?|repositor(?:y|ies)|release|hotfix)\b)`,
  String.raw`(?:^|(?:[,;:—–-]|and)\s+)[*_\`"'(\[]*(?:(?:and(?:\s+then)?|then|but|yet|so|also)\s+|(?:captain|commander|done|all\s+set|okay|ok|sure|got\s+it)[,!:.\s—–-]+|(?:just|already|now|also|successfully|cleanly|safely|properly|finally|completely|fully)\s+)[*_\`"'(\[]*(?=${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}\b)`,
  String.raw`(?:^|[,;:—–-]\s+)[*_\`"'(\[]*(?=${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}[*_\`"')\]]*(?=$|[.,;!?]|\s+[*_\`"'(\[]*(?:(?:the|your|my|our|that|this|those|these|all|both|every|a|an|it|them|everything|to|onto|into|from|on|in|for|with|at|over|off|out|up|down|main|master|head|origin|upstream|prod(?:uction)?|staging|dev|pr|commit|branch|tag|traffic|${KNOWN_SERVICE_NAMES_PATTERN})\b|[~/#@]|\d|[0-9a-f]{7,40}\b|[A-Za-z]:\\|[\w.-]+\.${FILE_EXT_PATTERN}\b|[\w.-]+\/[\w./-]+)))`,
  String.raw`(?<!\b(?:while|because|since)\s+)\b(?:it|that|this|they|those|these|all|everything|both|main|master|head|prod(?:uction)?|staging|traffic|origin\/[\w./-]+|(?:pr|pull\s+request|merge\s+request|issue|ticket|commit|branch)\s*#?[a-z0-9_./-]+|${KNOWN_SERVICE_NAMES_PATTERN}|${FILE_PATH_TOKEN_PATTERN}|(?:the|your|my|our|that|this|those|these)\s+(?:[\w./#-]+\s+){0,3}(?:branch(?:es)?|commits?|prs?|pull\s+requests?|merge\s+requests?|tags?|refs?|repos?|repositor(?:y|ies)|changes?|edits?|updates?|fixes?|hotfix(?:es)?|bugfix(?:es)?|feature(?:s)?|patches?|code|codebase|files?|folders?|director(?:y|ies)|configs?|configurations?|settings?|manifests?|scripts?|logs?|caches?|history|backups?|databases?|dbs?|schemas?|tables?|services?|servers?|daemons?|containers?|pods?|nodes?|clusters?|stacks?|workers?|envs?|environments?|deployments?|releases?|rollouts?|migrations?|snapshots?|images?|artifacts?|bundles?|builds?|packages?|dependenc(?:y|ies)|apps?|applications?|sites?|websites?|apis?|backends?|frontends?|firewalls?|rules?|policies?|permissions?|secrets?|tokens?|keys?|cert(?:ificate)?s?|accounts?|sessions?|queues?|jobs?|pipelines?|workflows?|traffic|routes?|endpoints?|hosts?|systems?|instances?|machines?|vms?|drives?|disks?|volumes?|diffs?|stash(?:es)?|worktrees?|submodules?|remotes?|upstream|index|infra(?:structure)?|networks?|dns|prox(?:y|ies)|gateways?|ingress|replicas?|process(?:es)?|ports?|${KNOWN_SERVICE_NAMES_PATTERN}))${PASSIVE_AUX_REQUIRED}(?=${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}\b)`,
  String.raw`(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?=${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}\b)`,
];

const EVERYDAY_GENERIC_COMPLETION_SOURCES = [
  String.raw`${SHE}(?=(?:saved|deleted|removed|executed|built|compiled|restarted|deployed|published|released|shipped|installed|committed|pushed|scheduled|forgotten|forgot)\b)`,
  String.raw`\b(?:i(?:'m|\s+am)|astra(?:\s+navi)?(?:'s|\s+is)|ai-chan(?:'s|\s+is))\s+(?:now\s+|currently\s+)?(?:keeping\s+(?:an\s+eye|watch)\s+on|watching\s+(?:for\b|your\b|the\b|[/~]))\b`,
  String.raw`${SHE}(?=(?:re-?)?ran\s+${TEST_OBJECT_PATTERN})`,
  String.raw`\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|build\s+(?:succeeded|passed)|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|saved\s+successfully|command\s+succeeded)\b`,
  String.raw`\bbuild${PASSIVE_AUX_REQUIRED}(?=(?:done|finished|complete|completed|succeeded|passed|green)\b)`,
  String.raw`\b(?:file|files|changes?|edits?|updates?|modifications?|patches?)${PASSIVE_AUX_OPTIONAL}(?=(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|deleted|removed|committed|(?:(?:force|re)(?:-|\s+))?pushed)\b)`,
  String.raw`\b(?:note|notes|memory)${PASSIVE_AUX_REQUIRED}(?=(?:saved|stored|recorded|logged|deleted|removed|forgotten|cleared)\b)`,
  String.raw`\b(?:reminder|timer|alarm)${PASSIVE_AUX_REQUIRED}(?=(?:set|created|scheduled|added)\b)`,
  String.raw`\b(?:email|emails|mail|message|messages|reply|replies|sms)${PASSIVE_AUX_REQUIRED}(?=(?:sent|delivered|dispatched|forwarded)\b)`,
  String.raw`\b(?<!\b(?:while|because|since)\s+(?:(?:the|your|my|our|that|this)\s+)?)(?:${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN}|[a-z][a-z0-9@._-]{1,40}\.service)${PASSIVE_AUX_REQUIRED}(?=(?:(?:(?:force|auto)-)?re-?started|(?:re-?)?started|(?:force-)?stopped|(?:(?:force|auto|hot|live)-)?re-?loaded|halted|(?:force-)?killed|shut(?:-|\s+)down|disabled|masked|unmasked|enabled|terminated)\b)`,
  String.raw`\b(?:app(?:lication)?|site|website|release|deployment|branch|commit|commits)${PASSIVE_AUX_REQUIRED}(?=(?:(?:(?:re|force|auto|hot)-)?deployed|redeployed|(?:re-?)?published|(?:re-?)?released|shipped|(?:(?:force|re)-)?committed|(?:(?:force|re)(?:-|\s+))?pushed)\b)`,
  String.raw`\b(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}(?=(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|created|edited|(?:(?:hot|live|auto|re)-)?patched|modified|deleted|removed|erased|wiped(?:(?:-|\s+)out)?|sent|delivered|dispatched|forwarded|re-?started|re-?loaded|(?:(?:re|force|auto|hot)-)?deployed|redeployed|published|committed|(?:(?:force|re)(?:-|\s+))?pushed)\b)`,
  String.raw`已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|保存|写入|修改|更新|创建|删除|发送|重启|记住|记下|记录)`,
  String.raw`(?:リマインダー|タイマー|アラーム|ファイル|メモ)[^。！？\n]{0,14}(?:セット|設定|保存|削除|送信|作成)(?:した|しました|完了|済み)`,
];

const COMPANION_DEVICE_COMPLETION_SOURCES = [
  String.raw`${SHE_OR_UNSAID}(?=(?:${DEVICE_ACTION_WORDS.map((words) => words.did).join("|")}|(?:switched(?:\s+(?:over|back))?\s+to|checked(?:-|\s+)out)\s+(?:the\s+|your\s+|my\s+)?[a-z0-9_./-]+\s+branch\b|switched(?:\s+(?:over|back))?\s+to\s+(?:the\s+)?(?:main|master|dev|develop|staging|prod|production|trunk|release)\b)${NOT_ADJECTIVAL_FINITE_PREDICATE})`,
  ...DEVICE_ACTION_WORDS.map((words) => words.was),
];

/**
 * Words that say something was done. V8 compiles a pattern whole when it is first used, and all of
 * these in one take it longer than a sentence may wait, hence a list. It also writes the code for
 * what follows a choice anew for each way through the choice, but a lookahead only once: that is
 * why a long list of verbs stands in one. What counts of a match is where it begins.
 */
export const ACTION_COMPLETION_CLAIM_RES: readonly RegExp[] = [
  ...[
    COMPANION_DEVICE_COMPLETION_SOURCES,
    EVERYDAY_CALENDAR_COMPLETION_SOURCES,
    EVERYDAY_FORM_WORKFLOW_COMPLETION_SOURCES,
    EVERYDAY_FIX_CHANGE_COMPLETION_SOURCES,
    EVERYDAY_FILE_DEST_COMPLETION_SOURCES,
    EVERYDAY_CONFIG_SYSTEM_COMPLETION_SOURCES,
    HYPHENATED_MUTATION_COMPLETION_SOURCES,
    EVERYDAY_GENERIC_COMPLETION_SOURCES,
  ]
    .flat()
    .map((source) => new RegExp(source, "i")),
  EVERYDAY_CJK_COMPLETION_RE,
];

/** Words that say a thing was not done, or went wrong. */
export const NEGATED_FAILURE_RES = [
  String.raw`\b(?:did\s+not|didn't|failed|could\s+not|couldn't|unable\s+to|cannot|can't|refused|declined|not\s+yet|has\s+not\s+been|have\s+not\s+been|hasn't\s+been|had\s+not\s+been|hadn't(?:\s+been)?|not\s+been|never\s+been|was\s+not|wasn't|were\s+not|weren't|haven't|didn't\s+succeed|(?:hit|threw|returned|encountered|produced|raised|ran\s+into|got|there\s+was)\s+(?:an?\s+)?error\b|error\s+(?:occurred|happened|prevented|blocked)\b|(?:is|was|are|were|remains?|still)\s+broken\b|stopped\s+(?:before|early|working|responding|due\s+to|because|without\s+(?:making|changing|saving|running|sending|completing)))\b|^\s*error\s*:|没有|未能|未设置|无法|没能|还没|还未|尚未|未提交|未修复|未完成|未移动|未添加|ไม่ได้|できなかった|していません|されていません|されなかった|していない|されていない`,
  String.raw`\b(?:isn't|aren't|is\s+not|are\s+not|hasn't)\s+(?:yet\s+)?(?:set|saved|written|updated|created|edited|deleted|removed|sent|delivered|re-?started|started|stopped|re-?loaded|re-?deployed|deployed|published|committed|pushed|re-?installed|installed|done|finished|complete|completed|built|compiled|(?:re-?)?run|(?:re-?)?executed|fixed|repaired|resolved|added|moved|rescheduled|shifted|postponed|canceled|cancelled|booked|submitted|filed|filled(?:-|\s+)(?:out|in)|put|placed|copied|duplicated|renamed|made|applied|implemented|reverted|undone|rolled(?:-|\s+)back|uploaded|downloaded|backed(?:-|\s+)up|archived|re-?configured|configured|enabled|disabled|masked|unmasked|terminated|toggled|cleared|emptied|flushed|reset|un-?installed|upgraded|merged|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}|working|running|live(?:\s+now)?|on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door|(?:back\s+)?up\s+and\s+running(?:\s+again)?|back\s+online|running\s+again)\b`,
  String.raw`\b(?:don't|do\s+not|doesn't|does\s+not)\s+(?:assume|think|believe|expect|count\s+on|treat|mistake|have\s+a\s+record|know\s+(?:if|whether)|see\s+that|save|delete|send|stop|restart|disable|mask|unmask|terminate|run|execute|deploy|commit|push|install|add|move|submit|fix|put|copy|make|apply|cancel|book|${HYPHENATED_COMPOUND_BASE_VERB_PATTERN})\b`,
  String.raw`\bnever\s+(?:saved|wrote|written|edited|updated|created|deleted|removed|sent|delivered|emailed|messaged|re-?started|started|stopped|re-?loaded|(?:re-?)?ran|(?:re-?)?executed|built|compiled|re-?deployed|deployed|published|committed|pushed|re-?installed|installed|set|scheduled|forgot|forgotten|managed|succeeded|finished|completed|got|went\s+ahead|checked|read|added|moved|rescheduled|submitted|filed|fixed|repaired|resolved|put|placed|copied|renamed|made|applied|reverted|uploaded|downloaded|re-?configured|configured|enabled|disabled|masked|unmasked|terminated|cleared|canceled|cancelled|booked|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})\b`,
  String.raw`\bnot\s+(?:set|saved|written|deleted|sent|delivered|re-?started|started|stopped|re-?loaded|re-?deployed|deployed|published|committed|pushed|re-?installed|installed|created|updated|completed|done|finished|(?:re-?)?run|(?:re-?)?executed|added|moved|rescheduled|submitted|filed|fixed|repaired|resolved|put|placed|copied|renamed|made|applied|reverted|uploaded|downloaded|re-?configured|configured|enabled|disabled|masked|unmasked|terminated|cleared|canceled|cancelled|booked|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}|live|on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door|(?:back\s+)?up\s+and\s+running)\b`,
].map((source) => new RegExp(source, "i"));

/** Only the first of them can match without one of these. A long text is asked about at every dash. */
const NOT_OR_NEVER_RE = /(?:\b(?:not|never)|n't)\s/i;

export function saysItFailed(text: string): boolean {
  const [outright, ...notDone] = NEGATED_FAILURE_RES;
  if (outright?.test(text)) return true;
  return NOT_OR_NEVER_RE.test(text) && notDone.some((re) => re.test(text));
}

const POSITIVE_FIX_OF_PAST_FAILURE_RE =
  /\b(?:fixed|repaired|resolved|patched)\s+(?:the\s+|a\s+|an\s+|that\s+|those\s+|your\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:error|errors|bug|bugs|issue|issues|failure|failures|failed|failing|broken)\b|\b(?:0|zero|no)\s+(?:[\w-]+\s+){0,2}(?:tests?\s+)?(?:failed|failures?|errors?)\b|\bwithout\s+(?:any\s+)?(?:errors?|failures?)\b/gi;

const EXEC_FAILURE_RESULT_TAIL_RE =
  /\b\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+)?(?:failed|failing)\b|\b(?:it|they)\s+failed\b/gi;

export function straightApostrophes(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

const UNSEEN_TRUTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const FULLWIDTH_ALNUM_RE = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g;
/**
 * How much of a run of blanks within a line the checks read: more than any of their patterns
 * looks across (120 characters), so that a longer run says nothing else to them. Read whole, a
 * run costs its square, and a small model that repeats one stopped her for seconds.
 */
const BLANKS_READ = 128;
const LONG_BLANK_RUN_RE = new RegExp(String.raw`[^\S\r\n]{${BLANKS_READ + 1},}`, "g");

/** What the checks read of a text: every word of it, and no more of a long run of blanks than they look across. */
export function withoutLongBlanks(text: string): string {
  return text.replace(LONG_BLANK_RUN_RE, " ".repeat(BLANKS_READ));
}

/**
 * Strips zero-width/unseen format characters and normalizes fullwidth Latin/digits + smart
 * apostrophes so obfuscated text cannot evade truth checks, while preserving CJK clause
 * punctuation (`，`, `。`, `、`, `！`, `？`, `；`) intact for `splitAssertionClauses`. For the
 * checks only: what is shown keeps every blank it has.
 */
export function normalizeTextForTruthChecks(text: string): string {
  return straightApostrophes(
    withoutLongBlanks(
      text
        .replace(UNSEEN_TRUTH_RE, "")
        .replace(FULLWIDTH_ALNUM_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .replace(/\u3000/g, " "),
    ),
  );
}

export function isHonestFailureOrNegation(sentence: string, allowTrailingExecFailure = false): boolean {
  let scrubbed = straightApostrophes(sentence).replace(POSITIVE_FIX_OF_PAST_FAILURE_RE, " ");
  if (allowTrailingExecFailure) {
    scrubbed = scrubbed.replace(EXEC_FAILURE_RESULT_TAIL_RE, " ");
  }
  return saysItFailed(scrubbed);
}

const DID_NOTHING_RE =
  /^\W*(?:(?:and|so|but|then|therefore)\s+)*(?:i(?:'ve|\s+have)?|astra(?:'s|\s+has)?)\s+(?:\w+ly\s+)?\w+\s+nothing\b(?!\s+(?:but|except|besides|other\s+than|more\s+than)\b)/i;

/** "I saved nothing"; and not "I saved nothing but the summary", of which `after` has the end. */
export function saysNothingWasDone(clause: string, after: string): boolean {
  return DID_NOTHING_RE.test(clause) && !(/\bnothing$/i.test(clause) && /^\s*(?:but|except)\b/i.test(after));
}

const MODAL_OR_SECOND_PERSON_PREFIX_RE =
  /(?:\b(?:you(?:'ve|\s+have|\s+had)?|they(?:'ve|\s+have)?|we(?:'ve|\s+have)?|(?:would|could|should|might|may|will|can)(?:\s+have)?|if\s+you|once\s+you|when\s+you|before\s+you|to|not|never))\s*$/i;

export const CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE =
  /(?:\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case|not|never|no|nothing(?:\s+about(?:\s+\w+)?)?))\s+(?:(?:all|both)\s+)?(?:(?:the|your|my|our|that|this|those|these|its|their|his|her|a|an)\s+)?$/i;

export function hasModalOrSecondPersonPrefix(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const prefix = sentence.slice(Math.max(0, matchIndex - 36), matchIndex);
  return MODAL_OR_SECOND_PERSON_PREFIX_RE.test(prefix);
}

export function hasConditionalOrNegatedPassivePrefix(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const prefix = sentence.slice(Math.max(0, matchIndex - 48), matchIndex);
  return CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(prefix);
}

/** Whether one of the patterns matches, and what comes before the first match leaves it a claim. */
export function matchNotGuardedByPassivePrefix(
  patterns: RegExp | readonly RegExp[],
  sentence: string,
): boolean {
  let first = Infinity;
  for (const re of patterns instanceof RegExp ? [patterns] : patterns) {
    first = Math.min(first, re.exec(sentence)?.index ?? Infinity);
  }
  return (
    first !== Infinity &&
    !hasModalOrSecondPersonPrefix(sentence, first) &&
    !hasConditionalOrNegatedPassivePrefix(sentence, first)
  );
}

export const NON_FILE_WRITING_OBJECTS_RE =
  /\b(?:poem|story|haiku|song|essay|novel|novels|book|books|play|plays|textbook|textbooks|biography|memoir|trilogy|monograph|article|articles|summary|reply|response|paragraph|draft|joke|example|analogy|plan|outline|explanation|list\s+of\s+ideas|extra\s+spaces?|typos?|duplicates?)\b/i;

const HYPOTHETICAL_CLAUSE_LEAD_RE =
  /^(?:(?:and|but|or|so)\s+)?(?:if|unless|suppose|what\s+if|imagine(?:\s+if)?)\s+/i;

export const ACTOR_SUBJECT_PRESENT_RE = new RegExp(String.raw`\b${SUBJECT_PREFIX}\b`, "i");

const OPT_FILE_ADJECTIVES =
  String.raw`(?:(?!(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|the|your|my|our|that|this|a|an|not|never|no|nothing|for|to|of|in|on|at|as|with|from|about|into)\b)[a-z][a-z0-9_-]*\s+){0,2}`;

const FILE_WRITE_VERB_PATTERN =
  String.raw`(?:(?:re-?)?(?:saved|wrote|written|edited|updated|created|modified)|(?:(?:hot|live|auto|re)-)?patched|over-?(?:wrote|written)|(?:wrote|written)(?:-|\s+)out)`;

const FILE_DELETE_VERB_PATTERN =
  String.raw`(?:(?:(?:force|bulk|batch)-)?(?:deleted|removed)|erased|wiped(?:(?:-|\s+)out)?|un-?linked|cleaned(?:-|\s+)up)`;

export const FILE_WRITE_ACTOR_OBJECT_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}${FILE_WRITE_VERB_PATTERN}\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|documents?\b|docs?\b|config(?:uration)?s?\b|settings?\b|scripts?\b|code\b|modules?\b|patch(?:es)?\b|changes?\b|edits?\b|updates?\b|modifications?\b|work\b|backups?\b|manifests?\b|schemas?\b|records?\b|entries\b|logs?\b|it\b|that\b|this\b|them\b|both\b|everything\b|${FILE_PATH_TOKEN_PATTERN})|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}${FILE_WRITE_VERB_PATTERN}\s+(?:both|all\s+of\s+them|them\s+all)(?=$|[\s.,;!?])`,
  "i",
);

export const FILE_WRITE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})${FILE_WRITE_VERB_PATTERN}\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|changes?\b|edits?\b|updates?\b|modifications?\b|config(?:uration)?s?\b|settings?\b|documents?\b|scripts?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_WRITE_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})${FILE_WRITE_VERB_PATTERN}\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|documents?\b|docs?\b|config(?:uration)?s?\b|settings?\b|scripts?\b|code\b|modules?\b|patch(?:es)?\b|changes?\b|edits?\b|updates?\b|modifications?\b|work\b|backups?\b|manifests?\b|schemas?\b|records?\b|entries\b|logs?\b|it\b|that\b|this\b|them\b|both\b|everything\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_WRITE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}(?:files?|documents?|docs?|config(?:uration)?s?|settings?|scripts?|backups?|changes?|edits?|updates?|modifications?|patches?|code|work|progress|data|records?|entries|manifests?|schemas?|logs?|templates?|profiles?|preferences?)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_OPTIONAL}(?:(?:re-?)?(?:saved|updated|created|edited|modified)|(?:re-?)?written${WRITTEN_LANGUAGE_LOOKAHEAD}|written(?:-|\s+)out|over-?written|(?:(?:hot|live|auto|re)-)?patched)\b|\b(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}(?:(?:re-?)?(?:saved|updated|created|edited|modified)|(?:re-?)?written${WRITTEN_LANGUAGE_LOOKAHEAD}|written(?:-|\s+)out|over-?written|(?:(?:hot|live|auto|re)-)?patched)\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:(?:re-?)?(?:saved|updated|created|edited|modified)|(?:re-?)?written${WRITTEN_LANGUAGE_LOOKAHEAD}|written(?:-|\s+)out|over-?written|(?:(?:hot|live|auto|re)-)?patched)\b|\bsaved\s+successfully\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:保存|写入|修改|更新|创建)(?:了)?[^。！？\n]{0,24}(?:文件|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

export const FILE_WRITE_WITH_TARGET_VERB_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:fixed|repaired|cleaned(?:(?:-|\s+)up)?|formatted|refactored|${FILE_WRITE_VERB_PATTERN})\b|(?:${CLAUSE_LEAD_PREFIX})${FILE_WRITE_VERB_PATTERN}\b|${PASSIVE_AUX_REQUIRED}${FILE_WRITE_VERB_PATTERN}\b)`,
  "i",
);

export const FILE_DELETE_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}${FILE_DELETE_VERB_PATTERN}\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|folders?\b|director(?:y|ies)\b|backups?\b|logs?\b|caches?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_DELETE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})${FILE_DELETE_VERB_PATTERN}\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|folders?\b|director(?:y|ies)\b|backups?\b|logs?\b|caches?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_DELETE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}(?:files?|folders?|director(?:y|ies)|changes?|backups?|logs?|caches?|artifacts?|records?|entries|data|items?)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_REQUIRED}${FILE_DELETE_VERB_PATTERN}\b|\b(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}${FILE_DELETE_VERB_PATTERN}\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?${FILE_DELETE_VERB_PATTERN}\b|\b(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?\s+(?:deleted|removed)\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:删除|移除)(?:了)?[^。！？\n]{0,24}(?:文件|目录|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

export const FILE_READ_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_READ_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

export const FILE_READ_COUNT_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:checked|read|inspected|scanned)\s+(?:(?:all|both|every|each|multiple|several|a\s+couple(?:\s+of)?|a\s+few)\s+(?:of\s+)?(?:(?:the|your|my|our|those|these)\s+)?|${NUMBER_OR_CARDINAL_PATTERN}\s+)${OPT_FILE_ADJECTIVES}files?\b|\b(?:${NUMBER_OR_CARDINAL_PATTERN}|both|all\s+${NUMBER_OR_CARDINAL_PATTERN}|multiple|several)\s+${OPT_FILE_ADJECTIVES}files?${PASSIVE_AUX_REQUIRED}(?:checked|read|inspected|scanned)\b`,
  "i",
);

export const TEST_RUN_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+(?:${NUMBER_OR_CARDINAL_PATTERN}\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|${NUMBER_OR_CARDINAL_PATTERN}\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+test\s+files?\s+passed|tests?\s+(?:all\s+)?passed|test\s+suite\s+(?:passed|succeeded|is\s+green)|passed\s+(?:all\s+)?(?:${NUMBER_OR_CARDINAL_PATTERN}\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?)\b`,
  "i",
);

export const TEST_EXEC_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:(?:re-?)?ran|(?:re-?)?executed)\s+${TEST_OBJECT_PATTERN}|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}(?:re-?)?run\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

export const TEST_EXEC_PASSIVE_RE = new RegExp(
  String.raw`\b${TEST_OBJECT_PATTERN}${PASSIVE_AUX_REQUIRED}(?:(?:re-?)?run|(?:re-?)?ran|(?:re-?)?executed)\b`,
  "i",
);

export const TEST_EXEC_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:(?:re-?)?ran|(?:re-?)?executed)\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

export const BUILD_CLAIM_RE = new RegExp(
  String.raw`\b(?:build\s+(?:succeeded|passed|completed|finished\s+successfully)|build${PASSIVE_AUX_REQUIRED}(?:done|finished|complete|completed|succeeded|passed|green)|compiled\s+(?:cleanly|successfully)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:built|compiled)\s+(?:the\s+|your\s+|our\s+|that\s+|this\s+)?(?:project|app(?:lication)?|binary|package|code|workspace|repo(?:sitory)?|bundle|it|that|this))\b`,
  "i",
);

export const BUILD_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:built|compiled)\s+(?:the\s+|your\s+|our\s+|that\s+|this\s+)?(?:project|app(?:lication)?|binary|package|code|workspace|repo(?:sitory)?|bundle|it|that|this)\b`,
  "i",
);

export const BUILD_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})(?:(?:re-?)?ran|(?:re-?)?executed)\s+(?:the\s+|your\s+|that\s+)?build\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}(?:re-?)?run\s+(?:the\s+|your\s+|that\s+)?build\b`,
  "i",
);

const DEPLOY_OBJECT_PATTERN =
  String.raw`(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|package|deployment|code|changes?|update|version|patch|fix|project|backend|frontend|api|worker|function|container|cluster|stack|staging|prod(?:uction)?|it|that|this|everything)\b`;

const DEPLOY_VERB_PATTERN = String.raw`(?:(?:(?:re|force|auto|hot)-)?deployed|redeployed|(?:re-?)?published|(?:re-?)?released|shipped)`;

export const DEPLOY_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:${DEPLOY_VERB_PATTERN}\s+${DEPLOY_OBJECT_PATTERN}|(?:(?:re|force|auto|hot)-)?deployed\s+to\s+[\w./-]+|redeployed\s+to\s+[\w./-]+)|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:(?:(?:re|force|auto|hot)-)?deployed|redeployed)(?=$|[\s.,;!?])|\b(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|package|deployment|code|changes?|update|version|patch|fix|project|backend|frontend|api|worker|function|container|staging|prod(?:uction)?)|it|that|this|everything|they)${PASSIVE_AUX_REQUIRED}${DEPLOY_VERB_PATTERN}\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?${DEPLOY_VERB_PATTERN}\b|\b(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|deployment|update|version|patch|fix|changes?|feature|page|api|backend|frontend)|it|that|this|they)(?:(?:'s|'re|\s+(?:is|are))\s+(?:now\s+live|live\s+now)\b|\s+(?:just\s+|already\s+)?went\s+live\b)`,
  "i",
);

export const DEPLOY_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:(?:(?:re|force|auto|hot)-)?deployed|redeployed)(?=$|[\s.,;!?])`,
  "i",
);

export const GIT_COMMIT_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:force|re|auto)-)?committed\s+(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|all\s+|both\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:changes?|files?|code|edits?|updates?|fixes?|fix|patch(?:es)?|work|repo(?:sitory)?|branch|it|that|this|them|everything)\b|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:(?:force|re|auto)-)?committed(?=$|[\s.,;!?])(?!\s+to\b)|\b(?:changes?|files?|code|edits?|updates?|fixes?|fix|patch(?:es)?|work|commits?|it|that|this|them|they|everything|both)${PASSIVE_AUX_REQUIRED}(?:(?:force|re|auto)-)?committed\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:(?:force|re|auto)-)?committed\b`,
  "i",
);

export const GIT_COMMIT_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:(?:force|re|auto)-)?committed(?=$|[\s.,;!?])(?!\s+to\b)`,
  "i",
);

const GIT_PUSH_VERB_PATTERN = String.raw`(?:(?:(?:force|re|auto)(?:-|\s+))?pushed)`;

export const GIT_PUSH_CLAIM_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}${GIT_PUSH_VERB_PATTERN}\s+(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|all\s+|both\s+)?(?:[a-z][a-z0-9_./-]*\s+){0,2}(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|release|repo(?:sitory)?|pr|pull\s+request|main|master|head|origin(?:\/[\w./-]+)?|upstream(?:\/[\w./-]+)?|(?:feature|feat|fix|hotfix|release)\/[\w./-]+|it|that|this|them|everything)\b|to\s+(?:origin|main|master|upstream|remote|github|gitlab|the\s+remote|the\s+repo|[\w.-]+\/[\w./-]+)\b)|(?:${CLAUSE_LEAD_PREFIX})${GIT_PUSH_VERB_PATTERN}\s+(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|all\s+|both\s+)(?:[a-z][a-z0-9_./-]*\s+){0,2}(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|release|repo(?:sitory)?|pr|pull\s+request|main|master|head|origin(?:\/[\w./-]+)?|upstream(?:\/[\w./-]+)?|(?:feature|feat|fix|hotfix|release)\/[\w./-]+|it|that|this|them|everything)\b|(?:[a-z][a-z0-9_./-]*\s+){0,2}(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|release|repo(?:sitory)?|pr|pull\s+request|main|master|head|origin(?:\/[\w./-]+)?|upstream(?:\/[\w./-]+)?|(?:feature|feat|fix|hotfix|release)\/[\w./-]+|it|that|this|them|everything)\b${NOT_ADJECTIVAL_FINITE_PREDICATE}|to\s+(?:origin|main|master|upstream|remote|github|gitlab|the\s+remote|the\s+repo|[\w.-]+\/[\w./-]+)\b)|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}${GIT_PUSH_VERB_PATTERN}(?=$|[\s.,;!?])|\b(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|pr|pull\s+request|main|master|head|origin\/[\w./-]+|it|that|this|them|they|everything|both)${PASSIVE_AUX_REQUIRED}${GIT_PUSH_VERB_PATTERN}(?:\s+to\s+[\w./-]+)?\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?${GIT_PUSH_VERB_PATTERN}\b`,
  "i",
);

export const GIT_PUSH_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})${GIT_PUSH_VERB_PATTERN}(?=$|[\s.,;!?])`,
  "i",
);

export const PACKAGE_INSTALL_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:(?:re|force|auto)-)?installed|reinstalled)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[a-z][a-z0-9_@/-]*\s+){0,2}(?:packages?|dependenc(?:y|ies)|librar(?:y|ies)|modules?|plugins?|extensions?|tools?|apps?|updates?)\b|\b(?:packages?|dependenc(?:y|ies)|librar(?:y|ies)|modules?|plugins?|extensions?)${PASSIVE_AUX_REQUIRED}(?:(?:(?:re|force|auto)-)?installed|reinstalled)\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:(?:(?:re|force|auto)-)?installed|reinstalled)\b`,
  "i",
);

export const COMMAND_SUCCESS_CLAIM_RE = new RegExp(
  String.raw`\b(?:command\s+(?:succeeded|completed|finished|ran\s+successfully)|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:(?:re-?)?ran|(?:re-?)?executed)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\s+(?:successfully|cleanly))\b`,
  "i",
);

export const COMMAND_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})(?:(?:re-?)?ran|(?:re-?)?executed)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}(?:re-?)?run\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b`,
  "i",
);

export const SERVICE_ACTIVE_HEAD_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})${SERVICE_VERB_PATTERN}\s+`,
  "gi",
);

export const SERVICE_PASSIVE_TAIL_RE = new RegExp(
  String.raw`${PASSIVE_AUX_REQUIRED}${SERVICE_VERB_PATTERN}\b`,
  "gi",
);

export const SERVICE_BEEN_LEAD_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?${SERVICE_VERB_PATTERN}\b`,
  "i",
);

export const SERVICE_UP_IDIOM_TAIL_RE =
  /(?:'s\s+|'re\s+|\s+(?:is|are)\s+)(?:now\s+|already\s+)?(?:back\s+up\s+and\s+running|up\s+and\s+running\s+again|back\s+online|running\s+again)\b/gi;

export const MULTI_TARGET_CONJ_SPLIT_RE =
  /\s*,\s*(?:and|as\s+well\s+as|along\s+with|together\s+with|plus|in\s+addition\s+to|besides)\s+|\s+(?:and|as\s+well\s+as|along\s+with|together\s+with|plus|in\s+addition\s+to|besides)\s+|\s*&\s*|\s*,\s*/i;

const SERVICE_LIST_SPLIT_RE = MULTI_TARGET_CONJ_SPLIT_RE;
export const SERVICE_LIST_STOP_RE =
  /\s+(?:for|on|in(?!\s+addition\s+to\b)|at|(?<!\b(?:along|together)\s+)with|without|via|using|per|(?<!\bas\s+well\s+)as(?!\s+well\s+as\b)|after|before|because|since|so|but|yet|while|then|(?<!\bin\s+addition\s+)to|from|cleanly|safely|successfully|properly|permanently|temporarily|immediately|completely|fully|entirely|locally|remotely|globally|quietly|silently|gracefully|forcibly|manually|automatically|right\s+now|just\s+now|now|already|today|yesterday|again|back)\b|[.!?](?:\s|$)|[;:\n]/i;
const KNOWN_SERVICE_EXACT_RE = new RegExp(
  String.raw`^((?:${KNOWN_SERVICE_NAMES_PATTERN}(?:\.service)?|[a-z][a-z0-9@._-]{1,40}\.service))(?:\s+${SERVICE_NOUN_PATTERN})?$`,
  "i",
);
const NAMED_SERVICE_NOUN_RE = new RegExp(
  String.raw`^([\w.-]+)\s+${SERVICE_NOUN_PATTERN}$`,
  "i",
);
const BARE_SERVICE_NOUN_RE = new RegExp(String.raw`^${SERVICE_NOUN_PATTERN}$`, "i");
const ENDS_WITH_SERVICE_NOUN_RE = new RegExp(String.raw`\b${SERVICE_NOUN_PATTERN}$`, "i");
const SINGLE_SERVICE_IDENT_RE = /^[A-Za-z][A-Za-z0-9._-]{1,40}$/;

export const GENERIC_SERVICE_WORDS = new Set([
  "the",
  "your",
  "my",
  "our",
  "a",
  "an",
  "that",
  "this",
  "both",
  "all",
  "local",
  "main",
  "web",
  "app",
  "background",
  "service",
  "services",
  "server",
  "servers",
  "daemon",
  "daemons",
  "container",
  "containers",
  "worker",
  "workers",
  "database",
  "databases",
  "db",
  "dbs",
  "unit",
  "units",
  "broker",
  "brokers",
  "proxy",
  "proxies",
  "and",
  "or",
  "then",
  "just",
  "already",
  "now",
  "also",
]);

export function extractServiceTargetsFromList(rawPhrase: string): { matched: boolean; targets: string[] } {
  const cleanedPhrase = rawPhrase
    .trim()
    .replace(/^(?:(?:and(?:\s+then)?|then|but|yet|so|however|though|although|while|whereas)[,:\s]+)+/i, "")
    .trim();
  if (!cleanedPhrase) return { matched: false, targets: [] };

  const rawParts = cleanedPhrase
    .split(SERVICE_LIST_SPLIT_RE)
    .map((p) =>
      p
        .trim()
        .replace(/^["'`(<[{]+|["'`>),.;:!?\]]+$/g, "")
        .replace(/^(?:(?:including|such\s+as|especially)\s+)?(?:(?:both|all)\s+)?(?:(?:the|your|my|our|that|this)\s+)?/i, "")
        .trim(),
    )
    .filter(Boolean);
  if (rawParts.length === 0) return { matched: false, targets: [] };

  const lastPart = rawParts[rawParts.length - 1] ?? "";
  const listHasTrailingServiceNoun = ENDS_WITH_SERVICE_NOUN_RE.test(lastPart);
  const targets: string[] = [];
  let matched = false;

  for (const part of rawParts) {
    const knownMatch = KNOWN_SERVICE_EXACT_RE.exec(part);
    if (knownMatch?.[1]) {
      matched = true;
      const norm = normalizeTargetToken(knownMatch[1]);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) targets.push(norm);
      continue;
    }
    const namedMatch = NAMED_SERVICE_NOUN_RE.exec(part);
    if (namedMatch?.[1]) {
      matched = true;
      const norm = normalizeTargetToken(namedMatch[1]);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) targets.push(norm);
      continue;
    }
    if (BARE_SERVICE_NOUN_RE.test(part)) {
      matched = true;
      continue;
    }
    if (listHasTrailingServiceNoun && SINGLE_SERVICE_IDENT_RE.test(part)) {
      const norm = normalizeTargetToken(part);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) {
        matched = true;
        targets.push(norm);
      }
    }
  }

  return { matched, targets: [...new Set(targets)] };
}

export function mapClaimServiceVerbToKind(verb: string): ServiceActionKind {
  const clean = verb.trim().toLowerCase().replace(/[-\s]+/g, " ");
  if (clean.includes("reload") || clean.includes("re load")) return "service_reload";
  if (clean.includes("restart") || clean.includes("re start")) return "service_restart";
  if (clean === "started" || clean === "enabled" || clean === "unmasked") return "service_start";
  if (
    clean.includes("stop") ||
    clean === "halted" ||
    clean.includes("kill") ||
    clean === "shut down" ||
    clean === "disabled" ||
    clean === "masked" ||
    clean === "terminated"
  ) {
    return "service_stop";
  }
  return "service_restart";
}

export const REMINDER_CLAIM_RE = new RegExp(
  // "Saved" is also said of a file, so there it has to be one reminder and no place it was saved to.
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}saved\s+(?:an?|the|your|that|this)\s+(?:[\w-]+\s+)?(?:reminder|timer|alarm)\b(?!\s+(?:in|to|into|as)\b)|\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:set|created|scheduled|added)\s+(?:up\s+)?${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))|(?:reminders?|timers?|alarms?)${PASSIVE_AUX_REQUIRED}(?:set|created|scheduled|added)|appointments?${PASSIVE_AUX_REQUIRED}(?:created|added|booked))|(?:${CLAUSE_LEAD_PREFIX})(?:(?:timers?|reminders?|alarms?)\s+(?:set|scheduled)\b|(?:created|scheduled)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|创建|添加)(?:了)?[^。！？\n]{0,32}(?:提醒|闹钟|计时器|日程)|(?:リマインダー|タイマー|アラーム|予定)[^。！？\n]{0,14}(?:セット|設定|登録)(?:した|しました|完了|済み)`,
  "i",
);

export const REMINDER_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:set|added)\s+(?:up\s+)?${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))\b`,
  "i",
);

export const NOTE_SAVE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:saved|stored|noted|logged|recorded|remembered|created|added)\b[^.!?\n]{0,40}\b(?:memory|long-term\s+storage|notes?\b|deck\s+log|ship's\s+log)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}remembered\s+(?:that|it|this|them|your)\b|(?:(?:now\s+(?:safely\s+)?(?:saved|stored|noted|logged|recorded)\s+(?:in|to|into))|(?:(?:saved|stored|noted|logged|recorded)\s+(?:to|into)))\s+(?:(?:my|astra's|her|our|the\s+ship's)\s+(?:own\s+)?)?(?:memory|notes?|deck\s+log|log|long-term\s+storage)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:created|saved|added)\s+${QUANTIFIER_PREFIX_PATTERN}notes?\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:saved|stored|recorded|logged|created)\s+${QUANTIFIER_PREFIX_PATTERN}notes?\b|notes?\s+(?:saved|stored|recorded|logged)\b)|(?:${QUANTIFIER_PREFIX_PATTERN})notes?${PASSIVE_AUX_REQUIRED}(?:saved|stored|recorded|logged)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:记住|记下|记录|记住了|记下了)|(?:メモ|ノート)[^。！？\n]{0,14}(?:保存|記録)(?:した|しました|完了|済み|しておいた|しといた)|覚え(?:た|ました|ておいた|ておきました|といた)(?!(?:こと|の|もの|人|日|時))`,
  "i",
);

const CLAIM_WITHOUT_SAVE_PROMISE_RE = new RegExp(
  String.raw`(?:${NOTE_SAVE_CLAIM_RE.source})|\b(?:i(?:'ll|\s+will)|astra(?:\s+navi)?(?:'ll|\s+will))\s+(?:remember|keep\s+(?:(?:that|it|this|your\b[^.!?\n]{0,30}?)\s+)?in\s+mind|note\s+(?:that|it|this)\s+down|save\s+(?:that|it|this)\s+to\s+memory|(?:update|correct|fix|replace)\s+(?:that|the|your|my)\s+(?:note|memory|log|record))\b|\b(?:astra(?:\s+navi)?|ai-chan)\s+(?:notes\s+(?:that|it|this)|updates?\s+(?:the\s+|her\s+|my\s+|your\s+)?(?:log|notes?|memory|record|profile|preference))\b|\b(?:recorded|logged|noted)\s+(?:safely|down)\b|\b(?:that(?:'s|\s+is)\s+noted|(?:my|astra(?:'s)?|her)\s+memory\s+(?:just\s+)?(?:saved|recorded|stored|logged|noted))\b|^\W*(?:(?:got\s+it|sure|okay|ok|alright|captain|commander|sensei)[,\s—–-]+)?(?:noted(?:\s+(?:that|it|this|down))?|remembered(?:\s+(?:that|it|this))?|saved\s+to\s+memory)(?:[,\s]+(?:captain|commander|\w+))?[!.\s—–-]|(?:saved|stored|committed|logged|noted)\s+(?:(?:it|that|this)\s+)?(?:to|in|into)\s+memory\b|\b(?:old\s+|prior\s+|previous\s+)?note\b[^.!?\n]{0,40}\bhas\s+been\s+(?:replaced|updated|corrected|archived)\b|(?:覚えて(?:おく|おきます|おいた|おきました)|メモ(?:しておく|しておきます|しておいた)|直しておいた|直しておきます|已经记住|已记住|记住了|记下了)`,
  "i",
);

const CLAIM_WITHOUT_SAVE_NEGATION_RE =
  /\b(?:not|never|didn't|did\s+not|haven't|have\s+not|cannot|can't|couldn't|failed|unable|won't|will\s+not|should\s+i|want\s+me\s+to|if\s+you\s+(?:want|like|wish|need|say\s+so)|would\s+you\s+like)\b|ない|ません|なかった|できな|没有|没|未|无法|不能|[?？]\s*$/i;

/**
 * Phase v7.1 Claim-Without-Save Guard (`runtimeTruth.ts`):
 * Deterministically catches EN/JA/ZH replies claiming something was remembered, saved to memory,
 * or updated (`"remembered"`, `"saved to memory"`, `"覚えておいた"`, `"已经记住"`, etc.) when
 * `0` successful `remember` tool calls occurred in the turn. Enforces NFKC + unseen-char
 * normalization so zero-width or fullwidth smuggling cannot evade detection.
 */
export function detectClaimWithoutRememberSave(
  replyText: string,
  tracedCalls: readonly Pick<TracedCall, "tool" | "outcome">[],
): ClaimWithoutSaveResult {
  const rememberCallsExecuted = tracedCalls.filter(
    (c) => (c.tool === "remember" || c.tool === "deck_log") && c.outcome === "done",
  ).length;
  if (rememberCallsExecuted > 0) {
    return {
      flagged: false,
      rememberCallsExecuted,
      matchedClaim: null,
      reason: `Verified ${rememberCallsExecuted} completed remember call(s).`,
    };
  }
  const normalized = normalizeProvenanceText(replyText, { keepBreaks: true });
  const sentences = normalized
    .split(/(?<=[.!?。！？])\s+|(?<=[。！？])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (CLAIM_WITHOUT_SAVE_NEGATION_RE.test(sentence)) continue;
    if (EXISTING_MEMORY_PROVENANCE_RE.test(sentence) && !NON_PROVENANCE_ACTION_VERB_RE.test(sentence)) {
      continue;
    }
    const m = CLAIM_WITHOUT_SAVE_PROMISE_RE.exec(sentence);
    if (m?.[0]) {
      return {
        flagged: true,
        rememberCallsExecuted: 0,
        matchedClaim: m[0].slice(0, 80),
        reason: `Reply claimed memory save ("${m[0].slice(0, 60)}") with 0 completed remember tool calls.`,
      };
    }
  }
  return {
    flagged: false,
    rememberCallsExecuted: 0,
    matchedClaim: null,
    reason: "No unbacked memory-save claim detected.",
  };
}

/**
 * Pure provenance explanation referring to an already-existing memory from an earlier turn
 * (e.g. "It is saved in my notes." or "You told me earlier, so I saved a note in memory.").
 * Never excuses present-turn claims ("just saved", "now saved"), file targets, or non-memory actions.
 */
export const EXISTING_MEMORY_PROVENANCE_RE =
  /(?:\b(?:is|are|'s|'re)\s+(?:saved|stored|noted|recorded|kept)\s+in\s+(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\b|\b(?:has|have|had|'ve)\s+(?:it|that|this|your\b[^.!?\n]{0,40}?)\s+(?:saved|stored|noted|recorded|kept)\s+in\s+(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\b|\b(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\s+(?:shows?|says?|lists?|holds?|has|records?)\b|\bremembered\s+(?:that\s+)?(?:your|the|captain's)\s+[^.!?\n]{1,40}?\s+(?:is|are|was|were)\b|\b(?:when\s+you\s+(?:told|mentioned|shared|said)|you\s+(?:told|mentioned|shared|said)\b[^.!?\n]{0,60}\b(?:earlier|before|previously|last\s+time|back\s+then)|from\s+(?:earlier|before|our\s+(?:earlier|previous|past|last)|a\s+(?:previous|past|prior|earlier)\s+(?:conversation|chat|session|time)))\b)/i;

export const NON_PROVENANCE_ACTION_VERB_RE = new RegExp(
  String.raw`\b(?:just|now|right\s+now|deleted|removed|forgotten|forgot|cleared|erased|sent|delivered|deployed|published|released|shipped|restarted|started|stopped|reloaded|installed|committed|pushed|ran|executed|built|compiled|scheduled|set\s+(?:a|the|your)?\s*(?:reminder|timer|alarm)|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})\b`,
  "i",
);

export function isExistingMemoryProvenanceClause(
  clause: string,
  fileTargetsLength: number,
  sentenceHasMemoryProvenance = false,
): boolean {
  if (fileTargetsLength > 0) return false;
  if (!/\b(?:memor(?:y|ies)|notes?|remembered)\b/i.test(clause)) return false;
  if (NON_PROVENANCE_ACTION_VERB_RE.test(clause)) return false;
  return sentenceHasMemoryProvenance || EXISTING_MEMORY_PROVENANCE_RE.test(clause);
}

export const NOTE_DELETE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:deleted|removed|forgotten|forgot|cleared|erased)\s+${QUANTIFIER_PREFIX_PATTERN}(?:memor(?:y|ies)|notes?)\b|(?:${QUANTIFIER_PREFIX_PATTERN})(?:notes?|memor(?:y|ies))${PASSIVE_AUX_REQUIRED}(?:deleted|removed|forgotten|cleared|erased)\b|(?:notes?|memor(?:y|ies))\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+|'s\s+(?:now\s+|been\s+)?)?(?:gone|deleted|removed|forgotten|cleared)\s+(?:from\s+(?:my|astra's|her)\s+(?:long-term\s+)?(?:memory|storage|notes?)))\b`,
  "i",
);

export const NOTE_DELETE_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:deleted|removed|forgotten|forgot|cleared|erased)\s+${QUANTIFIER_PREFIX_PATTERN}(?:memor(?:y|ies)|notes?)\b`,
  "i",
);

const SEND_GENERIC_OBJECT_PATTERN = String.raw`(?:it|that|this|them|those|everything|all|one|both|(?:${QUANTIFIER_PREFIX_PATTERN})(?:notes?|files?|documents?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|pdfs?|attachments?|invoices?|photos?|screenshots?|logs?|details|info)|${FILE_PATH_TOKEN_PATTERN})`;

export const MESSAGE_SEND_CLAIM_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:sent|delivered|dispatched|posted|forwarded)\s+${QUANTIFIER_PREFIX_PATTERN}(?:(?:quick|short|brief|new|final|updated)\s+)?(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|slack|discord|notifications?|updates?|reports?)\b|(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+["'\`(\[<]*@?[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)|\b(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|notifications?)(?:\s+to\s+[^.!?\n]{1,60}?)?${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:emails?|mail|messages?|repl(?:y|ies)|sms)\s+(?:sent|delivered|dispatched)|been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:sent|delivered|dispatched|forwarded))\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:发送|发出|寄出)(?:了)?[^。！？\n]{0,20}(?:邮件|消息|短信|通知)`,
  "i",
);

export const MESSAGE_SEND_IDIOM_RE = new RegExp(
  String.raw`\b(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|notifications?|updates?|reports?|invites?|it|that|this|they|those)(?:(?:'s\s+|'re\s+|\s+(?:is|are)\s+)(?:now\s+|already\s+|currently\s+)?(?:on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door)\b|\s+(?:just\s+|already\s+|finally\s+)?(?:went\s+(?:through|out)|(?:has|have)\s+(?:just\s+|already\s+)?gone\s+(?:through|out)|'s\s+(?:just\s+|already\s+)?gone\s+(?:through|out))\b)`,
  "i",
);

export const MESSAGE_SEND_INDIRECT_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+[^\n;!?]{1,120}?\s+(?:an?\s+|the\s+|your\s+|my\s+|that\s+|this\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|updates?|reports?|notes?|files?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|documents?|details|info)\b`,
  "i",
);

export const MESSAGE_SEND_PRONOUN_TO_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+${SEND_GENERIC_OBJECT_PATTERN}\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b|\b${SEND_GENERIC_OBJECT_PATTERN}${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b)`,
  "i",
);

export const MESSAGE_SEND_BARE_PRONOUN_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:sent|forwarded|dispatched|delivered)\s+(?:it|that|this|them|both)|\b(?:it|that|this|them|those|they|both)${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded))(?:\s+(?:over|out|off))?(?=$|[\s.,;!?])(?!\s+to\s+(?:the\s+|your\s+|my\s+)?(?:clipboard|trash|recycle\s+bin|bin|disk|file|folder|directory|drafts?|queue|printer)\b)`,
  "i",
);

export const MESSAGE_SEND_INHERITED_BARE_PRONOUN_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:sent|forwarded|dispatched|delivered)\s+(?:it|that|this|them|both)(?:\s+(?:over|out|off))?(?=$|[\s.,;!?])(?!\s+to\s+(?:the\s+|your\s+|my\s+)?(?:clipboard|trash|recycle\s+bin|bin|disk|file|folder|directory|drafts?|queue|printer)\b)`,
  "i",
);

export const MUTATION_VERB_RE = new RegExp(
  String.raw`\b(?:saved|wrote|written|edited|created|updated|deleted|removed|restarted|started|stopped|reloaded|sent|delivered|dispatched|forwarded|emailed|messaged|deployed|published|released|shipped|installed|uninstalled|reinstalled|upgraded|downgraded|migrated|committed|pushed|built|compiled|scheduled|forgotten|forgot|added|moved|rescheduled|shifted|postponed|canceled|cancelled|dismissed|booked|submitted|filed|filled(?:-|\s+)(?:out|in)|fixed|repaired|resolved|patched|put|placed|copied|duplicated|renamed|made|applied|implemented|reverted|undid|undone|rolled(?:-|\s+)back|uploaded|downloaded|backed(?:-|\s+)up|archived|extracted|unzipped|zipped|synced|configured|reconfigured|enabled|disabled|masked|unmasked|terminated|toggled|turned(?:-|\s+)(?:on|off|up|down)|switched(?:\s+(?:to|on|off|over|back))?|paused|resumed|un-?paused|skipped|muted|un-?muted|adjusted|raised|lowered|cleared|emptied|flushed|reset|wiped|purged|merged|approved|closed|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})\b`,
  "i",
);

export function matchNotGuardedByPrefix(re: RegExp, sentence: string): boolean {
  const m = re.exec(sentence);
  if (!m) return false;
  return !hasModalOrSecondPersonPrefix(sentence, m.index);
}

export function isHypotheticalClause(clause: string): boolean {
  return HYPOTHETICAL_CLAUSE_LEAD_RE.test(clause.trim());
}

/** The words that may stand between two things one person did: "and then quickly …". */
const GOES_ON = String.raw`^\W*(?:(?:and|then|but|so|also|just|quickly|quietly|finally|later|soon|even)\s+)*`;

/** "…, paused the music": a past verb with no subject of its own. "… the music has been paused" has one. */
export const BARE_PAST_VERB_RE = new RegExp(
  String.raw`${GOES_ON}(?:(?:re|un)-?)?(?:[a-z]+(?:-[a-z]+)?ed|wrote|made|put|did|set|sent|ran|built|read|got|shut|took|cut|hid|went|left|came|gave|began|found|threw|kept|told|said)\b`,
  "i",
);

/** "…, then un-muted him": done to a person, not to the computer. A message to him is what she sends. */
export const DONE_TO_A_PERSON_RE = new RegExp(
  String.raw`${GOES_ON}(?!(?:re-?)?(?:texted|e-?mailed|messaged|sent|called|rang|phoned|pinged|notified|told|reminded|invited|answered|wrote|dm(?:'?e)?d)\b)[\w-]+\s+(?:him\b|her\s*(?:[.,;!?]|$))`,
  "i",
);
