import { envForShow, episodeRef, getShows } from "../services/shows";
import { Hono } from "hono";
import { AwsClient } from "aws4fetch";
import type {
  Env,
  EpisodeMeta,
  TranscriptionQueueResponse,
  TranscriptionQueueItem,
  UploadUrlResponse,
  TranscriptData,
  GlossaryData,
  GlossaryTerm,
} from "../types";
import {
  listAllEpisodes,
  findEpisodeBySlug,
  saveEpisodeMeta,
  getIndex,
  saveIndex,
  createPresignedUrl,
  syncPublishedIndex,
} from "../services/r2";
import {
  anchorIncomingCorrections,
  getRawTranscript,
  refineAndSave,
  refineDetailed,
  resolveSpeakerTracks,
  saveRefined,
  toRefineOptions,
  transcriptKeys,
} from "../services/transcript-refine";
import { validateTranscriptData } from "../services/vtt";
import { CORRECTION_SOURCES, type CorrectionSource } from "../types";
import { triggerWebRebuild } from "../services/deploy";
import {
  DEFAULT_HALLUCINATION_SETTINGS,
  DEFAULT_REFINE_SETTINGS,
  isLeadingLabel,
} from "../services/transcript-refine";
import { generateImpression } from "../services/episode-impression";
import { convertToVtt } from "../services/vtt";
import { tracksKey } from "./upload";

/**
 * ソフトロックのタイムアウト時間（1時間）
 */
const LOCK_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * ロックが有効かどうかを判定
 */
function isLockValid(lockedAt: string | null | undefined): boolean {
  if (!lockedAt) {
    return false;
  }
  const lockTime = new Date(lockedAt).getTime();
  const now = Date.now();
  return now - lockTime < LOCK_TIMEOUT_MS;
}

/**
 * キュー候補のエピソードを取得する
 *
 * 全エピソードの meta.json を読むと Worker のリソース制限 (Error 1102) に達する
 * ため、index.json の transcriptionQueueIds に載っているものだけを読む。
 * インデックスが未構築の場合に限り全件走査し、その結果でインデックスを初期化する。
 */
async function getQueueCandidates(env: Env): Promise<EpisodeMeta[]> {
  const index = await getIndex(env);

  if (index.transcriptionQueueIds !== undefined) {
    const found = await Promise.all(
      index.transcriptionQueueIds.map((id) => findEpisodeBySlug(env, id))
    );
    return found.filter((meta): meta is EpisodeMeta => meta !== null);
  }

  // 未構築: 一度だけ全件走査してインデックスを作る
  const allEpisodes = await listAllEpisodes(env);
  const queued = allEpisodes.filter(
    (meta) =>
      meta.transcribeStatus === "pending" || meta.transcribeStatus === "transcribing"
  );

  const current = await getIndex(env);
  current.transcriptionQueueIds = queued.map((meta) => meta.id);
  await saveIndex(env, current);

  console.log(
    `[transcription-queue] Built transcriptionQueueIds from a full scan: ` +
      `${queued.length} episode(s) waiting`
  );

  return queued;
}

/**
 * 文字起こしキュー用ルート（/api/transcription/* にマウント）
 */
const transcriptionQueue = new Hono<{ Bindings: Env }>();

/**
 * GET /api/transcription/queue - 文字起こし待ちエピソードを取得（読み取り専用）
 *
 * クエリパラメータ:
 * - limit: 取得件数（デフォルト: 1、最大: 10）
 */
/**
 * 番組 1 つぶんの、いま取れる文字起こし待ち
 */
