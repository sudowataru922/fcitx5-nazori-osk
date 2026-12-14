#!/usr/bin/env python3
"""Generate the rough-trace recognition dictionary from Mozc dictionary_oss.

Reads the Mozc open-source dictionary (reading / left-id / right-id /
cost / surface, tab separated), keeps the minimum cost per reading,
converts readings to canonical romaji (shi/chi/tsu/fu/ji, ou for おう,
nn for 撥音 before consonants and word-finally, doubled consonants for
促音, "-" for ー), merges the hand-written seed dictionary
(tools/rough-dictionary.json), and writes a JS module the app loads as
RoughDictionary.js.

The generated file is NOT committed to git (see .gitignore); it is a
build/distribution artifact. The license notices that must accompany it
are in tools/DICTIONARY-LICENSE.txt.

Usage:
  python3 tools/generate-dictionary.py [--max-cost 5000]
      [--source-dir DIR]   # use local dictionary*.txt instead of download
      [--out PATH]         # default tools/generated/RoughDictionary.js
      [--seed-only]        # only the hand-written seed dictionary
                           # (writes ./RoughDictionary.js by default)

Without --source-dir the dictionary files are downloaded from the Mozc
GitHub repository (about 60 MB, cached under tools/generated/cache).
"""
import argparse
import json
import os
import sys
import urllib.request

BASE_URL = ("https://raw.githubusercontent.com/google/mozc/master/"
            "src/data/dictionary_oss/")
DICT_FILES = ["dictionary%02d.txt" % i for i in range(10)]

# Canonical romaji per kana. Small ゃゅょ combine with the preceding kana
# via COMBOS; っ doubles the next consonant; ん is handled contextually.
KANA = {
    "あ": "a", "い": "i", "う": "u", "え": "e", "お": "o",
    "か": "ka", "き": "ki", "く": "ku", "け": "ke", "こ": "ko",
    "さ": "sa", "し": "shi", "す": "su", "せ": "se", "そ": "so",
    "た": "ta", "ち": "chi", "つ": "tsu", "て": "te", "と": "to",
    "な": "na", "に": "ni", "ぬ": "nu", "ね": "ne", "の": "no",
    "は": "ha", "ひ": "hi", "ふ": "fu", "へ": "he", "ほ": "ho",
    "ま": "ma", "み": "mi", "む": "mu", "め": "me", "も": "mo",
    "や": "ya", "ゆ": "yu", "よ": "yo",
    "ら": "ra", "り": "ri", "る": "ru", "れ": "re", "ろ": "ro",
    "わ": "wa", "を": "wo",
    "が": "ga", "ぎ": "gi", "ぐ": "gu", "げ": "ge", "ご": "go",
    "ざ": "za", "じ": "ji", "ず": "zu", "ぜ": "ze", "ぞ": "zo",
    "だ": "da", "ぢ": "ji", "づ": "zu", "で": "de", "ど": "do",
    "ば": "ba", "び": "bi", "ぶ": "bu", "べ": "be", "ぼ": "bo",
    "ぱ": "pa", "ぴ": "pi", "ぷ": "pu", "ぺ": "pe", "ぽ": "po",
    "ぁ": "xa", "ぃ": "xi", "ぅ": "xu", "ぇ": "xe", "ぉ": "xo",
    "ゎ": "xwa", "ゔ": "vu",
}
COMBOS = {
    "きゃ": "kya", "きゅ": "kyu", "きょ": "kyo",
    "しゃ": "sha", "しゅ": "shu", "しょ": "sho",
    "ちゃ": "cha", "ちゅ": "chu", "ちょ": "cho",
    "にゃ": "nya", "にゅ": "nyu", "にょ": "nyo",
    "ひゃ": "hya", "ひゅ": "hyu", "ひょ": "hyo",
    "みゃ": "mya", "みゅ": "myu", "みょ": "myo",
    "りゃ": "rya", "りゅ": "ryu", "りょ": "ryo",
    "ぎゃ": "gya", "ぎゅ": "gyu", "ぎょ": "gyo",
    "じゃ": "ja", "じゅ": "ju", "じょ": "jo",
    "ぢゃ": "ja", "ぢゅ": "ju", "ぢょ": "jo",
    "びゃ": "bya", "びゅ": "byu", "びょ": "byo",
    "ぴゃ": "pya", "ぴゅ": "pyu", "ぴょ": "pyo",
    "てぃ": "thi", "でぃ": "dhi", "とぅ": "twu", "どぅ": "dwu",
    "ふぁ": "fa", "ふぃ": "fi", "ふぇ": "fe", "ふぉ": "fo",
    "うぃ": "wi", "うぇ": "we", "うぉ": "who",
    "ゔぁ": "va", "ゔぃ": "vi", "ゔぇ": "ve", "ゔぉ": "vo",
    "つぁ": "tsa", "つぃ": "tsi", "つぇ": "tse", "つぉ": "tso",
    "しぇ": "she", "ちぇ": "che", "じぇ": "je",
    "くぁ": "kwa", "くぃ": "kwi", "くぇ": "kwe", "くぉ": "kwo",
    "ぐぁ": "gwa",
}
VOWELS = "aiueo"


