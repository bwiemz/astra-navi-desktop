package app.astranavi.station.llm;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Pure-Java GGUF GPT-2 byte-level BPE & SentencePiece tokenizer supporting ChatML special tokens
 * (<|im_start|>, <|im_end|>, <|endoftext|>) used by SmolLM2-135M-Instruct and Qwen2.5-0.5B-Instruct.
 */
final class BpeTokenizer {
    private static final int TOKEN_TYPE_CONTROL = 3;
    private static final int TOKEN_TYPE_USER_DEFINED = 4;

    private final String[] vocab;
    private final Map<String, Integer> tokenToId;
    private final Map<String, Integer> mergeRank;
    private final List<String> specialTokens;
    private final Set<Integer> stopIds;
    private final int bosId;
    private final int eosId;
    private final boolean byteLevelGpt2;
    private final char[] byteToChar;
    private final Map<Character, Byte> charToByte;

    BpeTokenizer(GgufFile gguf) throws IOException {
        String[] tokens = gguf.getStringArray("tokenizer.ggml.tokens");
        if (tokens == null || tokens.length == 0) {
            throw new IOException("GGUF missing tokenizer.ggml.tokens");
        }
        this.vocab = tokens;
        this.tokenToId = new HashMap<>(tokens.length * 2);
        for (int i = 0; i < tokens.length; i++) {
            tokenToId.put(tokens[i], Integer.valueOf(i));
        }

        String modelKind = gguf.getString("tokenizer.ggml.model", "gpt2");
        this.byteLevelGpt2 = "gpt2".equalsIgnoreCase(modelKind);

        this.bosId = gguf.getInt("tokenizer.ggml.bos_token_id", -1);
        this.eosId = gguf.getInt("tokenizer.ggml.eos_token_id", -1);

        this.mergeRank = new HashMap<>();
        String[] merges = gguf.getStringArray("tokenizer.ggml.merges");
        if (merges != null) {
            for (int i = 0; i < merges.length; i++) {
                mergeRank.put(merges[i], Integer.valueOf(i));
            }
        }

        this.specialTokens = new ArrayList<>();
        int[] tokenTypes = gguf.getIntArray("tokenizer.ggml.token_type");
        for (int i = 0; i < tokens.length; i++) {
            String tok = tokens[i];
            boolean isSpecial =
                    (tokenTypes != null
                                    && i < tokenTypes.length
                                    && (tokenTypes[i] == TOKEN_TYPE_CONTROL
                                            || tokenTypes[i] == TOKEN_TYPE_USER_DEFINED))
                            || (tok.startsWith("<|") && tok.endsWith("|>"));
            if (isSpecial && !tok.isEmpty()) {
                specialTokens.add(tok);
            }
        }
        specialTokens.sort((a, b) -> Integer.compare(b.length(), a.length()));

        this.stopIds = new HashSet<>();
        if (eosId >= 0) stopIds.add(Integer.valueOf(eosId));
        addStopIfPresent("<|im_end|>");
        addStopIfPresent("<|endoftext|>");
        addStopIfPresent("<|eot_id|>");
        addStopIfPresent("</s>");

        this.byteToChar = buildGpt2ByteToChar();
        this.charToByte = new HashMap<>(512);
        for (int b = 0; b < 256; b++) {
            charToByte.put(Character.valueOf(byteToChar[b]), Byte.valueOf((byte) b));
        }
    }

    private void addStopIfPresent(String token) {
        Integer id = tokenToId.get(token);
        if (id != null) stopIds.add(id);
    }

    boolean isStopToken(int tokenId) {
        return stopIds.contains(Integer.valueOf(tokenId));
    }

    int bosId() {
        return bosId;
    }

    int eosId() {
        return eosId;
    }

    int vocabSize() {
        return vocab.length;
    }