async function collectQueueItems(env: Env, limit: number): Promise<TranscriptionQueueItem[]> {
  const candidates = await getQueueCandidates(env);
  const queueItems: TranscriptionQueueItem[] = [];
  const index = await getIndex(env);
  const settings = index.podcast.transcriptRefine;

  for (const meta of candidates) {
    if (queueItems.length >= limit) {
      break;
    }

    // pending または transcribing でロックが無効なエピソードのみ取得
    const isPendingOrTranscribing = meta.transcribeStatus === "pending" || meta.transcribeStatus === "transcribing";
    if (isPendingOrTranscribing && !isLockValid(meta.transcriptionLockedAt)) {
      const item: TranscriptionQueueItem = {
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        audioUrl: meta.audioUrl,
        sourceAudioUrl: meta.sourceAudioUrl,
        duration: meta.duration,
        lockedAt: meta.transcriptionLockedAt || "",
        // 冒頭の要約を initial_prompt に足すのに使う。その回で出てくる語を
        // 渡しておくと固有名詞の精度が上がる
        description: meta.description || "",
        // 参考リンクのタイトルは、その回に出る固有名詞の綴りの根拠になる
        referenceLinks: (meta.referenceLinks || []).filter((link) => link.title?.trim()),
        // 学習済みの行頭ラベル。文字起こし側が Whisper の出力から剥がす
        hallucinationLabels: [
          ...new Set([
            ...DEFAULT_HALLUCINATION_SETTINGS.leadingLabels,
            ...(settings?.hallucination?.leadingLabels ?? []),
          ]),
        ],
        // すでに文字起こしがあるなら取り直し。通知の宛先を絞るのに使う
        isRetranscribe: Boolean(meta.transcriptUrl),
      };

      // 話者の割り当ては常に渡す。
      //
      // トラックの zip は管理画面から上げるほかに、文字起こし側が Nextcloud から
      // 探してくる経路もある。tracksUploadedAt があるときだけ渡していたため、
      // 自動で見つけた回の話者が「Track 1」のまま公開されていた。
      item.speakerTracks = resolveSpeakerTracks(meta.speakerTracks, settings);
      item.simultaneousUntilSec = settings?.simultaneousUntilSec ?? null;

      // 管理画面から上げた zip があれば、その URL も渡す
      if (meta.tracksUploadedAt) {
        const signed = await createPresignedUrl(env, tracksKey(meta.storageKey), {
          method: "GET",
        });
        item.tracksZipUrl = signed.url;
      }

      queueItems.push(item);
    }
  }

  return queueItems;
}

transcriptionQueue.get("/queue", async (c) => {
  const limitParam = c.req.query("limit");
  const limit = Math.min(Math.max(parseInt(limitParam || "1", 10) || 1, 1), 10);

  const queueItems = await collectQueueItems(c.env, limit);

  // あとから作った番組のぶんも続けて出す（もとからある番組が先）。
  //
  // 頼まれたときだけ出す（?shows=1）。番組を知らない文字起こしマシンに渡すと、Image Cast の
  // 宛先に完了の通知を送ったり、Image Cast の収録フォルダからトラックを探したりしてしまう。
  //
  // id は「番組ID~エピソードID」にして返す。受け取った側は、今までどおり
  // /api/episodes/{id}/... を呼べば、その番組のエピソードに届く（index.ts が振り分ける）
  if (c.req.query("shows") === "1" && !c.env.SHOW_ID) {
    const { shows } = await getShows(c.env);
    for (const show of shows) {
      if (queueItems.length >= limit) break;
      const showEnv = envForShow(c.env, show);
      const items = await collectQueueItems(showEnv, limit - queueItems.length);
      for (const item of items) {
        queueItems.push({
          ...item,
          id: episodeRef(show.id, item.id),
          show: { id: show.id, title: show.title, websiteUrl: showEnv.WEBSITE_URL },
        });
      }
    }
  }

  const response: TranscriptionQueueResponse = {
    episodes: queueItems,
  };

  return c.json(response);
});

/**
 * エピソード文字起こし関連ルート（/api/episodes/* にマウント）
 */
const transcriptionEpisodes = new Hono<{ Bindings: Env }>();

/**
 * GET /api/episodes/:id/audio-url - 音声ファイルダウンロード用URL発行
 *
 * R2にファイルがある場合はPresigned URL、外部参照の場合はsourceAudioUrlを返す
 */
transcriptionEpisodes.get("/:id/audio-url", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    // R2に音声ファイルがある場合はPresigned URLを発行
    if (meta.audioUrl) {
      const r2 = new AwsClient({
        accessKeyId: c.env.R2_ACCESS_KEY_ID,
        secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
      });

      const key = `episodes/${meta.storageKey}/audio.mp3`;
      const url = new URL(
        `https://${c.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${c.env.R2_BUCKET_NAME}/${c.env.R2_KEY_PREFIX ?? ""}${key}`
      );
      url.searchParams.set("X-Amz-Expires", "3600");

      const signed = await r2.sign(
        new Request(url, {
          method: "GET",
        }),
        { aws: { signQuery: true } }
      );

      return c.json({
        downloadUrl: signed.url,
        expiresIn: 3600,
        source: "r2",
      });
    }

    // 外部参照の音声URLがある場合はそのまま返す
    if (meta.sourceAudioUrl) {
      return c.json({
        downloadUrl: meta.sourceAudioUrl,
        expiresIn: null,
        source: "external",
      });
    }

    // どちらもない場合はエラー
    return c.json({ error: "Audio file not available" }, 400);
  } catch {
    return c.json({ error: "Episode not found" }, 404);
  }
});

