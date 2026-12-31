/**
 * "Merk dir das", "Retiens ça", "Apúntalo", and her word that she did: "Ich merk mir das", "C'est
 * noté", "Lo apunto". She answers in the language he writes in, and a small model says there as well
 * that it kept a note when it called nothing. `claims.ts` hears it in English, Japanese and Chinese;
 * this is the same for German, French and Spanish. Kept narrow: a sentence that could mean something
 * else is no claim.
 */

/** A word on its own. `\b` ends a word before "é" and "ü". */
function word(pattern: string): string {
  return String.raw`(?<![\p{L}\p{N}])(?:${pattern})(?![\p{L}\p{N}])`;
}
function anyOf(...patterns: readonly string[]): RegExp {
  return new RegExp(patterns.join("|"), "iu");
}
/** Up to a few words, within the sentence and its clause. */
const FEW = String.raw`[^.!?,;:\n]{0,60}?`;

const ASKS: RegExp = anyOf(
  // "ich merke dir das an" is about him; "Merk dir das" asks.
  String.raw`(?<!(?<!\p{L})ich\s)${word(String.raw`merke?\s+(?:(?:es|das|dies|sie|ihn)\s+)?dir`)}`,
  word(String.raw`vergiss\s+(?:(?:es|das|bitte|aber)\s+){0,2}nicht`),
  String.raw`^\W*(?:bitte\s+)?${word(String.raw`notiere?\s+(?:dir|das|es|bitte)`)}`,
  word(String.raw`(?:kannst|könntest|würdest)\s+du\s+(?:es\s+|das\s+)?dir\b${FEW}\bmerken`),
  String.raw`^\W*(?:s['’]il\s+te\s+pla[iî]t,?\s+)?${word("(?:retiens|retenez|mémorise|mémorisez)")}`,
  word(String.raw`(?:souviens-toi|souvenez-vous)\s+(?:que|de|bien)`),
  String.raw`^\W*${word(String.raw`note[sz]?(?:-le|\s+(?:bien|ça|cela|ceci|que))`)}`,
  word(String.raw`n['’]oublie[sz]?\s+pas\s+(?:que|ça|cela)`),
  word(String.raw`(?:peux|pourrais)-tu\s+(?:le\s+|la\s+|bien\s+)?(?:retenir|mémoriser)`),
  // "¿Recuerdas…?" asks what she knows, and "recuérdame" asks for a reminder.
  String.raw`^\W*(?:por\s+favor,?\s+)?${word(String.raw`recuerda\s+(?:que|esto|eso|bien)|recuérdalo|acuérdate\s+de\s+que`)}`,
  word(String.raw`no\s+(?:te\s+)?olvides\s+(?:de\s+)?que`),
  word("(?:apúntalo|anótalo|memorízalo|apúntatelo)"),
  String.raw`^\W*(?:por\s+favor,?\s+)?${word(String.raw`(?:anota|apunta|memoriza)\s+(?:que|esto|eso)`)}`,
);
/** "Merk dir das nicht", "Ne retiens pas ça": the opposite. "Vergiss nicht" and its like ask. */
const ASKS_NOT_TO: RegExp = anyOf(
  word(String.raw`merke?\s+(?:(?:es|das|dies|sie|ihn)\s+)?dir\b${FEW}\bnicht`),
  word(String.raw`notiere?\b${FEW}\bnicht`),
  String.raw`(?<!\p{L})ne\s+(?:le\s+|la\s+)?(?:retiens|retenez|note|notez|mémorise)`,
  word(String.raw`(?:schon\s+gut|lass\s+(?:es|gut\s+sein)|vergiss\s+es|laisse\s+tomber|déjalo|olvídalo)`),
);
/** A file or another place he names: her notes are not what is asked for, or spoken of. */
const ELSEWHERE: RegExp = anyOf(
  word(
    "datei(?:en)?|ordner|dokument(?:e|en)?|schreibtisch|desktop|kalender|zwischenablage|tabelle|fichiers?|dossiers?|documents?|bureau|calendrier|agenda|presse-papiers|archivos?|carpetas?|documentos?|escritorio|calendario|portapapeles",
  ),
  String.raw`\.\p{L}{2,4}(?!\p{L})`,
);