    int[] encode(String text, boolean addBos) {
        List<Integer> out = new ArrayList<>();
        if (addBos && bosId >= 0) out.add(Integer.valueOf(bosId));
        if (text == null || text.isEmpty()) return toIntArray(out);

        int idx = 0;
        int len = text.length();
        StringBuilder normal = new StringBuilder();
        while (idx < len) {
            String matched = null;
            for (int s = 0; s < specialTokens.size(); s++) {
                String spec = specialTokens.get(s);
                if (text.startsWith(spec, idx)) {
                    matched = spec;
                    break;
                }
            }
            if (matched != null) {
                if (normal.length() > 0) {
                    encodeNormal(normal.toString(), out);
                    normal.setLength(0);
                }
                Integer id = tokenToId.get(matched);
                if (id != null) out.add(id);
                idx += matched.length();
            } else {
                normal.append(text.charAt(idx));
                idx++;
            }
        }
        if (normal.length() > 0) {
            encodeNormal(normal.toString(), out);
        }
        return toIntArray(out);
    }

    private void encodeNormal(String text, List<Integer> out) {
        if (byteLevelGpt2) {
            List<String> pieces = preTokenizeGpt2(text);
            for (int i = 0; i < pieces.size(); i++) {
                encodeGpt2Piece(pieces.get(i), out);
            }
        } else {
            String sp = "\u2581" + text.replace(" ", "\u2581");
            List<String> syms = new ArrayList<>(sp.length());
            for (int i = 0; i < sp.length(); ) {
                int cp = sp.codePointAt(i);
                int cc = Character.charCount(cp);
                syms.add(sp.substring(i, i + cc));
                i += cc;
            }
            applyBpeMerges(syms);
            for (int i = 0; i < syms.size(); i++) {
                Integer id = tokenToId.get(syms.get(i));
                if (id != null) {
                    out.add(id);
                } else {
                    byte[] raw = syms.get(i).getBytes(StandardCharsets.UTF_8);
                    for (byte b : raw) {
                        String hex = String.format("<0x%02X>", b & 0xFF);
                        Integer bid = tokenToId.get(hex);
                        if (bid != null) out.add(bid);
                    }
                }
            }
        }
    }

    private void encodeGpt2Piece(String piece, List<Integer> out) {
        byte[] bytes = piece.getBytes(StandardCharsets.UTF_8);
        List<String> syms = new ArrayList<>(bytes.length);
        for (byte b : bytes) {
            syms.add(String.valueOf(byteToChar[b & 0xFF]));
        }
        applyBpeMerges(syms);
        for (int i = 0; i < syms.size(); i++) {
            Integer id = tokenToId.get(syms.get(i));
            if (id != null) {
                out.add(id);
            } else {
                String sym = syms.get(i);
                for (int c = 0; c < sym.length(); c++) {
                    Integer cid = tokenToId.get(String.valueOf(sym.charAt(c)));
                    if (cid != null) out.add(cid);
                }
            }
        }
    }

    private void applyBpeMerges(List<String> syms) {
        if (syms.size() < 2 || mergeRank.isEmpty()) return;
        while (syms.size() >= 2) {
            int bestRank = Integer.MAX_VALUE;
            int bestIdx = -1;
            for (int i = 0; i < syms.size() - 1; i++) {
                Integer rank = mergeRank.get(syms.get(i) + " " + syms.get(i + 1));
                if (rank != null && rank.intValue() < bestRank) {
                    bestRank = rank.intValue();
                    bestIdx = i;
                }
            }
            if (bestIdx < 0) break;
            String merged = syms.get(bestIdx) + syms.get(bestIdx + 1);
            syms.set(bestIdx, merged);
            syms.remove(bestIdx + 1);
        }
    }

