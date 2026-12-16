"""mkcand.py の出力を管理画面（/api/editing）へ載せる。

使い方: python3 push.py EP OUTDIR [--parts parts.json --dir NEXTCLOUD_DIR] [--decisions decisions.json]

--parts / --dir を付けると、荒編集を作るときに要る素材の在りか（source）を候補に入れ、
文字起こし（parts.json の stt）を files/stt_{part}_{speaker}.json に置く（scripts/roughcut/build.py が読む）。
NEXTCLOUD_DIR は収録フォルダ（例: 2020_ImageCast/record/record_2026/2026-12-15）。
decisions.json: {"1": {"v": "cut", "note": ""}, ...}（引っ越しなど、決定を一緒に載せるとき）

環境変数 CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET（Access のサービストークン）を使う。
"""
import json, os, sys, urllib.request

BASE = os.environ.get('EDITING_API', 'https://caster.image.club/api/editing')
H = {'CF-Access-Client-Id': os.environ['CF_ACCESS_CLIENT_ID'],
     'CF-Access-Client-Secret': os.environ['CF_ACCESS_CLIENT_SECRET'],
     'User-Agent': 'imagecaster-editing/1'}
ep, out = sys.argv[1], sys.argv[2]


def opt(name):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else None


def put(path, body, ctype):
    r = urllib.request.Request(f'{BASE}/{ep}{path}', data=body, method='PUT', headers={**H, 'Content-Type': ctype})
    with urllib.request.urlopen(r) as res:
        return res.status


doc = json.load(open(f'{out}/candidates.json'))
parts_file, nc_dir = opt('--parts'), opt('--dir')
parts = json.load(open(parts_file)) if parts_file else None
if parts and nc_dir:
    doc['source'] = {'dir': nc_dir,
                     'parts': [{sp: os.path.basename(p[sp]) for sp in p if sp != 'stt'} for p in parts]}

print('candidates', put('/candidates', json.dumps(doc, ensure_ascii=False).encode(), 'application/json'))
for n in sorted(os.listdir(f'{out}/audio')):
    print(n, put(f'/audio/{n}', open(f'{out}/audio/{n}', 'rb').read(), 'audio/mpeg'))
if parts:
    for k, p in enumerate(parts):
        for sp, path in (p.get('stt') or {}).items():
            print(f'stt_{k}_{sp}', put(f'/files/stt_{k}_{sp}.json', open(path, 'rb').read(), 'application/json'))
dec = opt('--decisions')
if dec:
    for k, v in json.load(open(dec)).items():
        print('decision', k, put(f'/decisions/{k}', json.dumps(v).encode(), 'application/json'))
