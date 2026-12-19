import { useEffect, useState } from "react";
import { api, type ShowSecretKey, type ShowSecretsResponse, type ShowsResponse } from "../lib/api";
import { getCurrentShow, switchShow } from "../lib/show";

/** Worker の services/shows.ts と同じ形 */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

/**
 * 番組の一覧・作る・廃止する
 *
 * 作った番組は {番組ID}.image.club に出る（Worker に SHOW_DOMAIN が無ければ、同じドメインの
 * /{番組ID}/）。廃止は置き場所ごと消すので、
 * 番組 ID を打ち直してもらってから消す。
 */
export function ShowsPanel() {
  const [data, setData] = useState<ShowsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [id, setId] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [retiring, setRetiring] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [linking, setLinking] = useState<string | null>(null);
  const current = getCurrentShow();

  async function load() {
    try {
      setData(await api.getShows());
    } catch (err) {
      setError(err instanceof Error ? err.message : "番組の一覧を読めませんでした");
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const show = await api.createShow(id.trim(), title.trim());
      if (show.warning) {
        // 番組はできたが、サブドメインがまだ開けない。移らずに知らせる
        setError(`番組は作りました。${show.warning}`);
        setCreating(false);
        return;
      }
      // 作ったら、そのままその番組に移る
      switchShow(show.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "番組を作れませんでした");
      setCreating(false);
    }
  }

  async function handleDelete(showId: string) {
    setDeleting(true);
    setError(null);
    try {
      await api.deleteShow(showId);
      if (current === showId) {
        // いま開いている番組を消したら、もとの番組に戻る
        switchShow("");
        return;
      }
      setRetiring(null);
      setConfirmText("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "番組を廃止できませんでした");
    } finally {
      setDeleting(false);
    }
  }

  const idOk = ID_PATTERN.test(id.trim());

  return (
    <div className="space-y-4">
      {error && (
        <div className="card p-4 border-[var(--color-error)]! bg-[var(--color-error-muted)] text-sm text-[var(--color-error)]">
          {error}
        </div>
      )}

      <div className="card p-5">
        <h2 className="text-base font-semibold text-[var(--color-text-primary)] mb-4">番組</h2>
        {!data ? (
          <p className="text-sm text-[var(--color-text-muted)]">読み込み中...</p>
        ) : (
          <ul className="divide-y divide-[var(--color-border)]">
            <ShowRow
              title={data.default.title}
              url={data.default.websiteUrl}
              active={current === ""}
              onSwitch={() => switchShow("")}
            />
            {data.shows.map((show) => (
              <li key={show.id}>
                <ShowRow
                  as="div"
                  title={show.title}
                  url={show.websiteUrl}
                  active={current === show.id}
                  onSwitch={() => switchShow(show.id)}
                  onLink={() => setLinking(linking === show.id ? null : show.id)}
                  onRetire={() => {
                    setRetiring(retiring === show.id ? null : show.id);
                    setConfirmText("");
                  }}
                />
                {linking === show.id && <ShowSecretsForm showId={show.id} />}
                {retiring === show.id && (
                  <div className="mb-3 border border-[var(--color-error)]/50 bg-[var(--color-error-muted)] rounded-lg p-4 space-y-3">
                    <p className="text-sm text-[var(--color-text-secondary)]">
                      「{show.title}」のエピソード・音声・文字起こし・設定・RSS フィードを全部消します。公開サイトの{" "}
                      <code>{show.websiteUrl.replace(/^https?:\/\//, "")}</code> も消えます。
                      <span className="text-[var(--color-error)] font-medium"> 取り消せません。</span>
                    </p>
                    <div>
                      <label className="label">確認のため番組 ID「{show.id}」を入力してください</label>
                      <input
                        type="text"
                        value={confirmText}
                        onChange={(e) => setConfirmText(e.target.value)}
                        placeholder={show.id}
                        className="input focus:border-[var(--color-error)]"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDelete(show.id)}
                      disabled={deleting || confirmText !== show.id}
                      className="w-full py-2.5 bg-[var(--color-error-muted)] hover:bg-[var(--color-error)] text-[var(--color-error)] hover:text-white border border-[var(--color-error)]/50 hover:border-[var(--color-error)] font-medium rounded-md transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-[var(--color-error-muted)] disabled:hover:text-[var(--color-error)]"
                    >
                      {deleting ? "廃止中..." : "この番組を廃止する"}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <form onSubmit={handleCreate} className="card p-5 space-y-4">
        <h2 className="text-base font-semibold text-[var(--color-text-primary)]">番組を作る</h2>
        <div>
          <label className="label">番組 ID</label>
          <input
            type="text"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="lab"
            className="input"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">
            公開サイトの URL（{id.trim() || "番組ID"}.image.club）になります。英小文字で始まる 2〜32 文字（英小文字・数字・ハイフン）。あとから変えられません。
          </p>
        </div>
        <div>
          <label className="label">番組名</label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="input"
          />
        </div>
        <p className="text-xs text-[var(--color-text-muted)]">
          あとから作った番組は、編集の流れ（削除候補・粗編集）には乗りません。Bluesky・Discord・Instagram には、番組の「外部連携」に鍵を登録したものだけ投稿します。
        </p>
        <button type="submit" disabled={creating || !idOk || !title.trim()} className="btn btn-primary text-sm">
          {creating ? "作成中..." : "作る"}
        </button>
      </form>
    </div>
  );
}

const SECRET_FIELDS: Array<{ key: ShowSecretKey; label: string; hint: string; visible?: boolean }> = [
  { key: "BLUESKY_IDENTIFIER", label: "Bluesky のアカウント", hint: "example.bsky.social", visible: true },
  { key: "BLUESKY_PASSWORD", label: "Bluesky のアプリパスワード", hint: "xxxx-xxxx-xxxx-xxxx" },
  { key: "DISCORD_WEBHOOK_URL", label: "Discord の Webhook URL", hint: "https://discord.com/api/webhooks/..." },
  { key: "INSTAGRAM_ACCESS_TOKEN", label: "Instagram の長期トークン", hint: "60 日で切れます" },
];

/**
 * 番組ごとの外部連携の鍵
 *
 * 登録してある鍵は見えない（登録してあることだけが分かる）。入れた欄だけが差し替わる。
 * 何も登録していない番組は、公開しても外へは何も投稿しない。
 */
function ShowSecretsForm({ showId }: { showId: string }) {
  const [state, setState] = useState<ShowSecretsResponse | null>(null);
  const [values, setValues] = useState<Partial<Record<ShowSecretKey, string>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api
      .getShowSecrets(showId)
      .then(setState)
      .catch((err) => setMessage(err instanceof Error ? err.message : "読めませんでした"));
  }, [showId]);

  async function send(changes: Partial<Record<ShowSecretKey, string | null>>) {
    setSaving(true);
    setMessage(null);
    try {
      const next = await api.updateShowSecrets(showId, changes);
      setState(next);
      setValues({});
      setMessage(next.warning ?? "保存しました");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "保存できませんでした");
    } finally {
      setSaving(false);
    }
  }

  const filled = Object.fromEntries(
    Object.entries(values).filter(([, v]) => v && v.trim())
  ) as Partial<Record<ShowSecretKey, string>>;

  if (!state) {
    return <p className="mb-3 text-sm text-[var(--color-text-muted)]">{message ?? "読み込み中..."}</p>;
  }

  return (
    <form
      className="mb-3 rounded-lg border border-[var(--color-border)] p-4 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        send(filled);
      }}
    >
      <p className="text-xs text-[var(--color-text-muted)]">
        この番組の告知や切り抜きを出す先です。登録していないものには何も投稿しません。登録した鍵はあとから表示できません。
      </p>
      {!state.available && (
        <p className="text-sm text-[var(--color-error)]">鍵の置き場が設定されていないので、登録できません。</p>
      )}
      {SECRET_FIELDS.map((field) => {
        const current = state.secrets[field.key];
        return (
          <div key={field.key}>
            <label className="label">
              {field.label}
              {current?.set && (
                <span className="ml-2 text-xs text-[var(--color-accent)]">
                  登録済み{current.value ? `（${current.value}）` : ""}
                </span>
              )}
            </label>
            <div className="flex gap-2">
              <input
                type={field.visible ? "text" : "password"}
                value={values[field.key] ?? ""}
                onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
                placeholder={current?.set ? "差し替えるときだけ入力" : field.hint}
                className="input"
                autoComplete="off"
                disabled={!state.available}
              />
              {current?.set && (
                <button
                  type="button"
                  onClick={() => send({ [field.key]: null })}
                  disabled={saving}
                  className="btn btn-ghost text-sm whitespace-nowrap"
                >
                  外す
                </button>
              )}
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={saving || !state.available || Object.keys(filled).length === 0}
          className="btn btn-primary text-sm"
        >
          {saving ? "保存中..." : "保存"}
        </button>
        {message && <span className="text-sm text-[var(--color-text-secondary)]">{message}</span>}
      </div>
    </form>
  );
}

function ShowRow({
  as: Tag = "li",
  title,
  url,
  active,
  onSwitch,
  onLink,
  onRetire,
}: {
  as?: "li" | "div";
  title: string;
  url: string;
  active: boolean;
  onSwitch: () => void;
  onLink?: () => void;
  onRetire?: () => void;
}) {
  return (
    <Tag className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <div className="text-sm font-medium text-[var(--color-text-primary)] truncate">
          {title}
          {active && <span className="ml-2 text-xs text-[var(--color-accent)]">表示中</span>}
        </div>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)]"
        >
          {url}
        </a>
      </div>
      <div className="flex items-center gap-2">
        {!active && (
          <button type="button" onClick={onSwitch} className="btn btn-secondary text-sm">
            切り替える
          </button>
        )}
        {onLink && (
          <button type="button" onClick={onLink} className="btn btn-ghost text-sm">
            外部連携
          </button>
        )}
        {onRetire && (
          <button type="button" onClick={onRetire} className="btn btn-ghost text-sm text-[var(--color-error)]">
            廃止
          </button>
        )}
      </div>
    </Tag>
  );
}