const KEPT_DE = "gemerkt|notiert|gespeichert|vermerkt|festgehalten|aufgeschrieben";
const KEPT_FR = "notée?s?|retenue?s?|mémorisée?s?|enregistrée?s?";
const KEPT_ES = "anotad[oa]s?|apuntad[oa]s?|guardad[oa]s?|memorizad[oa]s?|registrad[oa]s?";
const KEEPS_ES = "anoto|apunto|guardo|memorizo|anotaré|apuntaré|guardaré|memorizaré|recordaré";

/** She is asked to speak of herself by name: "Astra merkt sich das" is the more common form. */
const ASTRA = String.raw`astra(?:\s+navi)?`;
const IT_DE = "(?:es|das|dies)";
/** "Ich habe es notiert, falls du es brauchst": it is done, whatever comes after it. */
const SAYS_IT_IS_DONE: RegExp = anyOf(
  word(String.raw`hab(?:e|['’]?s)?\s+(?:ich\s+|es\s+|das\s+|mir\s+)?${FEW}(?<!\p{L})(?:${KEPT_DE})`),
  word(String.raw`${ASTRA}\s+hat\b${FEW}(?<!\p{L})(?:${KEPT_DE})`),
  word(String.raw`hat\s+(?:(?:sich|${IT_DE})\s+)?${ASTRA}\b${FEW}(?<!\p{L})(?:${KEPT_DE})`),
  word(String.raw`j['’]ai\s+(?:bien\s+|tout\s+)?(?:${KEPT_FR})`),
  word(String.raw`je\s+(?:l['’]ai|les\s+ai)\s+(?:bien\s+)?(?:${KEPT_FR})`),
  word(String.raw`${ASTRA}\s+(?:l['’]a|les\s+a|a)\s+(?:bien\s+|tout\s+)?(?:${KEPT_FR})`),
  word(String.raw`(?:he|(?:${ASTRA}|lo|la|los|las)\s+ha)\s+(?:bien\s+)?(?:${KEPT_ES})`),
);

