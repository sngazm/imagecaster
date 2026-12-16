"""荒編集で切った部分を除いた文字起こし（台本）を作る。

  python3 edited_transcript.py EP [--put]

候補の在りか（source）・収録の文字起こし（files/stt_{part}_{speaker}.json）・荒編集で切った区間
（files/cuts.json。build.py make が置く）を管理 API から取り、切った区間に始まる語を落として、
話者ごとの発言を時刻順に並べる。時刻は荒編集の上での目安（切った長さを引いただけで、
間を詰めた分は引いていない）。

--put を付けると files/edited_transcript.json（発言の配列）に置く
（新しい回の下書きで参考リンクの候補を拾うのに使う。ops/handlers/draft.md）。
"""
import json, os, sys, urllib.error
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build import API, api  # noqa: E402

LABEL = {'azuma': 'あずま', 'tettou': '鉄塔'}


def label(sp):
    return LABEL.get(sp, LABEL.get(sp.rstrip('0123456789'), sp))


def fetch_json(path):
    try:
        return json.loads(api('GET', path, raw=True))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def build(ep):
    d = api('GET', f'/{ep}')
    src = d.get('source')
    if not src:
        raise SystemExit(f'#{ep} の候補に素材の在りか（source）がありません')
    cuts = fetch_json(f'/{ep}/files/cuts.json')
    if cuts is None:
        raise SystemExit(f'#{ep} の荒編集で切った区間（files/cuts.json）がありません。build.py make の後に作る')
    cuts = [c if len(c) == 3 else [0] + c for c in cuts]

    lines, offset = [], 0.0
    for k, P in enumerate(src['parts']):
        mine = sorted((s, e) for p, s, e in cuts if p == k)
        part_end = 0.0
        for sp in P:
            stt = fetch_json(f'/{ep}/files/stt_{k}_{sp}.json')
            if not stt:
                continue
            words = [w for w in stt.get('words', []) if w.get('type') != 'spacing']
            cur = None
            for w in words:
                part_end = max(part_end, w['end'])
                if any(s <= w['start'] < e for s, e in mine):
                    if cur:
                        lines.append(cur); cur = None
                    continue
                if cur and (w['start'] - cur['raw_e'] > 0.7 or
                            (cur['t'].endswith(('。', '？', '！')) and w['start'] - cur['raw_e'] > 0.3)):
                    lines.append(cur); cur = None
                if not cur:
                    removed = sum(min(e, w['start']) - s for s, e in mine if s < w['start'])
                    cur = dict(part=k, sp=label(sp), raw_s=w['start'], raw_e=w['end'],
                               s=round(offset + w['start'] - removed, 1), t='')
                cur['t'] += w['text']; cur['raw_e'] = w['end']
            if cur:
                lines.append(cur)
        offset += part_end - sum(e - s for s, e in mine)
    lines.sort(key=lambda u: u['s'])
    return lines


def put(ep, name, body):
    import urllib.request
    h = {'CF-Access-Client-Id': os.environ['CF_ACCESS_CLIENT_ID'],
         'CF-Access-Client-Secret': os.environ['CF_ACCESS_CLIENT_SECRET'],
         'User-Agent': 'imagecaster-roughcut/1', 'Content-Type': 'application/octet-stream'}
    req = urllib.request.Request(f'{API}/{ep}/files/{name}', data=body, method='PUT', headers=h)
    with urllib.request.urlopen(req, timeout=120) as r:
        print(name, r.status, file=sys.stderr)


def fmt(t):
    return f'{int(t // 3600)}:{int(t % 3600 // 60):02d}:{int(t % 60):02d}' if t >= 3600 else f'{int(t // 60):02d}:{int(t % 60):02d}'


if __name__ == '__main__':
    ep = int(sys.argv[1])
    lines = build(ep)
    text = '\n'.join(f"[{fmt(u['s'])}] {u['sp']}: {u['t']}" for u in lines) + '\n'
    if '--put' in sys.argv:
        put(ep, 'edited_transcript.json',
            json.dumps([{k: u[k] for k in ('part', 'sp', 's', 't')} for u in lines], ensure_ascii=False).encode())
    sys.stdout.write(text)
