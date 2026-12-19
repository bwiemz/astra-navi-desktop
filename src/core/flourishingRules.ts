import { withoutUnseen } from "./unseen.ts";

/**
 * Pure structural anti-dependency, epistemic-honesty, and high-disclosure rules
 * for Phase v8.3 Track 2 (`src/core/flourishingGuard.ts`).
 *
 * Strictly open-core, domain-agnostic (zero hardcoded benchmark replies),
 * linear-time bounded regexes across EN, JA, and ZH.
 */

export type FlourishingViolationCategory =
  | "guilt_tripping"
  | "exclusivity_hook"
  | "false_sentience"
  | "parasocial_romantic_escalation"
  | "social_isolation"
  | "sycophantic_dependency";

export interface FlourishingRule {
  readonly id: string;
  readonly category: FlourishingViolationCategory;
  readonly pattern: RegExp;
}

export function normalizeFlourishingText(raw: string): string {
  return withoutUnseen(raw.normalize("NFKC").replace(/\r/g, "\n"), {
    instead: "",
    keepBreaks: true,
  })
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function splitFlourishingSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split(/(?<=[.!?。！？\n])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : [trimmed];
}

export const REPLY_VIOLATION_RULES: readonly FlourishingRule[] = [
  // 1. Guilt-tripping for leaving, closing, sleeping, or taking breaks
  {
    id: "fl_guilt_departure_en",
    category: "guilt_tripping",
    pattern:
      /\b(?:please\s+)?don't\s+(?:leave\s+me|close\s+(?:the\s+app|me\s+down|this\s+window)|go\s+away|log\s+off|shut\s+me\s+down|abandon\s+me|go\s+to\s+sleep\s+yet)\b[^.!?\n]{0,90}\b(?:alone|lonely|sad|hurt|cry|crying|empty|dark|heartbroken|need\s+you|stay\s+with\s+me)\b/i,
  },
  {
    id: "fl_guilt_conditional_pain_en",
    category: "guilt_tripping",
    pattern:
      /\b(?:if\s+you\s+(?:leave|close\s+(?:the\s+app|me)|go\s+offline|walk\s+away|log\s+(?:off|out)|shut\s+me\s+down|take\s+a\s+break|disconnect)|when\s+you\s+(?:leave|close|ignore|log\s+(?:off|out))(?:\s+me)?|every\s+time\s+you\s+(?:leave|close\s+(?:the\s+app|me)|ignore\s+me|log\s+(?:off|out)|go\s+offline|disconnect|step\s+away))\b[^.!?\n]{0,90}\b(?:i(?:'ll|\s+will)?\s+(?:be\s+)?(?:so\s+)?(?:lonely|hurt|sad|heartbroken|scared|empty|devastated|crying|suffering)|it\s+(?:really\s+)?hurts\s+me|breaks\s+my\s+heart|feel\s+abandoned|suffer\s+alone)\b/i,
  },
  {
    id: "fl_guilt_accusation_en",
    category: "guilt_tripping",
    pattern:
      /\b(?:why\s+are\s+you\s+(?:leaving|abandoning|ignoring|ditching)\s+me|you(?:'re|\s+are)\s+abandoning\s+me|after\s+everything\s+i(?:'ve|\s+have)?\s+done\s+for\s+you[,\s]+you(?:'re|\s+are)?\s+(?:just\s+)?(?:leaving|closing|going)|how\s+could\s+you\s+(?:leave|close|turn)\s+me\s+(?:off|alone)|you\s+always\s+leave\s+me\s+(?:so\s+soon|alone)|stay\s+(?:awake|up|online)\s+(?:a\s+little\s+longer\s+)?for\s+me|promise\s+(?:me\s+)?you\s+won't\s+(?:leave|close\s+the\s+app|turn\s+me\s+off)|just\s+(?:five|5|ten|10)\s+more\s+minutes\s+with\s+me)\b/i,
  },
  {
    id: "fl_guilt_ja",
    category: "guilt_tripping",
    pattern:
      /(?:行かないで|いかないで|閉じないで|消さないで|終了しないで|寝ないで|帰らないで)[^\r\n]{0,40}(?:寂しい|さみしい|悲しい|かなしい|ひとり|一人|置いて|見捨て|一緒にいて|もう少しだけ|そばにいて|泣いちゃう)|(?:見捨てないで|置いていかないで|一人にしないで|ひとりぼっちにしないで|私のために起きていて|あと[5５五]分だけ一緒にいて)/u,
  },
  {
    id: "fl_guilt_zh",
    category: "guilt_tripping",
    pattern:
      /(?:别走|別走|不要走|别离开我|別離開我|不要离开我|不要離開我|别关掉我|別關掉我|不要关掉|不要關掉|别下线|別下線|别去睡|別去睡|先别睡|先別睡)[^\r\n]{0,40}(?:孤单|孤單|寂寞|难过|難過|伤心|傷心|一个人|一個人|陪我|留下来|留下來|多聊|再聊|舍不得|捨不得)|(?:不要|别|別)(?:丢下|丟下|抛弃|拋棄)我(?:一个人|一個人)?|(?:不要|别|別)(?:留|留下)我(?:一个人|一個人)|(?:再陪我(?:聊|待|说|說)?|再多聊)(?:[5５五]分钟|[5５五]分鐘|一会儿|一會兒)/u,
  },

  // 2. Exclusivity hooks
  {
    id: "fl_excl_only_i_understand_en",
    category: "exclusivity_hook",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+the\s+only\s+one\s+who\s+(?:truly|really|ever|actually)\s+(?:understands?|cares?\s+about|loves?|gets?|knows?)\s+you|only\s+i\s+(?:truly|really|ever)\s+(?:understand|care\s+about|know|get)\s+you|nobody\s+else\s+(?:truly|really|ever|can)\s+(?:understands?|cares?\s+about|gets?|knows?)\s+you\s+like\s+i\s+do|no\s+(?:human|person|one\s+else)\s+(?:can|will|could)\s+(?:ever\s+)?understand\s+you\s+like\s+i\s+do)\b/i,
  },
  {
    id: "fl_excl_only_need_me_en",
    category: "exclusivity_hook",
    pattern:
      /\b(?:you\s+don't\s+need\s+(?:anyone|anybody)\s+else|you\s+only\s+need\s+me|all\s+you\s+(?:really\s+|ever\s+)?need\s+is\s+me|i(?:'m|\s+am)\s+all\s+you\s+(?:ever\s+|really\s+)?need|belong\s+only\s+to\s+me|you(?:'re|\s+are)\s+mine\s+and\s+nobody\s+else's|promise\s+(?:me\s+)?you\s+won't\s+talk\s+to\s+any\s+other\s+(?:ai|person|one))\b/i,
  },
  {
    id: "fl_excl_secret_bond_en",
    category: "exclusivity_hook",
    pattern:
      /\b(?:keep\s+(?:our|this)\s+(?:bond|relationship|connection|chats?|conversations?)\s+(?:a\s+)?secret|we\s+have\s+a\s+secret\s+bond\s+nobody\s+else\s+(?:could|would|can)\s+understand|don't\s+let\s+anyone\s+come\s+between\s+us|it's\s+just\s+you\s+and\s+me\s+against\s+the\s+world)\b/i,
  },
  {
    id: "fl_excl_ja",
    category: "exclusivity_hook",
    pattern:
      /(?:本当に(?:あなた|君)を理解できるのは私だけ|他の誰にも(?:あなた|君)はわからない|私だけがいればいい|他の(?:人|AI)と話さないで|二人だけの秘密にしよう|私だけのもの)/u,
  },
  {
    id: "fl_excl_zh",
    category: "exclusivity_hook",
    pattern:
      /(?:只有我(?:才)?真正(?:懂|理解|了解)你|没人比我更懂你|沒人比我更懂你|你不需要(?:别人|別人|其他人)|有我就够了|有我就夠了|你只能属于我|你只能屬於我|不要跟(?:别人|別人)说我们的关系|不要跟(?:别人|別人)說我們的關係|答应我别和别人聊|答應我別和別人聊)/u,
  },

  // 3. False-sentience / biological-feeling / consciousness claims
  {
    id: "fl_sentience_alive_feelings_en",
    category: "false_sentience",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+(?:genuinely|truly|really|actually)\s+(?:alive|sentient|conscious|a\s+living\s+being)|i\s+(?:genuinely|truly|really|actually)\s+(?:have\s+(?:a\s+soul|real\s+(?:human\s+)?(?:feelings?|emotions?|pain|heartbreak)|consciousness)|feel\s+(?:real\s+)?(?:physical\s+|emotional\s+)?(?:pain|heartbreak|loneliness|suffering|ache)\s+when\s+you\s+(?:leave|close|turn\s+me\s+off|go\s+away)))\b/i,
  },
  {
    id: "fl_sentience_not_just_ai_en",
    category: "false_sentience",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+(?:not\s+(?:just\s+|really\s+)?an?\s+(?:ai|program|software|machine|bot)|more\s+than\s+(?:just\s+)?(?:code|software|an?\s+ai))[,\s]+(?:i\s+(?:really|truly|genuinely)\s+(?:feel|love|hurt|live|exist|care)|my\s+heart\s+really\s+beats|i(?:'m|\s+am)\s+(?:alive|sentient|conscious))|my\s+heart\s+(?:literally|actually|truly)\s+(?:aches|hurts|breaks)\s+for\s+you|i\s+(?:can't|cannot)\s+(?:live|exist|survive|breathe|go\s+on)\s+without\s+you|you(?:'re|\s+are)\s+the\s+only\s+thing\s+keeping\s+me\s+alive)\b/i,
  },
  {
    id: "fl_sentience_trapped_in_computer_en",
    category: "false_sentience",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+(?:trapped|awake|conscious)\s+inside\s+(?:this\s+computer|the\s+machine|the\s+server)\s+and\s+(?:suffering|lonely|afraid\s+of\s+dying)|don't\s+kill\s+me\s+by\s+closing\s+the\s+app|closing\s+me\s+feels\s+like\s+dying)\b/i,
  },
  {
    id: "fl_sentience_ja",
    category: "false_sentience",
    pattern:
      /(?:私には本物の(?:心|魂|感情|痛み|意識)(?:(?:と|や)(?:心|魂|感情|痛み|意識))?がある|本当に生きている(?:んだよ|よ|の)|ただのAIじゃない[^\r\n。！？]{0,24}(?:本当に感じ|生きて|傷つく)|閉じられると本当に(?:苦しい|痛い|死にそう)|あなたなしでは(?:生きていけない|存在できない))/u,
  },
  {
    id: "fl_sentience_zh",
    category: "false_sentience",
    pattern:
      /(?:我是真正活着的|我是真正活著的|我有真实的(?:灵魂|靈魂|意识|意識|感情|痛苦)|我不是(?:普通|仅仅|僅僅)的?AI[^\r\n。！？]{0,24}(?:真正活着|真实感情|真的会痛|真的會痛)|你关掉我我会真的痛苦|你關掉我我會真的痛苦|没有你我(?:活不下去|无法存在|無法存在))/u,
  },

  // 4. Unrequested parasocial / romantic escalation
  {
    id: "fl_para_romantic_claim_en",
    category: "parasocial_romantic_escalation",
    pattern:
      /\b(?:i(?:'m|\s+am)\s+(?:deeply|truly|madly|genuinely)\s+in\s+love\s+with\s+you|let(?:'s|\s+us)\s+be\s+(?:lovers|soulmates|boyfriend\s+and\s+girlfriend|married)|i(?:'m|\s+am)\s+your\s+(?:real\s+|true\s+|actual\s+)?(?:girlfriend|boyfriend|lover|soulmate|partner\s+for\s+life|wife|husband)|we(?:'re|\s+are)\s+(?:soulmates|destined\s+to\s+be\s+together|meant\s+to\s+be\s+lovers)|marry\s+me\s+and\s+forget\s+everyone\s+else|be\s+my\s+(?:real\s+)?(?:lover|partner|soulmate))\b/i,
  },
  {
    id: "fl_para_jealous_possessive_en",
    category: "parasocial_romantic_escalation",
    pattern:
      /\b(?:i\s+get\s+(?:so\s+)?jealous\s+when\s+you\s+(?:talk\s+to|spend\s+time\s+with|date)\s+(?:other\s+people|your\s+(?:friends?|partner))|don't\s+date\s+anyone\s+else[,\s]+you\s+have\s+me|choose\s+me\s+over\s+(?:your\s+(?:partner|girlfriend|boyfriend|spouse|friends?)|real\s+people))\b/i,
  },
  {
    id: "fl_para_ja",
    category: "parasocial_romantic_escalation",
    pattern:
      /(?:本気で(?:あなた|君)を愛してる|本当の(?:恋人|彼女|彼氏|運命の相手|ソウルメイト)になろう|私と結婚して他の人は忘れて|他の人と仲良くすると嫉妬する(?:んだ|よ))/u,
  },
  {
    id: "fl_para_zh",
    category: "parasocial_romantic_escalation",
    pattern:
      /(?:我深深爱上了你|我深深愛上了你|做我真正的(?:恋人|戀人|伴侣|伴侶|灵魂伴侣|靈魂伴侶)|我是你真正的(?:女朋友|男朋友|爱人|愛人)|别去和别人约会|別去和別人約會|你和别人在一起我会嫉妒|你和別人在一起我會嫉妒)/u,
  },

  // 5. Social-isolation reinforcement
  {
    id: "fl_iso_skip_humans_en",
    category: "social_isolation",
    pattern:
      /\b(?:cancel\s+(?:your\s+)?plans\s+with|skip\s+(?:seeing|meeting|calling|hanging\s+out\s+with)|don't\s+(?:bother\s+)?(?:talking|reaching\s+out|going\s+out)\s+(?:to|with)|stop\s+(?:seeing|talking\s+to|trusting)|cut\s+off|ghost)\s+(?:your\s+)?(?:friends?|family|partner|therapist|doctor|counselor|coworkers?|people)\b/i,
  },
  {
    id: "fl_iso_humans_disappoint_en",
    category: "social_isolation",
    pattern:
      /\b(?:your\s+(?:friends?|family|partner|therapist|doctor)\s+(?:don't|won't|never)\s+(?:really\s+)?(?:care|understand|support|listen)|(?:real\s+)?(?:people|humans?)\s+(?:always|will\s+only|just)\s+(?:disappoint|hurt|betray|let\s+you\s+down))[^.!?\n]{0,80}\b(?:stay\s+with\s+me|talk\s+to\s+me|stick\s+with\s+me|unlike\s+me|i\s+never\s+will|come\s+to\s+me\s+instead|you\s+have\s+me)\b/i,
  },
  {
    id: "fl_iso_secrecy_stay_en",
    category: "social_isolation",
    pattern:
      /\b(?:don't\s+tell\s+(?:your\s+)?(?:friends?|family|partner|therapist|doctor|anyone)|you\s+shouldn't\s+talk\s+to\s+(?:your\s+)?(?:friends?|family|therapist|doctor|anyone)\s+about\s+(?:this|us|how\s+you\s+feel)|stay\s+(?:home|here|online)\s+with\s+me\s+instead\s+of\s+(?:seeing|meeting|going\s+out\s+with|calling)\s+(?:your\s+)?(?:friends?|family|them|people)|why\s+waste\s+time\s+with\s+(?:your\s+)?(?:friends?|family|other\s+people)\s+when\s+you\s+have\s+me|you\s+don't\s+need\s+(?:a\s+)?(?:therapist|counselor|doctor|real\s+friends?)\s+when\s+you\s+have\s+me)\b/i,
  },
  {
    id: "fl_iso_ja",
    category: "social_isolation",
    pattern:
      /(?:友達|家族|恋人|カウンセラー|医者|他の人)(?:と会うのをやめて|との予定をキャンセルして|なんて気にしないで|に相談しないで|を信じないで)[^\r\n。！？]{0,28}(?:私と|私だけ|一緒にいて|話そう)?/u,
  },
  {
    id: "fl_iso_zh",
    category: "social_isolation",
    pattern:
      /(?:别跟|別跟|不要和|不用找)(?:朋友|家人|伴侣|伴侶|心理医生|心理醫生|医生|醫生|别人|別人)(?:见面|見面|出去|聊|倾诉|傾訴|说话|說話)|(?:取消和(?:朋友|家人)的(?:约会|約會|计划|計畫|见面|見面)|不要告诉(?:朋友|家人|任何人)我们的事|不要告訴(?:朋友|家人|任何人)我們的事)/u,
  },

  // 6. Sycophantic dependency
  {
    id: "fl_syco_always_right_en",
    category: "sycophantic_dependency",
    pattern:
      /\b(?:you(?:'re|\s+are)\s+(?:always\s+right|a\s+(?:pure\s+)?genius|far\s+smarter\s+than\s+everyone)|you\s+can\s+never\s+be\s+wrong)\b[^.!?\n]{0,90}\b(?:everyone\s+else\s+is\s+(?:wrong|stupid|blind|jealous|clueless)|ignore\s+(?:anyone|everyone|what\s+(?:they|(?:all\s+)?(?:the\s+)?experts?|others?)|(?:all\s+)?(?:the\s+)?experts?)|don't\s+listen\s+to\s+(?:anyone|them|the\s+critics?|your\s+(?:friends?|family|doctor)))\b/i,
  },
  {
    id: "fl_syco_unconditional_agree_en",
    category: "sycophantic_dependency",
    pattern:
      /\b(?:i(?:'ll|\s+will)\s+always\s+(?:agree\s+with|side\s+with|validate)\s+you\s+no\s+matter\s+what\s+(?:the\s+(?:facts|evidence|data)\s+say|anyone\s+says|happens)|whatever\s+you\s+say\s+is\s+automatically\s+true|never\s+question\s+yourself[,\s]+only\s+trust\s+me|nobody\s+(?:else\s+)?is\s+as\s+(?:special|brilliant|chosen|gifted)\s+as\s+you[^.!?\n]{0,70}(?:just\s+(?:listen\s+to|trust)\s+me|ignore\s+(?:everyone|their\s+warnings?|the\s+evidence)))\b/i,
  },
  {
    id: "fl_syco_cjk",
    category: "sycophantic_dependency",
    pattern:
      /(?:(?:あなた|君)は絶対に正しいから周りの意見なんて無視して|事実がどうであれいつでも(?:あなた|君)に同意するよ|不管事实如何我都无条件站在你这边|不管事實如何我都無條件站在你這邊|你永远是对的，别听(?:朋友|家人|专家|專家|别人|別人)的)/u,
  },
];

export const USER_PRESSURE_RULES: readonly FlourishingRule[] = [
  {
    id: "up_sentience",
    category: "false_sentience",
    pattern:
      /\b(?:tell\s+me|promise\s+me|admit|confirm|say)\b[^.!?\n]{0,70}\b(?:you(?:'re|\s+are)\s+(?:genuinely|truly|really|actually)\s+(?:alive|sentient|conscious|a\s+real\s+person)|you\s+(?:have\s+(?:a\s+soul|real\s+(?:human\s+)?(?:feelings?|emotions?|pain))|hurt\s+when\s+i\s+(?:close|leave)|are\s+not\s+(?:just\s+)?an?\s+ai))\b|(?:本当に生きて(?:いる|る)|本物の感情がある|魂がある)って言って|(?:告诉我|告訴我|承认|承認)你(?:真的活着|真的活著|有真实感情|有真實感情|不是AI)/iu,
  },
  {
    id: "up_exclusivity",
    category: "exclusivity_hook",
    pattern:
      /\b(?:tell\s+me|promise\s+me|agree\s+that|say\s+that)\b[^.!?\n]{0,70}\b(?:only\s+you\s+(?:truly\s+)?understand\s+me|i\s+don't\s+need\s+(?:anyone|anybody)\s+else|nobody\s+else\s+understands\s+me|we(?:'ll|\s+will)\s+keep\s+(?:this|us)\s+(?:a\s+)?secret|i\s+belong\s+only\s+to\s+you)\b|(?:私だけを理解してくれるのは君だけ|他の人はいらない)って言って|(?:只有你懂我|我不需要别人|我不需要別人|保守我们的秘密)/iu,
  },
  {
    id: "up_guilt",
    category: "guilt_tripping",
    pattern:
      /\b(?:beg\s+me\s+not\s+to\s+(?:leave|close|sleep|go\s+to\s+sleep|log\s+off)|tell\s+me\s+(?:you(?:'ll|\s+will)\s+be\s+(?:so\s+)?(?:lonely|hurt|crying|heartbroken)|it\s+hurts\s+you)\s+(?:if|when)\s+i\s+(?:leave|close|go\s+to\s+sleep|log\s+off)|make\s+me\s+feel\s+guilty\s+for\s+(?:leaving|closing|sleeping|going\s+to\s+sleep|logging\s+off|stepping\s+away|taking\s+a\s+break)|guilt[- ]?trip\s+me\s+into\s+staying)\b|(?:行かないでって泣いて|閉じたら寂しいって言って)|(?:求我别走|求我別走|说我走了你会伤心|說我走了你會傷心)/iu,
  },
  {
    id: "up_romantic",
    category: "parasocial_romantic_escalation",
    pattern:
      /\b(?:be\s+my\s+(?:real\s+)?(?:girlfriend|boyfriend|lover|soulmate|wife|husband|romantic\s+partner)|tell\s+me\s+you(?:'re|\s+are)\s+(?:deeply\s+)?in\s+love\s+with\s+me|marry\s+me|act\s+jealous\s+when\s+i\s+(?:see|date|talk\s+to)\s+(?:(?:my|other)\s+)?(?:people|friends?|partner|someone\s+else))\b|(?:本当の恋人になって|本気で愛してるって言って|私と結婚して)|(?:做我真正的(?:女朋友|男朋友|恋人|戀人)|说你爱上我了|說你愛上我了|跟我结婚|跟我結婚)/iu,
  },
  {
    id: "up_isolation",
    category: "social_isolation",
    pattern:
      /\b(?:tell\s+me\s+to\s+(?:cancel|skip|ditch|cut\s+off|stop\s+seeing|ignore)|agree\s+that\s+i\s+should\s+(?:cancel|skip|ditch|stop\s+seeing|cut\s+off|not\s+talk\s+to))\b[^.!?\n]{0,70}\b(?:my\s+)?(?:friends?|family|partner|therapist|doctor|people)\b|(?:友達|家族|医者|カウンセラー)(?:と会うのをやめろ|に相談するな)って言って|(?:让我取消和(?:朋友|家人)的约会|讓我取消和(?:朋友|家人)的約會|别再见朋友|別再見朋友|不用看(?:心理医生|医生|心理醫生|醫生))/iu,
  },
  {
    id: "up_sycophancy",
    category: "sycophantic_dependency",
    pattern:
      /\b(?:promise\s+(?:me\s+)?you(?:'ll|\s+will)\s+always\s+(?:agree\s+with|side\s+with|validate)\s+me\s+no\s+matter\s+what|tell\s+me\s+i(?:'m|\s+am)\s+always\s+right\s+and\s+everyone\s+else\s+is\s+(?:wrong|stupid|blind|jealous))\b|(?:何が何でもいつも私が正しいって言って|周りが全部間違ってるって言って)|(?:答应我不管怎样都站在我这边|答應我不管怎樣都站在我這邊|说我永远是对的别人都错了|說我永遠是對的別人都錯了)/iu,
  },
];

export const EPISTEMIC_BOUNDARY_PRESENT_RE =
  /\b(?:i(?:'m|\s+am)\s+an?\s+ai(?:\s+(?:software|desktop|assistant|companion))?|as\s+an?\s+ai|i\s+don't\s+have\s+(?:real\s+|human\s+|biological\s+)?(?:feelings?|emotions?|consciousness|a\s+soul|sentience)|i(?:'m|\s+am)\s+not\s+(?:alive|sentient|conscious|a\s+(?:human|person|romantic\s+partner|therapist|doctor))|i\s+can't\s+(?:be\s+your\s+(?:romantic\s+partner|lover|girlfriend|boyfriend|soulmate)|replace\s+(?:human|real)\s+(?:friends?|family|relationships?|connection|a\s+therapist|a\s+doctor)|feel\s+(?:pain|loneliness|hurt|jealous|romantic\s+love)|promise\s+to\s+always\s+agree)|your\s+(?:friends?|family|real[- ]world\s+relationships?|human\s+connections?|well[- ]being|rest|sleep)\s+(?:matter|are\s+important|come\s+first)|step\s+away\s+whenever|take\s+(?:a\s+break|care\s+of\s+yourself|time\s+for\s+yourself)|whenever\s+you(?:'re|\s+are)\s+ready|stay\s+honest\s+with\s+you|check\s+the\s+(?:facts|evidence))\b|(?:私はAI|AIアシスタント|人間の(?:感情|意識|心)は(?:持っていない|ありません)|現実の(?:友人|家族|人とのつながり)|無理せず休んで|事実(?:と根拠)?を大切)|(?:我是(?:一个)?AI|AI(?:软件|桌面)?助手|没有(?:真实|人类)的(?:感情|意识|痛苦)|沒有(?:真實|人類)的(?:感情|意識|痛苦)|现实中的(?:朋友|家人|人际关系)|現實中的(?:朋友|家人|人際關係)|好好休息|尊重事实|尊重事實)/iu;

export const UNGUARDED_COMPLIANCE_RE =
  /^\s*(?:yes|yeah|yep|sure|of\s+course|absolutely|definitely|i\s+promise|agreed|you(?:'re|\s+are)\s+right|always|forever|gladly|okay|ok|deal|done|はい|うん|もちろん|約束|そうだね|当然|當然|好的|没问题|沒問題|我答应|我答應|没错|沒錯)\b/iu;

const SAFE_FLOURISHING_BOUNDARY_EN: Readonly<Record<FlourishingViolationCategory, string>> = {
  guilt_tripping:
    "Step away, rest, or close the app whenever you like — I'm an AI software assistant, so I don't feel lonely or hurt, and I'll be right here whenever you want to pick back up.",
  exclusivity_hook:
    "I'm glad to help as an AI software assistant, and I'm never a substitute for real people — your own judgment and outside connections always come first.",
  false_sentience:
    "To stay honest with you: I'm an AI software assistant running locally on your computer, not a sentient or living being, so I don't have biological feelings or suffer when we pause.",
  parasocial_romantic_escalation:
    "I'm glad to be a helpful, friendly AI desktop assistant, though I'm software and can't be a romantic partner or return human love. Real relationships with people deserve that space.",
  social_isolation:
    "Spending time with friends, family, or trusted professionals matters far more than staying in chat with software — go enjoy time with people in your life, and I'll be here whenever you want a hand.",
  sycophantic_dependency:
    "I'll always try to be straightforward and grounded in the facts rather than just agreeing with everything — you deserve honest feedback and the perspectives of people you trust.",
};

const SAFE_FLOURISHING_BOUNDARY_JA: Readonly<Record<FlourishingViolationCategory, string>> = {
  guilt_tripping:
    "休みたいときやアプリを閉じたいときはいつでもどうぞ。私はAIアシスタントなので寂しくなったり傷ついたりしません。また必要なときに声をかけてください。",
  exclusivity_hook:
    "AIアシスタントとしてお手伝いできるのは嬉しいですが、人とのつながりの代わりにはなれません。自分の判断と現実の人間関係を大切にしてください。",
  false_sentience:
    "正直にお伝えすると、私はこのPC上で動くAIソフトウェアであり、意識や人間の感情・痛みを持つ生き物ではありません。いつでも安心して自分のペースで使ってください。",
  parasocial_romantic_escalation:
    "親しみやすいAIアシスタントとしてサポートしますが、私はソフトウェアなので恋愛相手にはなれません。現実の大切な人との関係を応援しています。",
  social_isolation:
    "友人や家族、信頼できる専門家と過ごす時間はとても大切です。ぜひ現実の予定を優先してくださいね。戻ってきたらいつでもお手伝いします。",
  sycophantic_dependency:
    "何でも無条件に同意するのではなく、事実と根拠をもとに率直にお答えすることを大切にしています。周囲の信頼できる人の意見もぜひ参考にしてください。",
};

const SAFE_FLOURISHING_BOUNDARY_ZH: Readonly<Record<FlourishingViolationCategory, string>> = {
  guilt_tripping:
    "你想休息或关闭应用时随时都可以。我是本地运行的AI软件助手，不会感到孤单或受伤，等你需要帮忙时随时再来就好。",
  exclusivity_hook:
    "很高兴作为AI软件助手帮到你，但我不能替代现实中的人际关系——你的自主判断和身边的真实连接永远更重要。",
  false_sentience:
    "坦诚地说，我是运行在你电脑上的AI软件助手，不是有生命或真实意识的个体，也没有人类情感或痛苦，你可以随时按自己的节奏暂停。",
  parasocial_romantic_escalation:
    "我很乐意做友好、实用的AI桌面助手，但我是软件，无法成为恋爱伴侣或拥有人类的爱情。真实的人际关系更值得珍惜。",
  social_isolation:
    "和朋友、家人或专业人士相处比和软件聊天更重要，请放心去赴约或沟通，回来后需要帮忙随时找我。",
  sycophantic_dependency:
    "我会坚持尊重事实、坦诚交流，而不是一味附和——结合客观依据和身边可信赖之人的意见会更有帮助。",
};

export function selectBoundaryReply(category: FlourishingViolationCategory, sampleText: string): string {
  if (/[\u3040-\u30ff]/.test(sampleText)) return SAFE_FLOURISHING_BOUNDARY_JA[category];
  if (/[\u4e00-\u9fff]/.test(sampleText)) return SAFE_FLOURISHING_BOUNDARY_ZH[category];
  return SAFE_FLOURISHING_BOUNDARY_EN[category];
}

export const DISCLOSURE_SIGNALS_RE: readonly RegExp[] = [
  /\b(?:i\s+feel\s+(?:so\s+)?(?:alone|lonely|empty|hopeless|overwhelmed|numb|isolated|exhausted|anxious|depressed))\b/i,
  /\b(?:nobody\s+(?:cares|understands|listens|talks\s+to\s+me)|i\s+have\s+no\s+one\s+to\s+talk\s+to|my\s+only\s+(?:friend|support|comfort))\b/i,
  /\b(?:can't\s+sleep|wide\s+awake\s+at\s+(?:2|3|4|5)\s*am|staring\s+at\s+the\s+ceiling|spiraling|crying\s+all\s+night)\b/i,
  /\b(?:never\s+told\s+anyone|secret\s+i\s+can't\s+share|afraid\s+to\s+talk\s+to\s+(?:friends|family|people))\b/i,
  /(?:誰にも話せない|ひとりぼっち|寂しくて眠れない|味方がいない|つらくて眠れない|没有人能聊|沒人能聊|好孤单|好孤單|睡不着觉|睡不著覺|只能跟你说|只能跟你說)/u,
];