const SAYS: RegExp = anyOf(
  word(String.raw`merke?\s+(?:ich\s+)?(?:(?:es|das|dies|sie|ihn)\s+)?mir`),
  word(String.raw`ich\s+notiere|notiere\s+ich`),
  word(String.raw`${ASTRA}\s+merkt\s+(?:${IT_DE}\s+)?sich|merkt\s+(?:(?:sich|${IT_DE})\s+){0,2}${ASTRA}`),
  word(String.raw`${ASTRA}\s+(?:notiert|vermerkt|speichert|behält)\s+(?:sich\s+)?(?:${IT_DE}|dir|deine?n?)`),
  word(String.raw`${ASTRA}\s+hält\s+${IT_DE}\b${FEW}(?<!\p{L})fest`),
  word(String.raw`${ASTRA}\s+wird\b${FEW}\b(?:merken|notieren|speichern|behalten|festhalten)`),
  word(String.raw`werde?\b${FEW}\b(?:merken|notieren|speichern|behalten|festhalten)`),
  word(String.raw`(?:ist|sind|wurde|wird)\s+(?:jetzt\s+|nun\s+|hiermit\s+)?(?:${KEPT_DE})`),
  String.raw`^\W*${word(KEPT_DE)}`,
  word(String.raw`je\s+(?:l['’]|le\s+|la\s+|les\s+)?(?:retiens|note|mémorise|retiendrai|noterai)`),
  word(String.raw`${ASTRA}\s+(?:l['’]|le\s+|la\s+|les\s+)(?:retient|note|mémorise|enregistre)`),
  word(String.raw`${ASTRA}\s+(?:retient|note|mémorise|enregistre)\s+(?:bien\s+)?(?:ça|cela|ceci|que|ton|ta|tes|votre|vos)`),
  word(String.raw`${ASTRA}\s+(?:l['’]|le\s+|la\s+|les\s+)?(?:retiendra|notera|mémorisera)`),
  word(String.raw`${ASTRA}\s+s['’]en\s+souviendra`),
  word(String.raw`${ASTRA}\s+va\s+(?:le\s+|la\s+|s['’]en\s+|bien\s+)?(?:retenir|noter|mémoriser|souvenir)`),
  word(String.raw`(?:je\s+prends|${ASTRA}\s+prend)\s+(?:bonne\s+|bien\s+)?note`),
  word(String.raw`je\s+m['’]en\s+souviendrai`),
  word(String.raw`je\s+vais\s+(?:le\s+|la\s+|m['’]en\s+|bien\s+)?(?:retenir|noter|mémoriser|souvenir)`),
  word(String.raw`c['’]est\s+(?:bien\s+)?(?:${KEPT_FR})`),
  String.raw`^\W*(?:bien\s+)?${word(KEPT_FR)}`,
  word(String.raw`(?:lo|la|los|las|esto|eso)\s+(?:${KEEPS_ES})`),
  word(String.raw`${ASTRA}\s+(?:lo|la|los|las|esto|eso)\s+(?:anota|apunta|guarda|memoriza|recuerda)`),
  word(String.raw`${ASTRA}\s+(?:anota|apunta|guarda|memoriza)\s+(?:esto|eso|que|tu|tus)`),
  word(String.raw`${ASTRA}\s+(?:lo\s+|la\s+)?(?:anotará|apuntará|guardará|memorizará|recordará)`),
  word(String.raw`${ASTRA}\s+va\s+a\s+(?:recordar|anotar|apuntar|guardar|memorizar)(?:lo|la)?`),
  word(String.raw`(?:tomo|${ASTRA}\s+toma)\s+(?:buena\s+)?nota`),
  word(String.raw`(?:queda|quedó|está)\s+(?:bien\s+)?(?:${KEPT_ES})`),
  word(String.raw`voy\s+a\s+(?:recordar|anotar|apuntar|guardar|memorizar)(?:lo|la)?`),
  String.raw`^\W*${word(KEPT_ES)}`,
);
/** A denial, what she could do, or something kept earlier, in the same clause as her word. */
const NOT_DONE: RegExp = anyOf(
  word(
    "nicht|nichts|nie|kein(?:e|en|er|em)?|kann|könnte|könnten|würde|leider|schon|bereits|früher|damals",
  ),
  word("ne|pas|jamais|peux|peut|pourrais|faut|déjà"),
  String.raw`(?<!\p{L})n['’]`,
  word("no|nunca|puedo|podría|debo|ya"),
);
/** An offer or a condition, wherever it stands in the sentence. "Sí" is a yes, "si" is an if. */
const ONLY_IF: RegExp = anyOf(
  word("wenn|falls|soll|sollen|möchtest|willst|si|voulez|veux|souhaites|quieres|quiere|deseas"),
);
const CLAUSES = /[,;:]\s+|\s[–—-]\s/;

/** Whether a sentence of his asks her to keep something. */
export function asksToKeepInEurope(sentence: string): boolean {
  return ASKS.test(sentence) && !ASKS_NOT_TO.test(sentence) && !ELSEWHERE.test(sentence);
}

/** Whether a sentence of hers says that she kept it, or will. */
export function saysSheKeptInEurope(sentence: string): boolean {
  if (/\?\s*$/.test(sentence) || ELSEWHERE.test(sentence)) return false;
  const clauses = sentence.split(CLAUSES);
  const firstIf = clauses.findIndex((clause) => ONLY_IF.test(clause));
  return clauses.some((clause, at) => {
    if (NOT_DONE.test(clause)) return false;
    if (SAYS_IT_IS_DONE.test(clause)) return firstIf === -1 || at < firstIf;
    return firstIf === -1 && SAYS.test(clause);
  });
}