/**
 * GET /api/episodes/:id/tracks-url - 話者トラック zip のダウンロード URL 発行
 *
 * 文字起こしワーカーがキュー経由以外で取りに来る場合（欠落箇所の調査など）に使う。
 */
transcriptionEpisodes.get("/:id/tracks-url", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    if (!meta.tracksUploadedAt) {
      return c.json({ error: "話者トラックがアップロードされていません" }, 400);
    }

    const signed = await createPresignedUrl(c.env, tracksKey(meta.storageKey), {
      method: "GET",
    });

    return c.json({ downloadUrl: signed.url, expiresIn: signed.expiresIn });
  } catch (err) {
    console.error(`[tracks-url] Error for episode ${id}:`, err);
    return c.json({ error: "Episode not found" }, 404);
  }
});

/**
 * POST /api/episodes/:id/transcript/upload-url - 文字起こし生データのアップロード用Presigned URL発行
 */
transcriptionEpisodes.post("/:id/transcript/upload-url", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    // pending または transcribing 状態のみ許可
    if (meta.transcribeStatus !== "pending" && meta.transcribeStatus !== "transcribing") {
      return c.json({ error: "Episode is not in pending or transcribing status" }, 400);
    }

    // 既定は整形の入力（transcript.raw.json）。統合や誤字修正はこれを入力に
    // Worker 側で行い、公開用の transcript.json / transcript.vtt を別に書き出す。
    //
    // kind=whisper なら Whisper の直出力の置き場を返す。こちらは読まないが、
    // 認識の精度が上がったときに音声からやり直さずに済むよう残しておく
    const kind = c.req.query("kind");
    const keys = transcriptKeys(meta.storageKey);

    const signed = await createPresignedUrl(
      c.env,
      kind === "whisper" ? keys.whisper : keys.raw,
      { method: "PUT", contentType: "application/json" }
    );

    const response: UploadUrlResponse = {
      uploadUrl: signed.url,
      expiresIn: signed.expiresIn,
    };

    return c.json(response);
  } catch {
    return c.json({ error: "Episode not found" }, 404);
  }
});

/**
 * POST /api/episodes/:id/transcription-lock - 文字起こしロックを取得
 *
 * エピソードの処理を開始する前にロックを取得する
 */
transcriptionEpisodes.post("/:id/transcription-lock", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    // pending または transcribing 状態のみ許可
    if (meta.transcribeStatus !== "pending" && meta.transcribeStatus !== "transcribing") {
      return c.json({ error: "Episode is not in pending or transcribing status" }, 400);
    }

    // 既にロック済みの場合はエラー
    if (isLockValid(meta.transcriptionLockedAt)) {
      return c.json({ error: "Episode is already locked" }, 409);
    }

    // ロックを取得し、transcribeStatus を transcribing に更新
    const now = new Date().toISOString();
    meta.transcriptionLockedAt = now;
    meta.transcribeStatus = "transcribing";
    await saveEpisodeMeta(c.env, meta);

    return c.json({
      success: true,
      lockedAt: now,
      episode: {
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        audioUrl: meta.audioUrl,
        duration: meta.duration,
      },
    });
  } catch {
    return c.json({ error: "Episode not found" }, 404);
  }
});

/**
 * DELETE /api/episodes/:id/transcription-lock - 文字起こしロックを解除
 *
 * 処理失敗時にロックを手動解除するためのエンドポイント
 */
transcriptionEpisodes.delete("/:id/transcription-lock", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    // ロックを解除
    meta.transcriptionLockedAt = null;
    await saveEpisodeMeta(c.env, meta);

    return c.json({ success: true });
  } catch {
    return c.json({ error: "Episode not found" }, 404);
  }
});

/**
 * POST /api/episodes/:id/transcript/reprocess - 整形をやり直す
 *
 * Whisper の生出力から統合と誤字修正をかけ直す。文字起こし自体は再実行しないので、
 * 辞書や統合条件を変えたときに即座に反映できる。
 */