def kana_to_romaji(reading):
    """Canonical romaji for a hiragana reading, or None if unsupported."""
    out = []
    i = 0
    n = len(reading)
    while i < n:
        ch = reading[i]
        two = reading[i:i + 2]
        if two in COMBOS:
            out.append(COMBOS[two])
            i += 2
            continue
        if ch == "っ":
            # Double the next syllable's initial consonant; "tch" for っち
            # is a variant the scorer generates, canonical is "cch".
            nxt = kana_to_romaji(reading[i + 1:]) if i + 1 < n else None
            if not nxt or nxt[0] in VOWELS or nxt[0] == "-":
                return None
            out.append(nxt[0] + nxt)
            return "".join(out)
        if ch == "ん":
            nxt = reading[i + 1] if i + 1 < n else ""
            nxt_romaji = KANA.get(nxt) or COMBOS.get(reading[i + 1:i + 3])
            if nxt and nxt_romaji and (nxt_romaji[0] in VOWELS
                                       or nxt_romaji[0] == "y"):
                out.append("nn")  # kanni / honnya: keep ん unambiguous
            else:
                # shinbun, konnichiha (n + ni), sumimasen (final n):
                # single n is the canonical spelling Mozc accepts.
                out.append("n")
            i += 1
            continue
        if ch == "ー":
            out.append("-")
            i += 1
            continue
        romaji = KANA.get(ch)
        if romaji is None:
            return None
        out.append(romaji)
        i += 1
    return "".join(out)


def load_seed(root):
    """Hand-written seed entries as {romaji: cost}; weight 5 -> cost 0."""
    path = os.path.join(root, "tools", "rough-dictionary.json")
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    return {word: (5 - weight) * 1200 for word, weight in data["entries"]}


def fetch_dictionary(cache_dir):
    os.makedirs(cache_dir, exist_ok=True)
    paths = []
    for name in DICT_FILES:
        dest = os.path.join(cache_dir, name)
        if not os.path.exists(dest):
            print("downloading %s" % name, file=sys.stderr)
            urllib.request.urlretrieve(BASE_URL + name, dest)
        paths.append(dest)
    return paths


def collect(paths, max_cost):
    """{romaji: (reading, cost)} with minimum cost, cost-filtered."""
    best_reading = {}
    for path in paths:
        with open(path, encoding="utf-8") as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) < 5:
                    continue
                reading, cost = parts[0], int(parts[3])
                if cost > max_cost:
                    continue
                if reading not in best_reading or cost < best_reading[reading]:
                    best_reading[reading] = cost
    entries = {}
    for reading, cost in best_reading.items():
        romaji = kana_to_romaji(reading)
        if romaji is None or not (3 <= len(romaji) <= 18):
            continue
        if romaji not in entries or cost < entries[romaji][1]:
            entries[romaji] = (reading, cost)
    return entries


def write_js(entries, out_path, source_desc):
    rows = sorted(entries.items(), key=lambda kv: (kv[1][1], kv[0]))
    lines = [
        "// Rough-trace recognition dictionary. GENERATED FILE - do not edit.",
        "// Source: %s" % source_desc,
        "// Entries: [canonicalRomaji, readingKana, cost] (lower cost =",
        "// more frequent). License notices: tools/DICTIONARY-LICENSE.txt.",
        "// Regenerate with tools/generate-dictionary.py.",
        "var ROUGH_DICTIONARY = [",
    ]
    for romaji, (reading, cost) in rows:
        lines.append('["%s","%s",%d],' % (romaji, reading, cost))
    lines.append("];")
    lines.append('var ROUGH_DICTIONARY_INFO = { entries: %d, source: "%s" };'
                 % (len(rows), source_desc.replace('"', "'")))
    lines.append('if (typeof module !== "undefined") {')
    lines.append("    module.exports = { ROUGH_DICTIONARY: ROUGH_DICTIONARY,")
    lines.append("                       ROUGH_DICTIONARY_INFO: ROUGH_DICTIONARY_INFO };")
    lines.append("}")
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return len(rows)


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--max-cost", type=int, default=5000,
                    help="keep readings with Mozc cost <= this (default 5000)")
    ap.add_argument("--source-dir",
                    help="directory with dictionary00.txt..dictionary09.txt")
    ap.add_argument("--out", help="output JS path")
    ap.add_argument("--seed-only", action="store_true",
                    help="write only the hand-written seed dictionary")
    args = ap.parse_args(argv)

    seed = load_seed(root)
    if args.seed_only:
        entries = {romaji: ("", cost) for romaji, cost in seed.items()}
        out = args.out or os.path.join(root, "RoughDictionary.js")
        count = write_js(entries, out,
                         "hand-written seed (tools/rough-dictionary.json); "
                         "run tools/generate-dictionary.py for the full "
                         "Mozc dictionary")
        print("wrote %d seed entries to %s" % (count, out))
        return 0

    if args.source_dir:
        paths = [os.path.join(args.source_dir, name) for name in DICT_FILES]
    else:
        cache = os.path.join(root, "tools", "generated", "cache")
        paths = fetch_dictionary(cache)
    entries = collect(paths, args.max_cost)
    # Seed words are guaranteed present (greetings, evaluation words);
    # keep whichever cost is lower.
    for romaji, cost in seed.items():
        if romaji not in entries or cost < entries[romaji][1]:
            reading = entries.get(romaji, ("", cost))[0]
            entries[romaji] = (reading, cost)
    out = args.out or os.path.join(root, "tools", "generated",
                                   "RoughDictionary.js")
    count = write_js(entries, out,
                     "Mozc dictionary_oss readings, cost <= %d, plus seed"
                     % args.max_cost)
    print("wrote %d entries to %s" % (count, out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