    /**
     * Lightweight GPT-2 / Llama-3 style pre-tokenizer splitting contractions, words with leading
     * spaces, numbers, punctuation, and newlines cleanly without backtracking regex blowup.
     */
    private static List<String> preTokenizeGpt2(String text) {
        List<String> parts = new ArrayList<>();
        int n = text.length();
        int i = 0;
        while (i < n) {
            char c = text.charAt(i);
            if (c == '\r' || c == '\n') {
                int start = i;
                while (i < n && (text.charAt(i) == '\r' || text.charAt(i) == '\n')) i++;
                parts.add(text.substring(start, i));
            } else if (c == ' ') {
                int start = i;
                if (i + 1 < n && Character.isLetter(text.charAt(i + 1))) {
                    i++;
                    while (i < n && Character.isLetter(text.charAt(i))) i++;
                    parts.add(text.substring(start, i));
                } else if (i + 1 < n && Character.isDigit(text.charAt(i + 1))) {
                    i++;
                    int digits = 0;
                    while (i < n && Character.isDigit(text.charAt(i)) && digits < 3) {
                        i++;
                        digits++;
                    }
                    parts.add(text.substring(start, i));
                } else if (i + 1 < n && !Character.isWhitespace(text.charAt(i + 1))) {
                    i++;
                    while (i < n
                            && !Character.isWhitespace(text.charAt(i))
                            && !Character.isLetterOrDigit(text.charAt(i))) {
                        i++;
                    }
                    parts.add(text.substring(start, i));
                } else {
                    while (i < n && text.charAt(i) == ' ') i++;
                    parts.add(text.substring(start, i));
                }
            } else if (Character.isLetter(c)) {
                int start = i;
                while (i < n && Character.isLetter(text.charAt(i))) i++;
                parts.add(text.substring(start, i));
            } else if (Character.isDigit(c)) {
                int start = i;
                int digits = 0;
                while (i < n && Character.isDigit(text.charAt(i)) && digits < 3) {
                    i++;
                    digits++;
                }
                parts.add(text.substring(start, i));
            } else {
                int start = i;
                i++;
                while (i < n
                        && !Character.isWhitespace(text.charAt(i))
                        && !Character.isLetterOrDigit(text.charAt(i))) {
                    i++;
                }
                parts.add(text.substring(start, i));
            }
        }
        return parts;
    }

    String decodeTokens(int[] ids) {
        if (ids == null || ids.length == 0) return "";
        if (byteLevelGpt2) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(ids.length * 4);
            for (int id : ids) {
                if (id < 0 || id >= vocab.length) continue;
                String tok = vocab[id];
                if (tok.startsWith("<|") && tok.endsWith("|>")) continue;
                for (int i = 0; i < tok.length(); i++) {
                    Byte b = charToByte.get(Character.valueOf(tok.charAt(i)));
                    if (b != null) {
                        baos.write(b.byteValue() & 0xFF);
                    } else {
                        byte[] raw = String.valueOf(tok.charAt(i)).getBytes(StandardCharsets.UTF_8);
                        baos.write(raw, 0, raw.length);
                    }
                }
            }
            return new String(baos.toByteArray(), StandardCharsets.UTF_8);
        }
        StringBuilder sb = new StringBuilder();
        for (int id : ids) {
            if (id < 0 || id >= vocab.length) continue;
            String tok = vocab[id];
            if (tok.startsWith("<|") && tok.endsWith("|>")) continue;
            if (tok.length() == 6 && tok.startsWith("<0x") && tok.endsWith(">")) {
                try {
                    int b = Integer.parseInt(tok.substring(3, 5), 16);
                    sb.append((char) b);
                    continue;
                } catch (NumberFormatException ignored) {
                    // fall through
                }
            }
            sb.append(tok.replace('\u2581', ' '));
        }
        return sb.toString();
    }

    private static int[] toIntArray(List<Integer> list) {
        int[] arr = new int[list.size()];
        for (int i = 0; i < arr.length; i++) arr[i] = list.get(i).intValue();
        return arr;
    }

    private static char[] buildGpt2ByteToChar() {
        boolean[] direct = new boolean[256];
        for (int b = 33; b <= 126; b++) direct[b] = true;
        for (int b = 161; b <= 172; b++) direct[b] = true;
        for (int b = 174; b <= 255; b++) direct[b] = true;
        char[] map = new char[256];
        int extra = 256;
        for (int b = 0; b < 256; b++) {
            if (direct[b]) {
                map[b] = (char) b;
            } else {
                map[b] = (char) extra++;
            }
        }
        return map;
    }

    @Override
    public String toString() {
        return "BpeTokenizer(vocab="
                + vocab.length
                + ", merges="
                + mergeRank.size()
                + ", byteLevel="
                + byteLevelGpt2
                + ", bos="
                + bosId
                + ", eos="
                + eosId
                + ", stops="
                + Arrays.toString(stopIds.toArray())
                + ")";
    }
}