transcriptionEpisodes.post("/:id/transcript/reprocess", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const index = await getIndex(c.env);
    const result = await refineAndSave(
      c.env,
      meta,
      index.podcast.transcriptRefine
    );

    if (!result) {
      return c.json({ error: "No transcript available to reprocess" }, 400);
    }

    await saveEpisodeMeta(c.env, meta);

    // 公開済みなら公開サイトの文字起こしも作り直す
    if (meta.publishStatus === "published") {
      await triggerWebRebuild(c.env);
    }

    return c.json({
      success: true,
      segments: result.segments,
      applied: result.applied,
    });
  } catch (err) {
    console.error(`[transcript/reprocess] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to reprocess transcript" }, 500);
  }
});

/**
 * POST /api/episodes/:id/transcript/corrections - 校正で見つかった修正を登録する
 *
 * 文字起こしを回すマシンが、ローカルの claude に校正させた結果を送ってくる。
 * 本文をそのまま書き換えるのではなく**置換規則**として受け取り、番組全体に効くもの
 * （`general`）は**提案として溜め**、この回かぎりのものはエピソードに保存する。
 * 辞書には自動で入れない。人が管理画面で承認したものだけが効く。
 *
 * こうしておくと、整形をやり直しても修正が残る。辞書は次回以降の文字起こしにも
 * 自動で効くので、同じ誤りを毎回直さずに済む。
 *
 * この回かぎりの修正は、**いまの本文のどこに当たるかを決めて**保存する。`at`
 * （行の時刻）があればその行だけ、無ければいまの本文で当たる全箇所。回全体の
 * 文字列置換として持っていた頃は、取り直しをまたいで規則が積み上がり、正しい本文を
 * 壊した（#281 の「喜劇か悲劇か」が「悲劇か悲劇か」に、「不安障害」が「ぶあー障害」に）。
 */
transcriptionEpisodes.post("/:id/transcript/corrections", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const body = await c.req.json<{
      corrections?: Array<{
        from?: unknown;
        to?: unknown;
        note?: unknown;
        general?: unknown;
        occurrences?: unknown;
        // 出どころ（glossary / review / readback / human）
        source?: unknown;
        // 当てる行の時刻。無ければ、いまの本文で当たる全箇所
        at?: { start?: unknown; end?: unknown };
      }>;
      // 文字起こし側がこの回で繰り返し見つけた、行頭の架空の話者ラベル（「深井」）。
      // 番組の設定に足して、次の回からは 1 回しか出なくても剥がせるようにする
      leadingLabels?: unknown;
    }>();

    const incoming = Array.isArray(body.corrections) ? body.corrections : [];
    const incomingLabels = Array.isArray(body.leadingLabels)
      ? body.leadingLabels.filter(isLeadingLabel).map((l) => l.trim())
      : [];

    const rules = incoming
      .filter(
        (r): r is {
          from: string;
          to: string;
          note?: string;
          general?: boolean;
          occurrences?: number;
          source?: unknown;
          at?: { start?: unknown; end?: unknown };
        } =>
          typeof r.from === "string" &&
          typeof r.to === "string" &&
          r.from.trim() !== "" &&
          r.to.trim() !== "" &&
          r.from !== r.to
      )
      .map((r) => ({
        from: r.from.trim(),
        to: r.to.trim(),
        note: typeof r.note === "string" ? r.note : undefined,
        general: r.general === true,
        occurrences: typeof r.occurrences === "number" ? r.occurrences : 0,
        source: CORRECTION_SOURCES.includes(r.source as CorrectionSource)
          ? (r.source as CorrectionSource)
          : undefined,
        at:
          typeof r.at?.start === "number" &&
          typeof r.at?.end === "number" &&
          Number.isFinite(r.at.start) &&
          Number.isFinite(r.at.end)
            ? { start: r.at.start, end: r.at.end }
            : undefined,
      }));

    const index = await getIndex(c.env);
    const settings =
      index.podcast.transcriptRefine ?? DEFAULT_REFINE_SETTINGS;

    // 番組全体に効きそうなものは**提案として溜める**。自動では辞書に入れない。
    //
    // 辞書は公開済みの全エピソードに効くので、機械の判断で足すと文章を壊す。
    // 実際に `メール → mail` と `短期 → 短気` が入り、「メールフォーム」と
    // 「短期的には」まで置き換わった。人が見て承認したものだけを入れる。
    const known = new Set(settings.corrections.map((r) => `${r.from}\u0000${r.to}`));
    const proposals = [...(settings.proposals ?? [])];
    const proposed = new Set(proposals.map((p) => `${p.from}\u0000${p.to}`));
    let added = 0;

    for (const rule of rules.filter((r) => r.general)) {
      const key = `${rule.from}\u0000${rule.to}`;
      if (known.has(key) || proposed.has(key)) continue;

      proposed.add(key);
      proposals.push({
        from: rule.from,
        to: rule.to,
        note: rule.note,
        episodeId: meta.id,
        occurrences: rule.occurrences ?? 0,
        proposedAt: new Date().toISOString(),
      });
      added += 1;
    }

    // 行頭のラベルは審査なしで足す。置換規則と違って本文を書き換えず、
    // 「名前＋空白」で始まる行の名前だけを剥がすので、被害の範囲が狭い
    const hallucination = settings.hallucination ?? DEFAULT_HALLUCINATION_SETTINGS;
    const knownLabels = new Set(hallucination.leadingLabels ?? []);
    const newLabels = incomingLabels.filter((l) => !knownLabels.has(l));

    if (added > 0 || newLabels.length > 0) {
      index.podcast.transcriptRefine = {
        ...settings,
        proposals,
        hallucination: {
          ...hallucination,
          leadingLabels: [...(hallucination.leadingLabels ?? []), ...new Set(newLabels)],
        },
      };
      await saveIndex(c.env, index);
    }

    // ラベルの登録だけなら、整形のやり直しは要らない（文字起こし側が既に剥がしている）
    if (rules.length === 0) {
      return c.json({
        success: true,
        proposed: 0,
        episodeRules: (meta.transcriptCorrections ?? []).length,
        leadingLabelsAdded: newLabels.length,
        segments: 0,
      });
    }

    // その回の修正。
    //
    // `general` が立っていても、その回では効かせる。番組全体に効かせてよいかは
    // 別の判断で、承認を待つのは辞書に入れるかどうかだけ。校正は「この回では
    // そう直すのが適切」と判定して挙げてきているので、待たせる理由がない。
    //
    // 保存する前に、いまの本文のどこに当たるかを決める。
    //
    // 校正は公開中の本文（既にある修正まで当たったもの）を読んで直しを挙げてくるので、
    // from はその本文から探す。当たる場所の無いものは保存しない。同じ本文に校正を
    // もう一度回すと前回と同じ直しが届くが、その from はもう本文に無いので自然に落ちる。
    //
    // 既にある修正は残す。校正は回すたびに拾うものが変わるので、入れ替えると前回の
    // 校正が見つけたものや手で足したものが消える。取り直しで本文が変わったときの
    // 整理は、新しい生データが届いたとき（transcription-complete）にやる
    const raw = await getRawTranscript(c.env, meta.storageKey);
    if (!raw || !validateTranscriptData(raw)) {
      return c.json({ error: "No transcript available to correct" }, 400);
    }

    const settingsNow = index.podcast.transcriptRefine;
    const current = refineDetailed(raw, toRefineOptions(settingsNow, meta));
    const anchored = anchorIncomingCorrections(current.episode.segments, rules);

    for (const miss of anchored.unmatched) {
      console.log(`[transcript/corrections] 当たる場所がありません: ${miss.from} → ${miss.to}`);
    }

    const merged = [...current.episode.rules, ...anchored.rules];
    meta.transcriptCorrections = merged.length > 0 ? merged : null;

    const result = await saveRefined(c.env, meta, raw, settingsNow);

    await saveEpisodeMeta(c.env, meta);

    if (meta.publishStatus === "published") {
      await triggerWebRebuild(c.env);
    }

    return c.json({
      success: true,
      proposed: added,
      episodeRules: merged.length,
      // 今回届いたうち、場所が決まって保存した数と、当たる場所が無く捨てた数
      anchored: anchored.rules.length,
      unmatched: anchored.unmatched.length,
      leadingLabelsAdded: newLabels.length,
      segments: result.segments,
      // 前の本文と何行違うか。何も変わらなかったときに分かるように返す
      changed: result.changed,
    });
  } catch (err) {
    console.error(`[transcript/corrections] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to register corrections" }, 500);
  }
});

