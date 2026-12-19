import { describe, it, expect } from "vitest";
import {
  mergeSegments,
  applyCorrections,
  applyEpisodeCorrections,
  anchorIncomingCorrections,
  refineDetailed,
  removeHallucinations,
  dropStandaloneBackchannels,
  removeFillers,
  removeEmbeddedBackchannels,
  DEFAULT_FILLER_SETTINGS,
  refine,
  stripLeadingLabels,
  normalizeRestartMarks,
  DEFAULT_MERGE_OPTIONS,
  DEFAULT_BACKCHANNEL_SETTINGS,
} from "../services/transcript-refine";
import type { TranscriptSegment } from "../types";

/**
 * テスト用ヘルパー: セグメントを簡潔に組み立てる
 */
function seg(
  start: number,
  end: number,
  text: string,
  speaker?: string
): TranscriptSegment {
  return speaker === undefined
    ? { start, end, text }
    : { start, end, text, speaker };
}

describe("mergeSegments", () => {
  it("同一話者の連続セグメントを統合する", () => {
    const segments = [
      seg(0, 2, "今日は、", "あずま"),
      seg(2, 4, "いい天気ですね。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      start: 0,
      end: 4,
      text: "今日は、いい天気ですね。",
      speaker: "あずま",
    });
  });

  it("話者が変わったら統合しない", () => {
    const segments = [
      seg(0, 2, "今日は", "あずま"),
      seg(2, 4, "そうですね", "鉄塔"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(2);
    expect(result[0].speaker).toBe("あずま");
    expect(result[1].speaker).toBe("鉄塔");
  });

  it("間が空きすぎていたら同一話者でも統合しない", () => {
    const segments = [
      seg(0, 2, "今日は", "あずま"),
      seg(10, 12, "話は変わりますが", "あずま"),
    ];

    const result = mergeSegments(segments, { maxGapSec: 2 });

    expect(result).toHaveLength(2);
  });

  it("統合後の長さが上限を超える場合は分けたままにする", () => {
    // 句点で終わっているので、上限を切れ目にしてよい
    const segments = [
      seg(0, 20, "長い話。", "あずま"),
      seg(20, 40, "さらに長い話。", "あずま"),
    ];

    const result = mergeSegments(segments, { maxDurationSec: 30 });

    expect(result).toHaveLength(2);
  });

  it("統合後の文字数が上限を超える場合は分けたままにする", () => {
    const segments = [
      seg(0, 2, "あ".repeat(79) + "。", "あずま"),
      seg(2, 4, "い".repeat(79) + "。", "あずま"),
    ];

    const result = mergeSegments(segments, { maxChars: 150 });

    expect(result).toHaveLength(2);
  });

  it("3つ以上の連続セグメントをまとめて統合する", () => {
    const segments = [
      seg(0, 2, "一つ目。", "あずま"),
      seg(2, 4, "二つ目。", "あずま"),
      seg(4, 6, "三つ目。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(1);
    expect(result[0].text).toBe("一つ目。二つ目。三つ目。");
    expect(result[0].end).toBe(6);
  });

  it("話者が分からないセグメントは統合しない", () => {
    // 誰が喋っているか分からないものをまとめると、別々の話者の発話が
    // 1 つの塊になってしまう
    const segments = [seg(0, 2, "前半。"), seg(2, 4, "後半。")];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(2);
  });

  it("片方だけ話者未判定なら統合しない", () => {
    const segments = [seg(0, 2, "前半", "あずま"), seg(2, 4, "後半")];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(2);
  });

  it("英単語同士が隣接する場合は空白を入れる", () => {
    const segments = [
      seg(0, 2, "Claude", "あずま"),
      seg(2, 4, "Code の話", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result[0].text).toBe("Claude Code の話");
  });

  it("句読点で終わっていれば区切りを入れずに繋ぐ", () => {
    const segments = [
      seg(0, 2, "文字起こしの話です。", "あずま"),
      seg(2, 4, "続きを話します。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result[0].text).toBe("文字起こしの話です。続きを話します。");
  });

  it("句読点が無く間が空いていれば空白で区切る", () => {
    // 句読点を付けない設定で文字起こしされた場合、そのまま繋ぐと別々の発話が
    // 一続きの文に見えてしまう
    const segments = [
      seg(0, 2, "文字起こしの", "あずま"),
      seg(2.5, 4, "話をします", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result[0].text).toBe("文字起こしの 話をします");
  });

  it("句読点を付ける文字起こしなら、日本語同士の切れ目に空白を入れない", () => {
    // Scribe は息継ぎで行を切る。空白を入れると「ないな と思って」と語の間が割れる
    const segments = [
      seg(0, 2, "そうですね、僕も使い始めて、", "あずま"),
      seg(2, 4, "使いどころないな", "あずま"),
      seg(4.5, 6, "と思って。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result[0].text).toBe("そうですね、僕も使い始めて、使いどころないなと思って。");
  });

  it("enabled: false なら何も統合しない", () => {
    const segments = [
      seg(0, 2, "今日は", "あずま"),
      seg(2, 4, "いい天気ですね", "あずま"),
    ];

    const result = mergeSegments(segments, { enabled: false });

    expect(result).toHaveLength(2);
  });

  it("空の入力を扱える", () => {
    expect(mergeSegments([])).toEqual([]);
  });

  it("入力のセグメントを書き換えない", () => {
    const segments = [
      seg(0, 2, "今日は", "あずま"),
      seg(2, 4, "いい天気ですね", "あずま"),
    ];

    mergeSegments(segments);

    expect(segments[0].text).toBe("今日は");
    expect(segments[0].end).toBe(2);
    expect(segments).toHaveLength(2);
  });

  it("同時発話は単独の発話と統合しない", () => {
    // 番組冒頭で 2 人が声を揃える区間は、直前の単独発話とは別のブロックにする
    const segments = [
      seg(0, 2, "特になし", "鉄塔"),
      seg(2, 4, "Image Cast", "あずま・鉄塔"),
      seg(4, 6, "おはようございます", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(3);
    expect(result[1].speaker).toBe("あずま・鉄塔");
  });

  it("同時発話が続く場合は統合する", () => {
    const segments = [
      seg(0, 2, "Image", "あずま・鉄塔"),
      seg(2, 4, "Cast", "あずま・鉄塔"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(1);
    expect(result[0].text).toBe("Image Cast");
  });

  it("既定では間の長さを条件にしない", () => {
    expect(DEFAULT_MERGE_OPTIONS.enabled).toBe(true);
    expect(DEFAULT_MERGE_OPTIONS.maxGapSec).toBeNull();
    expect(DEFAULT_MERGE_OPTIONS.maxDurationSec).toBe(10);
  });

  it("maxGapSec が null なら間が空いていても統合する", () => {
    const segments = [
      seg(0, 2, "今日は", "あずま"),
      seg(8, 9, "話は変わりますが", "あずま"),
    ];

    const result = mergeSegments(segments, { maxGapSec: null });

    expect(result).toHaveLength(1);
    expect(result[0].end).toBe(9);
  });
});

describe("stripLeadingLabels", () => {
  it("行頭の「名前＋空白」を剥がし、本文の中の同じ語は触らない", () => {
    // Whisper が学習元の話者名を行頭に書く（#286「深井 はいはいはい。」、以前の「ヤンヤン」）
    const result = stripLeadingLabels(
      [
        seg(0, 1, "深井 はいはいはい。", "鉄塔"),
        seg(1, 2, "深井　執念ですね。", "鉄塔"),
        seg(2, 3, "深井さんが来た。", "あずま"),
        seg(3, 4, "ヤンヤン ヤンヤン そうですね。", "あずま"),
        seg(4, 5, "深井", "鉄塔"),
      ],
      ["深井", "ヤンヤン"]
    );

    expect(result.segments.map((s) => s.text)).toEqual([
      "はいはいはい。",
      "執念ですね。",
      "深井さんが来た。",
      "そうですね。",
      "深井",
    ]);
    expect(result.stripped).toBe(3);
  });

  it("refine の先頭で剥がすので、残った相槌だけの行は落ちる", () => {
    const result = refine(
      {
        segments: [
          { start: 0, end: 2, text: "レベルにしたくない。", speaker: "あずま" },
          { start: 2, end: 3, text: "深井 はいはいはい。", speaker: "鉄塔" },
          { start: 3, end: 5, text: "深井 っていう感じですね。", speaker: "鉄塔" },
        ],
      },
      {}
    );

    expect(result.segments.map((s) => s.text)).toEqual(["レベルにしたくない。", "っていう感じですね。"]);
  });
});

describe("refine は置換のあとにも相槌だけの行を落とす", () => {
  it("行頭の幻覚を置換で剥がしたら相槌だけになる行を落とす", () => {
    // #286 で Whisper が「深井 」という架空の話者ラベルを行頭に付け、校正がそれを
    // この回かぎりの置換で剥がした。置換は整形の最後なので「はいはいはい。」が残った
    const result = refine(
      {
        segments: [
          { start: 2, end: 3, text: "田中 はいはいはい。", speaker: "鉄塔" },
          { start: 3, end: 5, text: "田中 っていう感じですね。", speaker: "あずま" },
        ],
      },
      {
        episodeCorrections: [
          { from: "田中 はいはいはい。", to: "はいはいはい。", enabled: true },
          { from: "田中 っていう感じですね。", to: "っていう感じですね。", enabled: true },
        ],
      }
    );

    expect(result.segments.map((s) => s.text)).toEqual(["っていう感じですね。"]);
  });
});

describe("refine", () => {
  it("language を保ったままセグメントを整形する", () => {
    const data = {
      language: "ja",
      segments: [
        seg(0, 2, "今日は", "あずま"),
        seg(2, 4, "いい天気ですね", "あずま"),
      ],
    };

    const result = refine(data);

    expect(result.language).toBe("ja");
    expect(result.segments).toHaveLength(1);
  });

  it("統合を無効にできる", () => {
    const data = {
      language: "ja",
      segments: [
        seg(0, 2, "今日は", "あずま"),
        seg(2, 4, "いい天気ですね", "あずま"),
      ],
    };

    const result = refine(data, { merge: { enabled: false } });

    expect(result.segments).toHaveLength(2);
  });
});

describe("applyCorrections", () => {
  it("辞書に従って置換する", () => {
    const segments = [seg(0, 2, "テトです。", "鉄塔")];

    const { segments: result } = applyCorrections(segments, [
      { from: "テト", to: "鉄塔", enabled: true },
    ]);

    expect(result[0].text).toBe("鉄塔です。");
  });

  it("1 つのセグメント内の複数箇所を置換する", () => {
    const segments = [seg(0, 2, "テトさんとテトさん")];

    const { segments: result, applied } = applyCorrections(segments, [
      { from: "テト", to: "鉄塔", enabled: true },
    ]);

    expect(result[0].text).toBe("鉄塔さんと鉄塔さん");
    expect(applied[0].count).toBe(2);
  });

  it("どのルールが何回効いたか返す", () => {
    const segments = [
      seg(0, 2, "テトです"),
      seg(2, 4, "テッドさん"),
      seg(4, 6, "変換対象なし"),
    ];

    const { applied } = applyCorrections(segments, [
      { from: "テト", to: "鉄塔", enabled: true },
      { from: "テッド", to: "鉄塔", enabled: true },
      { from: "使われないルール", to: "x", enabled: true },
    ]);

    // 長い規則から当てるので、報告もその順になる
    expect(applied).toEqual([
      { from: "テッド", to: "鉄塔", count: 1 },
      { from: "テト", to: "鉄塔", count: 1 },
    ]);
  });

  it("無効なルールは適用しない", () => {
    const segments = [seg(0, 2, "テトです")];

    const { segments: result, applied } = applyCorrections(segments, [
      { from: "テト", to: "鉄塔", enabled: false },
    ]);

    expect(result[0].text).toBe("テトです");
    expect(applied).toEqual([]);
  });

  it("ルールは登録順に適用される", () => {
    const segments = [seg(0, 2, "AAA")];

    const { segments: result } = applyCorrections(segments, [
      { from: "AAA", to: "BBB", enabled: true },
      { from: "BBB", to: "CCC", enabled: true },
    ]);

    expect(result[0].text).toBe("CCC");
  });

  it("空の from は無視する", () => {
    const segments = [seg(0, 2, "テトです")];

    const { segments: result, applied } = applyCorrections(segments, [
      { from: "", to: "x", enabled: true },
    ]);

    expect(result[0].text).toBe("テトです");
    expect(applied).toEqual([]);
  });

  it("入力のセグメントを書き換えない", () => {
    const segments = [seg(0, 2, "テトです")];

    applyCorrections(segments, [{ from: "テト", to: "鉄塔", enabled: true }]);

    expect(segments[0].text).toBe("テトです");
  });

  it("話者と時刻は保たれる", () => {
    const segments = [seg(1.5, 3.5, "テトです", "鉄塔")];

    const { segments: result } = applyCorrections(segments, [
      { from: "テト", to: "鉄塔", enabled: true },
    ]);

    expect(result[0]).toMatchObject({ start: 1.5, end: 3.5, speaker: "鉄塔" });
  });
});

describe("refine with corrections", () => {
  it("統合してから置換する", () => {
    // セグメントをまたいで分断された誤字も、統合後なら 1 つの文字列として拾える
    const data = {
      language: "ja",
      segments: [seg(0, 2, "テッ", "鉄塔"), seg(2, 4, "トです", "鉄塔")],
    };

    const result = refine(data, {
      corrections: [{ from: "テット", to: "鉄塔", enabled: true }],
    });

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe("鉄塔です");
  });
});

describe("removeHallucinations", () => {
  const PHRASES = ["ヤンヤン", "ご視聴ありがとうございました"];

  it("セグメント全体が一致すれば落とす", () => {
    const result = removeHallucinations(
      [seg(0, 2, "ヤンヤン"), seg(2, 4, "本編です")],
      PHRASES
    );

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe("本編です");
  });

  it("文頭に貼り付いたものを剥がす", () => {
    // 実データではこれが大半だった（883件中831件）
    const result = removeHallucinations(
      [seg(0, 5, "ヤンヤン この仕事体験、なんか全然良くない。")],
      PHRASES
    );

    expect(result.segments[0].text).toBe("この仕事体験、なんか全然良くない。");
  });

  it("文末に付いたものを剥がす", () => {
    const result = removeHallucinations(
      [seg(0, 5, "そうですね。ご視聴ありがとうございました")],
      PHRASES
    );

    expect(result.segments[0].text).toBe("そうですね。");
  });

  it("繰り返し貼り付いていても剥がす", () => {
    const result = removeHallucinations(
      [seg(0, 5, "ヤンヤン ヤンヤン なるほど。")],
      PHRASES
    );

    expect(result.segments[0].text).toBe("なるほど。");
  });

  it("文中に埋もれているものは触らない", () => {
    // 本当にその言葉を喋った可能性があり、前後の文を壊す
    const text = "さっきヤンヤンって言いましたよね。";
    const result = removeHallucinations([seg(0, 5, text)], PHRASES);

    expect(result.segments[0].text).toBe(text);
  });

  it("剥がして空になればセグメントごと落とす", () => {
    const result = removeHallucinations(
      [seg(0, 2, "ヤンヤン。"), seg(2, 4, "本編")],
      PHRASES
    );

    expect(result.segments).toHaveLength(1);
  });

  it("何を落としたか返す", () => {
    const result = removeHallucinations(
      [seg(0, 5, "ヤンヤン なるほど。"), seg(5, 8, "普通の発言")],
      PHRASES
    );

    expect(result.removed).toEqual(["ヤンヤン なるほど。"]);
  });

  it("時刻と話者は保つ", () => {
    const result = removeHallucinations(
      [seg(1.5, 3.5, "ヤンヤン そうですね。", "鉄塔")],
      PHRASES
    );

    expect(result.segments[0]).toMatchObject({
      start: 1.5,
      end: 3.5,
      speaker: "鉄塔",
      text: "そうですね。",
    });
  });
});

describe("dropStandaloneBackchannels", () => {
  const settings = DEFAULT_BACKCHANNEL_SETTINGS;

  it("相槌だけのセグメントを落とす", () => {
    const result = dropStandaloneBackchannels(
      [
        seg(0, 1, "はい。"),
        seg(1, 3, "それで思ったんですけど。"),
        seg(3, 4, "なるほど。"),
      ],
      settings
    );

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe("それで思ったんですけど。");
    expect(result.dropped).toEqual(["はい。", "なるほど。"]);
  });

  it("句点が無くても落とす", () => {
    const result = dropStandaloneBackchannels([seg(0, 1, "うん")], settings);

    expect(result.segments).toHaveLength(0);
  });

  it("読点で終わるものは残す", () => {
    // 「なんか、」は相槌ではなく次の発話の一部。消すと文が壊れる
    const result = dropStandaloneBackchannels(
      [seg(0, 1, "なんか、"), seg(1, 3, "そう、"), seg(3, 5, "でも、")],
      settings
    );

    expect(result.segments).toHaveLength(3);
  });

  it("相槌を含むだけの文は残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 3, "はい、それでいいと思います。")],
      settings
    );

    expect(result.segments).toHaveLength(1);
  });

  it("dropStandalone が false なら何もしない", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 1, "はい。")],
      { ...settings, dropStandalone: false }
    );

    expect(result.segments).toHaveLength(1);
  });

  it("時刻と話者は保つ", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 1, "はい。"), seg(1.5, 3.5, "本編です。", "あずま")],
      settings
    );

    expect(result.segments[0]).toMatchObject({
      start: 1.5,
      end: 3.5,
      speaker: "あずま",
    });
  });
});

describe("refine で相槌が整理されること", () => {
  it("繰り返しを抑えてから相槌だけの行を落とす", () => {
    // 順序が逆だと「うんうんうんうんうん」が対象語に一致せず残る
    const data = {
      language: "ja",
      segments: [
        seg(0, 2, "うんうんうんうんうん。", "鉄塔"),
        seg(2, 5, "それでですね。", "あずま"),
      ],
    };

    const result = refine(data, { merge: { enabled: false } });

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe("それでですね。");
  });
});

describe("dropStandaloneBackchannels の返事の扱い", () => {
  it("直前が疑問文なら消さない", () => {
    // 相槌ではなく返事。消すと問いが宙に浮く
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "汚い手?", "あずま"), seg(2, 3, "はい。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(2);
  });

  it("疑問文の直後でなければ消す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "汚い手だった。", "あずま"), seg(2, 3, "はい。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });

  it("疑問文の次が相槌でも、そのまた次の相槌は消す", () => {
    // 残した返事を基準に判定するので、連鎖して残り続けない
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "行った?", "あずま"), seg(2, 3, "はい。", "鉄塔"), seg(3, 4, "うん。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments.map((s) => s.text)).toEqual(["行った?", "はい。"]);
  });
});


describe("applyCorrections の適用順", () => {
  it("長い規則から先に当てる", () => {
    // 短い規則が先に当たると「バントウ」が「番頭ウ」になり、
    // 「バントウ」の規則が二度と一致しなくなる
    const result = applyCorrections(
      [seg(0, 2, "バントウとバントーとバント。")],
      [
        { from: "バント", to: "番頭", enabled: true },
        { from: "バントウ", to: "番頭", enabled: true },
        { from: "バントー", to: "番頭", enabled: true },
      ]
    );

    expect(result.segments[0].text).toBe("番頭と番頭と番頭。");
  });

  it("並び順に関わらず結果が同じ", () => {
    const rules = [
      { from: "クロード", to: "Claude", enabled: true },
      { from: "クロードコード", to: "Claude Code", enabled: true },
    ];
    const text = "クロードコードとクロード。";

    const forward = applyCorrections([seg(0, 2, text)], rules);
    const backward = applyCorrections([seg(0, 2, text)], [...rules].reverse());

    expect(forward.segments[0].text).toBe("Claude CodeとClaude。");
    expect(backward.segments[0].text).toBe(forward.segments[0].text);
  });
});

describe("繰り返しの相槌を落とす", () => {
  it("対象の語の並びだけで出来た行を落とす", () => {
    // 語形を1つずつ登録していくときりがない
    const result = dropStandaloneBackchannels(
      [
        seg(0, 2, "ふんふんふん。", "鉄塔"),
        seg(2, 4, "うんうんうんうん。", "鉄塔"),
        seg(4, 6, "そうそうそうそうそう。", "あずま"),
      ],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("相槌の語を含むだけの文は残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 3, "うんうん、それはそうですね。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });

  it("読点で終わる繰り返しは残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "そうそう、", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });

  it("読点で区切った相槌が 3 つ以上並ぶだけの行は落とす", () => {
    // #286 の公開サイトに「はい、はい、はい、」だけの行が残った。読点で終わるが
    // 次の発話の断片ではなく、相槌の勢い
    const result = dropStandaloneBackchannels(
      [
        seg(0, 2, "はい、はい、はい、", "あずま"),
        seg(2, 4, "うん、うん、うん、うん、", "鉄塔"),
        seg(4, 6, "なんか、", "あずま"),
      ],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments.map((s) => s.text)).toEqual(["なんか、"]);
  });
});

describe("笑い声を落とす", () => {
  it("「ははは。」を落とす", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "ははは。", "あずま"), seg(2, 4, "はぁはぁはぁ。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("1文字の語を並べただけでは本文を消さない", () => {
    // 「は」「へ」は笑い声として登録しているが、文の一部を消してはいけない
    const result = dropStandaloneBackchannels(
      [seg(0, 3, "へえ、それはすごい。", "鉄塔"), seg(3, 5, "はい、わかりました。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(2);
  });
});

describe("否定の相槌も落とす", () => {
  it("「いやいやいやいや。」を落とす", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "いやいやいやいや。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("「いや、」で始まる文は残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 3, "いや、それは違うと思います。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });
});

describe("区切りを挟んだ相槌も落とす", () => {
  it("読点で区切られた相槌を落とす", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "はい、はい、はい。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("促音で区切られた笑い声を落とす", () => {
    const result = dropStandaloneBackchannels(
      [
        seg(0, 2, "はっはっはっはっ。", "鉄塔"),
        seg(2, 4, "ああ、は、は、は、は。", "鉄塔"),
      ],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("相槌でない繰り返しは残す", () => {
    // 擬音や副詞。意味を持っている
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "バチバチバチバチ。", "あずま"), seg(2, 4, "どんどんどんどん。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(2);
  });

  it("読点で終わる相槌はやはり残す", () => {
    // 次の発話の一部である可能性を優先する
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "はい、はい、", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });
});

describe("統合で生まれた相槌も落とす", () => {
  it("「そう」と「そうそう」が繋がったものを落とす", () => {
    // 統合の前だけで判定すると、繋がって生まれたものが残る
    const result = refine({
      language: "ja",
      segments: [
        seg(0, 1, "そう", "あずま"),
        seg(1, 2, "そうそう", "あずま"),
        seg(3, 6, "それで本編です。", "鉄塔"),
      ],
    });

    expect(result.segments.map((s) => s.text)).toEqual(["それで本編です。"]);
  });

  it("統合で本文になったものは残す", () => {
    const result = refine({
      language: "ja",
      segments: [
        seg(0, 1, "そう", "あずま"),
        seg(1, 3, "それは面白いですね。", "あずま"),
      ],
    });

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toContain("面白い");
  });
});

describe("問いかけの直後の扱い", () => {
  it("一言の返事は残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "行ったことある?", "あずま"), seg(2, 3, "はい。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(2);
  });

  it("繰り返しは返事ではなく相槌として落とす", () => {
    // 返事としては1回で足りる。繰り返しは勢いでしかない
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "逆に?", "鉄塔"), seg(2, 3, "そうそうそう", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments.map((s) => s.text)).toEqual(["逆に?"]);
  });

  it("区切りを挟んだ繰り返しも落とす", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "そうなの?", "鉄塔"), seg(2, 3, "はい、はい、はい。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });
});

describe("笑い声の変形も落とす", () => {
  it("「うふふふ。」を落とす", () => {
    // 「ふんふんふん」と言っているものが笑い声として出てくる
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "うふふふ。", "鉄塔"), seg(2, 4, "あはは。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("1文字の語が本文を消さない", () => {
    const result = dropStandaloneBackchannels(
      [
        seg(0, 3, "あの話は面白かった。", "鉄塔"),
        seg(3, 6, "うん、そうですね、確かに。", "あずま"),
      ],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(2);
  });
});


describe("removeFillers", () => {
  const settings = DEFAULT_FILLER_SETTINGS;

  function clean(text: string): string {
    return removeFillers([seg(0, 3, text, "あずま")], settings).segments[0].text;
  }

  it("読点で挟まれた言いよどみを落とす", () => {
    expect(
      clean("AIが、その、効率化するってことを、あの、ゴールにしちゃうと、僕がその")
    ).toBe("AIが効率化するってことをゴールにしちゃうと、僕がその");
  });

  it("行頭の言いよどみを落とす", () => {
    expect(clean("なんか、そうやって、なんか、")).toBe("そうやって、");
  });

  it("続けて並んでいるものをまとめて落とす", () => {
    // 「なんか」は格助詞で終わっていないので、切れ目として読点が残る
    expect(clean("なんか、あの、あとなんか、こう、話が飛ぶんですけど。")).toBe(
      "あとなんか、話が飛ぶんですけど。"
    );
  });

  it("接続詞の重なりを1つにする", () => {
    expect(clean("で、で、Asanaっていうツールを通じて。")).toBe(
      "で、Asanaっていうツールを通じて。"
    );
  });

  it("意味を持つ語は残す", () => {
    // 読点が付いていないものは、文の一部として働いている
    expect(clean("なんか変だよね。")).toBe("なんか変だよね。");
    expect(clean("その話は面白かった。")).toBe("その話は面白かった。");
    expect(clean("まあまあの出来でした。")).toBe("まあまあの出来でした。");
  });

  it("落とした結果が空になるなら元のまま残す", () => {
    expect(clean("えー、あの、")).toBe("えー、あの、");
  });

  it("何も変わらない文はそのまま", () => {
    expect(clean("これは普通の文です。")).toBe("これは普通の文です。");
  });

  it("enabled: false なら何もしない", () => {
    const result = removeFillers([seg(0, 3, "AIが、その、効率化する")], {
      ...settings,
      enabled: false,
    });

    expect(result.segments[0].text).toBe("AIが、その、効率化する");
  });

  it("時刻と話者は保つ", () => {
    const result = removeFillers([seg(1.5, 3.5, "なんか、本編です。", "鉄塔")], settings);

    expect(result.segments[0]).toMatchObject({ start: 1.5, end: 3.5, speaker: "鉄塔" });
  });
});

describe("言いよどみを落としたあとの読点", () => {
  function clean(text: string): string {
    return removeFillers([seg(0, 3, text)], DEFAULT_FILLER_SETTINGS).segments[0].text;
  }

  it("格助詞で終わるなら読点も落とす", () => {
    // 「AIが」と「効率化する」は直接つながる。読点は言いよどみを挟むために
    // 置かれただけ
    expect(clean("AIが、その、効率化する")).toBe("AIが効率化する");
    expect(clean("ことを、あの、ゴールにする")).toBe("ことをゴールにする");
  });

  it("接続助詞で終わるなら読点を残す", () => {
    // そこが文の切れ目。落とすと「言うしまあ」になって読めなくなる
    expect(clean("とも言うし、なんていうか、まあ一重しく")).toBe(
      "とも言うし、まあ一重しく"
    );
  });

  it("「〜ので、」は切れ目として扱う", () => {
    expect(clean("使ってるんで、その、メッセージとか")).toBe(
      "使ってるんで、メッセージとか"
    );
  });
});

describe("行頭の疑問符の誤付与", () => {
  function clean(text: string): string {
    return removeFillers([seg(0, 3, text)], DEFAULT_FILLER_SETTINGS).segments[0].text;
  }

  it("「え?で、」を落とす", () => {
    // 「えー、で、」と言っているものが「え?で、」になる
    expect(clean("え?で、あと打ち合わせをしたときに。")).toBe(
      "で、あと打ち合わせをしたときに。"
    );
  });

  it("本物の問いかけは残す", () => {
    expect(clean("え?本当にそうなんですか?")).toBe("え?本当にそうなんですか?");
    expect(clean("え?それは知らなかった。")).toBe("え?それは知らなかった。");
  });
});

describe("統合の上限と文の切れ目", () => {
  it("上限に達していても、文の途中なら繋ぐ", () => {
    // 上限をそのまま切れ目にすると語の途中で割れる
    const segments = [
      seg(0, 9, "あ".repeat(190) + "だんだん良くなってきて、だ", "あずま"),
      seg(9, 12, "いぶ周りにお勧めできる感じ。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(1);
    expect(result[0].text).toContain("だんだん良くなってきて、だいぶ周りに");
  });

  it("句点で終わっていれば上限で切る", () => {
    const segments = [
      seg(0, 9, "あ".repeat(190) + "ここで終わります。", "あずま"),
      seg(9, 12, "次の話です。", "あずま"),
    ];

    const result = mergeSegments(segments);

    expect(result).toHaveLength(2);
  });
});


describe("removeEmbeddedBackchannels", () => {
  const settings = DEFAULT_BACKCHANNEL_SETTINGS;

  function clean(text: string): string {
    return removeEmbeddedBackchannels([seg(0, 5, text)], settings).segments[0].text;
  }

  it("文の途中に埋まった相槌を落とす", () => {
    // 話者判定が揺れると、相手の相槌が長い発話の中に取り込まれる。
    // 行全体としては相槌でないので、行単位の判定では見えなかった
    expect(
      clean("だからね、絶対忘れちゃうんですよ。うん。っていうことが私の悩みで。")
    ).toBe("だからね、絶対忘れちゃうんですよ。っていうことが私の悩みで。");
  });

  it("続けて並んでいるものをまとめて落とす", () => {
    expect(clean("紙のノートでつけてみたりとか。うん。うん。もっと前からか。")).toBe(
      "紙のノートでつけてみたりとか。もっと前からか。"
    );
  });

  it("読点で続くものは残す", () => {
    // 「うん、そうだね」の「うん」は文の一部。消すと意味が変わる
    expect(clean("そうですね。うん、そうだね。それはある。")).toBe(
      "そうですね。うん、そうだね。それはある。"
    );
  });

  it("行頭の相槌は残す", () => {
    // 行頭は「その行が相槌で始まる」だけで、行単位の判定の担当
    expect(clean("はい。わかりました。")).toBe("はい。わかりました。");
  });

  it("全部消えるなら元のまま残す", () => {
    // 行全体が相槌なら、行単位の判定が落とす
    expect(clean("うん。")).toBe("うん。");
  });

  it("繰り返しは1つに減る", () => {
    // 「はい。はい。」は残った1つを行単位の判定が落とす
    expect(clean("はい。はい。")).toBe("はい。");
  });

  it("相槌でない短文は残す", () => {
    expect(clean("わかった。それで。次に行こう。")).toBe("わかった。それで。次に行こう。");
  });

  it("時刻と話者は保つ", () => {
    const result = removeEmbeddedBackchannels(
      [seg(1.5, 5.5, "本編です。うん。続きです。", "あずま")],
      settings
    );

    expect(result.segments[0]).toMatchObject({
      start: 1.5,
      end: 5.5,
      speaker: "あずま",
    });
  });

  it("dropStandalone が false なら何もしない", () => {
    const result = removeEmbeddedBackchannels(
      [seg(0, 5, "本編です。うん。続きです。")],
      { ...settings, dropStandalone: false }
    );

    expect(result.segments[0].text).toBe("本編です。うん。続きです。");
  });
});

describe("うなりも相槌として落とす", () => {
  it("「うむむむむ。」を落とす", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 2, "うむむむむむむ。", "鉄塔"), seg(2, 4, "はい、はい、はい、はい。", "鉄塔")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(0);
  });

  it("「うむ」で始まる文は残す", () => {
    const result = dropStandaloneBackchannels(
      [seg(0, 3, "うむ、それは違うと思う。", "あずま")],
      DEFAULT_BACKCHANNEL_SETTINGS
    );

    expect(result.segments).toHaveLength(1);
  });
});

describe("相槌が連なった行", () => {
  it("文中の相槌を落として全部が相槌になったら、行ごと落とす", () => {
    // 「はい、はい、はい、はい。なるほど。」から「なるほど。」が消えると、
    // 残るのは相槌だけになる
    const result = refine({
      language: "ja",
      segments: [
        seg(0, 3, "本編の話です。", "あずま"),
        seg(4, 6, "はい、はい、はい、はい。なるほど。", "鉄塔"),
        seg(7, 10, "続きの話です。", "あずま"),
      ],
    });

    expect(result.segments.map((s) => s.text)).toEqual([
      "本編の話です。",
      "続きの話です。",
    ]);
  });

  it("本文が残るなら行は残す", () => {
    const result = refine({
      language: "ja",
      segments: [seg(0, 5, "はい。それは面白いですね。", "鉄塔")],
    });

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toContain("面白い");
  });
});

describe("applyCorrections: 規則が連鎖する場合", () => {
  it("短い規則が作った文字列に、長い規則が当たる", () => {
    // #281 で校正の修正が丸ごと効いていなかった。生の本文は「テンプのさえ」で、
    // 長い規則の from は「天賦のさえ」。長いほうを先に当てても本文はまだ
    // 「テンプ」なので一致せず、そのあと「テンプ → 天賦」が当たって終わっていた
    const result = applyCorrections(
      [{ start: 0, end: 5, text: "私のテンプのさえだったかもしれない" }],
      [
        { from: "テンプ", to: "天賦", enabled: true },
        {
          from: "私の天賦のさえだったかもしれない",
          to: "私の天賦の才だったかもしれない",
          enabled: true,
        },
      ]
    );

    expect(result.segments[0].text).toBe("私の天賦の才だったかもしれない");
  });

  it("循環する規則でも止まる", () => {
    const result = applyCorrections(
      [{ start: 0, end: 5, text: "あいうえお" }],
      [
        { from: "あいう", to: "かきく", enabled: true },
        { from: "かきく", to: "あいう", enabled: true },
      ]
    );

    // どちらかで止まっていればよい。無限に回らないことが要点
    expect(["あいうえお", "かきくえお"]).toContain(result.segments[0].text);
  });

  it("繰り返しても回数は二重に数えない", () => {
    const result = applyCorrections(
      [{ start: 0, end: 5, text: "テストです" }],
      [{ from: "テスト", to: "試験", enabled: true }]
    );

    expect(result.applied[0].count).toBe(1);
  });
});

describe("この回かぎりの修正（場所つき）", () => {
  const line = (start: number, text: string): TranscriptSegment => ({
    start,
    end: start + 5,
    text,
  });

  it("古い形の規則を、本文を変えずに場所つきへ書き直す", () => {
    const segments = [
      line(0, "集中して不安って開発する。"),
      line(10, "鉱山トレーニングみたいな感じ。"),
      line(20, "パニック障害とか不安障害とか。"),
    ];
    const legacy = [
      { from: "不安", to: "ぶあー", enabled: true, note: "擬態語" },
      // 連鎖。別々の校正が順に足したもの
      { from: "鉱山", to: "高山", enabled: true },
      { from: "高山", to: "高地", enabled: true },
    ];

    const before = applyCorrections(segments, legacy).segments.map((s) => s.text);
    const result = applyEpisodeCorrections(segments, legacy);

    expect(result.segments.map((s) => s.text)).toEqual(before);
    expect(result.unmatched).toEqual([]);

    // 連鎖は 1 つの修正に畳まれる
    expect(result.rules.map((r) => `${r.from}→${r.to}`)).toEqual([
      "不安→ぶあー",
      "鉱山→高地",
      "不安→ぶあー",
    ]);
    expect(result.rules.every((r) => r.anchor)).toBe(true);
    expect(result.rules[0].note).toBe("擬態語");

    // 書き直したものをもう一度通しても同じ結果になる（保存して読み直した状態）
    const again = applyEpisodeCorrections(segments, result.rules);
    expect(again.segments.map((s) => s.text)).toEqual(before);
    expect(again.rules).toEqual(result.rules);
  });

  it("挿入だけ・削除だけの直しも、空でない from と to になる", () => {
    const segments = [line(0, "先も話したと思うんですけど。"), line(10, "深井 そうなんですよ。")];
    const legacy = [
      { from: "先も話したと思う", to: "先も話したとおりだと思う", enabled: true },
      { from: "深井 そう", to: "そう", enabled: true },
    ];

    const result = applyEpisodeCorrections(segments, legacy);

    expect(result.segments.map((s) => s.text)).toEqual([
      "先も話したとおりだと思うんですけど。",
      "そうなんですよ。",
    ]);
    expect(result.rules.every((r) => r.from !== "" && r.to !== "")).toBe(true);
  });

  it("前後の文字まで一致しなければ当てない", () => {
    // 取り直しで、同じ時刻の本文が最初から正しくなった
    const rule = {
      from: "喜劇",
      to: "悲劇",
      enabled: true,
      anchor: { start: 0, end: 5, before: "喜劇か", after: "が定まる" },
    };

    const result = applyEpisodeCorrections([line(0, "喜劇か悲劇かが定まる。")], [rule]);

    expect(result.segments[0].text).toBe("喜劇か悲劇かが定まる。");
    expect(result.unmatched).toEqual([rule]);
  });

  it("同じ語が同じ行に 2 つあっても、決めた 1 箇所だけに当たる", () => {
    const rule = {
      from: "コード",
      to: "高度",
      enabled: true,
      anchor: { start: 0, end: 5, before: "わー、", after: "だな。" },
    };

    const result = applyEpisodeCorrections(
      [line(0, "コードを見せたら、わー、コードだな。って。")],
      [rule]
    );

    expect(result.segments[0].text).toBe("コードを見せたら、わー、高度だな。って。");
  });

  it("時刻の離れた行には当たらない", () => {
    const rule = {
      from: "コード",
      to: "高度",
      enabled: true,
      anchor: { start: 0, end: 5, before: "", after: "だな。" },
    };

    const result = applyEpisodeCorrections(
      [line(0, "そうですね。"), line(600, "コードだな。")],
      [rule]
    );

    expect(result.segments[1].text).toBe("コードだな。");
    expect(result.unmatched).toHaveLength(1);
  });

  it("統合の境界が動いて行の時刻が変わっても、重なっていれば当たる", () => {
    const rule = {
      from: "経電数",
      to: "ケイデンス",
      enabled: true,
      anchor: { start: 12, end: 17, before: "これ", after: "って" },
    };

    // 前の行と繋がって 1 行になった
    const result = applyEpisodeCorrections(
      [line(0, "回転数だけはセンサーが要る。"), { start: 6, end: 17, text: "測れないから。これ経電数って言うんですけど。" }],
      [rule]
    );

    expect(result.segments[1].text).toBe("測れないから。これケイデンスって言うんですけど。");
  });

  it("無効にした修正は当てず、失効にも数えない", () => {
    const rule = {
      from: "コード",
      to: "高度",
      enabled: false,
      anchor: { start: 0, end: 5, before: "", after: "だな。" },
    };

    const result = applyEpisodeCorrections([line(0, "コードだな。")], [rule]);

    expect(result.segments[0].text).toBe("コードだな。");
    expect(result.unmatched).toEqual([]);
    expect(result.rules).toEqual([rule]);
  });

  it("届いた修正は長いものから場所を決め、to が from を含んでも繰り返さない", () => {
    const segments = [line(0, "先も話したと思う。バントウに頼んだ。")];

    const result = anchorIncomingCorrections(segments, [
      { from: "バント", to: "番頭" },
      { from: "バントウ", to: "番頭" },
      { from: "話したと", to: "話したとおりだと" },
    ]);

    expect(result.segments[0].text).toBe("先も話したとおりだと思う。番頭に頼んだ。");
    expect(result.rules.map((r) => r.from)).toEqual(["バントウ", "話したと"]);
    expect(result.unmatched.map((r) => r.from)).toEqual(["バント"]);

    // 保存した順に当て直すと同じ本文になる
    const replay = applyEpisodeCorrections(segments, result.rules);
    expect(replay.segments[0].text).toBe(result.segments[0].text);
    expect(replay.unmatched).toEqual([]);
  });

  it("at のある修正は、時刻が隣り合う行には当たらない", () => {
    // #281 で起きた。次の行を直す修正が、直前の行の正しい「悲劇」まで変えた
    const segments: TranscriptSegment[] = [
      { start: 3072, end: 3081, text: "そこで悲しんだら、やっぱなんか悲劇になっちゃうんで。" },
      { start: 3081, end: 3086, text: "確かに、リアクションで悲劇か悲劇かが定まる。" },
    ];

    const result = anchorIncomingCorrections(segments, [
      { from: "で悲劇", to: "で喜劇", at: { start: 3081, end: 3086 } },
    ]);

    expect(result.segments.map((s) => s.text)).toEqual([
      "そこで悲しんだら、やっぱなんか悲劇になっちゃうんで。",
      "確かに、リアクションで喜劇か悲劇かが定まる。",
    ]);
    expect(result.rules).toHaveLength(1);
  });

  it("at の時刻に重なる行が無ければ、どこにも当てない", () => {
    const result = anchorIncomingCorrections([line(0, "わー、コードだな。")], [
      { from: "コード", to: "高度", at: { start: 600, end: 605 } },
    ]);

    expect(result.rules).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
  });

  it("refine は辞書のあとに、この回かぎりの修正を決めた場所へ当てる", () => {
    const { data, episode } = refineDetailed(
      { segments: [line(0, "クロードにコードを見せた。"), line(10, "わー、コードだな。")] },
      {
        merge: { enabled: false, maxGapSec: null, maxDurationSec: 10, maxChars: 200 },
        corrections: [{ from: "クロード", to: "Claude", enabled: true }],
        episodeCorrections: [
          {
            from: "コード",
            to: "高度",
            enabled: true,
            anchor: { start: 10, end: 15, before: "わー、", after: "だな。" },
          },
        ],
      }
    );

    expect(data.segments.map((s) => s.text)).toEqual([
      "Claudeにコードを見せた。",
      "わー、高度だな。",
    ]);
    expect(episode.applied).toBe(1);
  });
});

describe("normalizeRestartMarks", () => {
  it("文中の言い直しの印を読点にする", () => {
    const { segments, changed } = normalizeRestartMarks([
      seg(0, 2, "じっくり長い-- 長い時間かけて", "鉄塔"),
      seg(2, 4, "全部MCP経由でしか動か--動けません", "あずま"),
      seg(4, 6, "プロジェクトを- 管理してくれる", "あずま"),
    ]);

    expect(segments.map((s) => s.text)).toEqual([
      "じっくり長い、長い時間かけて",
      "全部MCP経由でしか動か、動けません",
      "プロジェクトを、管理してくれる",
    ]);
    expect(changed).toBe(3);
  });

  it("行末の言いさしは「…」、行頭の印は落とす", () => {
    const { segments } = normalizeRestartMarks([
      seg(0, 2, "それはちょっと-", "あずま"),
      seg(2, 4, "--そうですね。", "鉄塔"),
    ]);

    expect(segments.map((s) => s.text)).toEqual(["それはちょっと…", "そうですね。"]);
  });

  it("日本語の後なら、続きが英字でも読点にする", () => {
    // 辞書が「BANT」を「番頭」に直すのは印を直した後なので、ここで落とさないと残る
    const { segments } = normalizeRestartMarks([seg(0, 2, "その番頭、ミット-- BANTとか", "鉄塔")]);

    expect(segments[0].text).toBe("その番頭、ミット、BANTとか");
  });

  it("読点の後の印は読点を重ねない", () => {
    const { segments } = normalizeRestartMarks([seg(0, 2, "あの、-- そうです", "あずま")]);

    expect(segments[0].text).toBe("あの、そうです");
  });

  it("英数字に挟まれたハイフンは触らない", () => {
    const input = [seg(0, 2, "GPT-4 と T-shirt の話。Claude -- Code", "あずま")];
    const { segments, changed } = normalizeRestartMarks(input);

    expect(segments[0].text).toBe("GPT-4 と T-shirt の話。Claude -- Code");
    expect(changed).toBe(0);
  });
});