/**
 * POST /api/transcription/reprocess-all - 全エピソードの整形をやり直す
 *
 * 辞書を育てたときに過去のエピソードへ一括で反映するために使う。エピソード数が
 * 多いとリソース制限に当たるため、対象を index.json に積んで Cron に少しずつ
 * 処理させる（予約公開やフィード再生成と同じやり方）。
 */
transcriptionQueue.post("/reprocess-all", async (c) => {
  const index = await getIndex(c.env);

  // 対象は公開済みエピソード（index.json に載っているもの）。公開サイトに出ている
  // 文字起こしを作り直すのが目的で、未公開のものは公開前に個別に再処理すればよい。
  // 全件を走査すると Worker のリソース制限に当たるため、ここでは index だけを見る。
  const targets = index.episodes.map((ep) => ep.id);

  index.transcriptReprocessIds = targets;
  await saveIndex(c.env, index);

  return c.json({ success: true, queued: targets.length });
});

/**
 * DELETE /api/episodes/:id/transcript/corrections - この回の置換規則を外す
 *
 * 規則は足す一方だったので、間違えて入れたものを外せなかった。実際に
 * 「加速度 → 経験則」という短い規則を手で送ってしまい、本文の正しい
 * 「加速度センサー」まで「経験則センサー」になった。
 *
 * 修正は 1 箇所につき 1 件なので、同じ from / to が複数の場所にある。`at`（秒）を
 * 付けると、その時刻の行に当たるものだけを外す。#281 の `不安 → ぶあー` は
 * 「不安って開発する」では正しく、「不安障害」では誤りだった。
 *
 * 外したあとは整形をやり直す。
 */
transcriptionEpisodes.delete("/:id/transcript/corrections", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const body = await c.req.json<{ from?: unknown; to?: unknown; at?: unknown }>();
    const from = typeof body.from === "string" ? body.from : "";
    const to = typeof body.to === "string" ? body.to : "";
    const at = typeof body.at === "number" && Number.isFinite(body.at) ? body.at : null;

    if (from === "") {
      return c.json({ error: "from が要ります" }, 400);
    }

    const before = meta.transcriptCorrections ?? [];
    // to を省いたら、その from の規則をすべて外す。at があれば、その時刻の行のものだけ
    const remaining = before.filter(
      (rule) =>
        !(
          rule.from === from &&
          (to === "" || rule.to === to) &&
          (at === null ||
            (rule.anchor !== undefined && rule.anchor.start <= at && at <= rule.anchor.end))
        )
    );

    if (remaining.length === before.length) {
      return c.json({ error: "その規則はありません", removed: 0 }, 404);
    }

    meta.transcriptCorrections = remaining.length > 0 ? remaining : null;

    const index = await getIndex(c.env);
    const result = await refineAndSave(
      c.env,
      meta,
      index.podcast.transcriptRefine ?? DEFAULT_REFINE_SETTINGS
    );

    await saveEpisodeMeta(c.env, meta);

    if (meta.publishStatus === "published") {
      await triggerWebRebuild(c.env);
    }

    return c.json({
      success: true,
      removed: before.length - remaining.length,
      episodeRules: remaining.length,
      segments: result?.segments ?? 0,
      // 前の本文と何行違うか。何も変わらなかったときに分かるように返す
      changed: result?.changed ?? null,
    });
  } catch (err) {
    console.error(`[transcript/corrections] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to remove the correction" }, 500);
  }
});

/**
 * PUT /api/episodes/:id/glossary - その回の用語集を受け取る
 *
 * 校正の前に文字起こしを通して読んで集めたもの。校正に渡すために作るが、
 * 番組の用語辞典の材料にもなるので残す。
 *
 * 本文には触らないので、置換規則のような承認は挟まない。読み物として出すときに
 * 人が選ぶ（自動生成した説明をそのまま公開しない）。
 */
transcriptionEpisodes.put("/:id/glossary", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const body = await c.req.json<{ terms?: unknown }>();
    const incoming = Array.isArray(body.terms) ? body.terms : [];

    const terms: GlossaryTerm[] = incoming
      .filter(
        (t): t is Record<string, unknown> =>
          typeof t === "object" && t !== null && typeof (t as { term?: unknown }).term === "string"
      )
      .map((t) => {
        const suspects = Array.isArray(t.suspects) ? t.suspects : [];

        return {
          term: String(t.term).trim(),
          kind: typeof t.kind === "string" ? t.kind : undefined,
          note: typeof t.note === "string" ? t.note : undefined,
          asWritten: typeof t.asWritten === "string" ? t.asWritten : undefined,
          notable: t.notable === true,
          url: typeof t.url === "string" && t.url.startsWith("http") ? t.url : undefined,
          evidence: typeof t.evidence === "string" ? t.evidence : undefined,
          suspects: suspects
            .filter(
              (spot): spot is Record<string, unknown> =>
                typeof spot === "object" && spot !== null && typeof spot.index === "number"
            )
            .map((spot) => ({
              index: spot.index as number,
              text: String(spot.text ?? ""),
              guess: typeof spot.guess === "string" ? spot.guess : undefined,
            })),
        };
      })
      .filter((t) => t.term !== "");

    const data: GlossaryData = { terms, collectedAt: new Date().toISOString() };

    await c.env.R2_BUCKET.put(
      transcriptKeys(meta.storageKey).glossary,
      JSON.stringify(data),
      { httpMetadata: { contentType: "application/json" } }
    );

    return c.json({ success: true, terms: terms.length });
  } catch (err) {
    console.error(`[glossary] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to save the glossary" }, 500);
  }
});

/**
 * GET /api/episodes/:id/glossary - その回の用語集を返す
 */
transcriptionEpisodes.get("/:id/glossary", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const obj = await c.env.R2_BUCKET.get(transcriptKeys(meta.storageKey).glossary);
    if (!obj) {
      return c.json({ terms: [], collectedAt: null });
    }

    return c.json(JSON.parse(await obj.text()) as GlossaryData);
  } catch (err) {
    console.error(`[glossary] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to read the glossary" }, 500);
  }
});

/**
 * PUT /api/episodes/:id/impression - 生成済みの感想を受け取る
 *
 * 感想の生成は文字起こしを回すマシンで行う。そちらには Claude Code が入っていて
 * 認証も済んでいるので、Worker 側に API キーを置かなくて済む。
 */
transcriptionEpisodes.put("/:id/impression", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ impression?: string }>();

  const impression = (body.impression ?? "").trim();
  if (impression === "") {
    return c.json({ error: "impression が空です" }, 400);
  }

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    meta.claudeImpression = impression;
    meta.claudeImpressionAt = new Date().toISOString();
    await saveEpisodeMeta(c.env, meta);

    if (meta.publishStatus === "published") {
      await syncPublishedIndex(c.env, meta);
      await triggerWebRebuild(c.env);
    }

    return c.json({ success: true, length: impression.length });
  } catch (err) {
    console.error(`[impression] Save error for episode ${id}:`, err);
    return c.json({ error: "感想の保存に失敗しました" }, 500);
  }
});

/**
 * POST /api/episodes/:id/impression - Claude の感想を生成する
 *
 * Worker 側で生成する経路。ANTHROPIC_API_KEY が要る。文字起こしマシンから
 * PUT で送る経路（上）があれば、こちらは使わなくてよい。
 */
transcriptionEpisodes.post("/:id/impression", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    if (!c.env.ANTHROPIC_API_KEY) {
      return c.json({ error: "ANTHROPIC_API_KEY が設定されていません" }, 400);
    }

    const obj = await c.env.R2_BUCKET.get(transcriptKeys(meta.storageKey).json);
    if (!obj) {
      return c.json({ error: "文字起こしがありません" }, 400);
    }

    const transcript = JSON.parse(await obj.text()) as TranscriptData;
    const impression = await generateImpression(c.env, transcript, meta.title);

    meta.claudeImpression = impression;
    meta.claudeImpressionAt = new Date().toISOString();
    await saveEpisodeMeta(c.env, meta);

    if (meta.publishStatus === "published") {
      await syncPublishedIndex(c.env, meta);
      await triggerWebRebuild(c.env);
    }

    return c.json({ success: true, impression });
  } catch (err) {
    console.error(`[impression] Error for episode ${id}:`, err);
    return c.json(
      { error: err instanceof Error ? err.message : "感想の生成に失敗しました" },
      500
    );
  }
});

/**
 * DELETE /api/episodes/:id/impression - 感想を消す
 */
transcriptionEpisodes.delete("/:id/impression", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    meta.claudeImpression = null;
    meta.claudeImpressionAt = null;
    await saveEpisodeMeta(c.env, meta);

    if (meta.publishStatus === "published") {
      await syncPublishedIndex(c.env, meta);
      await triggerWebRebuild(c.env);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error(`[impression] Delete error for episode ${id}:`, err);
    return c.json({ error: "削除に失敗しました" }, 500);
  }
});

export { transcriptionQueue, transcriptionEpisodes };

/**
 * 確かめた範囲をまとめる
 *
 * 少しずつ増やしていくので、重なったり隣り合ったりする。そのまま貯めると
 * 数え上げが二重になるため、繋げてから保存する。
 */
function mergeRanges(
  ranges: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  const valid = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];

  for (const range of valid) {
    const last = merged[merged.length - 1];

    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }

  return merged;
}

/**
 * GET /api/episodes/:id/transcript/truth - 人が直した正解を取得する
 *
 * まだ無ければ 404 ではなく空を返す。編集画面は「生データから始める」ので、
 * 無いことは異常ではない。
 */
transcriptionEpisodes.get("/:id/transcript/truth", async (c) => {
  const id = c.req.param("id");

  try {
    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const keys = transcriptKeys(meta.storageKey);
    const obj = await c.env.R2_BUCKET.get(keys.truth);

    if (!obj) {
      return c.json({
        exists: false,
        segments: [],
        ranges: [],
        base: "published",
        updatedAt: null,
      });
    }

    const data = JSON.parse(await obj.text()) as {
      segments?: unknown;
      ranges?: unknown;
      base?: unknown;
      updatedAt?: string;
    };

    return c.json({
      exists: true,
      segments: Array.isArray(data.segments) ? data.segments : [],
      ranges: Array.isArray(data.ranges) ? data.ranges : [],
      // どちらを元に作ったか。採点がこれに合わせて比べる先を決める。
      // 記録が無いものは生データから作っていた頃のもの
      base: data.base === "published" ? "published" : "raw",
      updatedAt: data.updatedAt ?? null,
    });
  } catch (err) {
    console.error(`[transcript/truth] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to read the truth" }, 500);
  }
});

/**
 * PUT /api/episodes/:id/transcript/truth - 人が直した正解を保存する
 *
 * 公開しているものには一切触らない。答え合わせのための置き場所なので、
 * ここに書いてもサイトは変わらない。
 */
transcriptionEpisodes.put("/:id/transcript/truth", async (c) => {
  const id = c.req.param("id");

  try {
    const body = await c.req.json<{
      segments?: unknown;
      ranges?: unknown;
      base?: unknown;
    }>();

    if (!Array.isArray(body.segments)) {
      return c.json({ error: "segments must be an array" }, 400);
    }

    const segments = body.segments
      .map((raw) => {
        const seg = raw as Record<string, unknown>;
        return {
          start: Number(seg.start),
          end: Number(seg.end),
          text: typeof seg.text === "string" ? seg.text : "",
          speaker: typeof seg.speaker === "string" ? seg.speaker : null,
        };
      })
      .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end))
      .sort((a, b) => a.start - b.start);

    // 確かめた範囲。76 分を一度に直すのは無理なので、少しずつ増やす。
    // 採点する側は「どこが確かめ済みか」を知らないと、まだ見ていない箇所の
    // 食い違いを間違いとして数えてしまう
    const ranges = mergeRanges(
      (Array.isArray(body.ranges) ? body.ranges : []).map((raw) => {
        const range = raw as Record<string, unknown>;
        return { start: Number(range.start), end: Number(range.end) };
      })
    );

    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const keys = transcriptKeys(meta.storageKey);
    const updatedAt = new Date().toISOString();

    const base = body.base === "raw" ? "raw" : "published";

    await c.env.R2_BUCKET.put(
      keys.truth,
      JSON.stringify({ updatedAt, base, ranges, segments }),
      { httpMetadata: { contentType: "application/json" } }
    );

    return c.json({
      success: true,
      segments: segments.length,
      ranges,
      base,
      updatedAt,
    });
  } catch (err) {
    console.error(`[transcript/truth] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to save the truth" }, 500);
  }
});

/**
 * PUT /api/episodes/:id/levels - トラックごとの音量（波形）を保存する
 *
 * 話者判定はこの数字を見て決めている。間違っているところを人が直すときも同じ
 * ものが見えているのが早いので、正解データ作成画面に渡すために置く。
 *
 * 0.05 秒刻みで 0〜255 に丸め、base64 で送る。76 分・3 人で 300KB ほど。
 */
transcriptionEpisodes.put("/:id/levels", async (c) => {
  const id = c.req.param("id");

  try {
    const body = await c.req.json<{
      frameSec?: number;
      tracks?: Record<string, string>;
    }>();

    if (!body.tracks || typeof body.tracks !== "object") {
      return c.json({ error: "tracks must be an object" }, 400);
    }

    const meta = await findEpisodeBySlug(c.env, id);
    if (!meta) {
      return c.json({ error: "Episode not found" }, 404);
    }

    const keys = transcriptKeys(meta.storageKey);

    await c.env.R2_BUCKET.put(
      keys.levels,
      JSON.stringify({
        frameSec: body.frameSec ?? 0.05,
        tracks: body.tracks,
      }),
      { httpMetadata: { contentType: "application/json" } }
    );

    meta.levelsUrl = `${c.env.R2_PUBLIC_URL}/${keys.levels}`;
    await saveEpisodeMeta(c.env, meta);

    return c.json({
      success: true,
      tracks: Object.keys(body.tracks).length,
      levelsUrl: meta.levelsUrl,
    });
  } catch (err) {
    console.error(`[levels] Error for episode ${id}:`, err);
    return c.json({ error: "Failed to save the levels" }, 500);
  }
});
