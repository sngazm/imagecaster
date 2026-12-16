"""削除候補の音声と文字起こしを作る（複数ファイルの回に対応）。
使い方: python3 mkcand.py EP parts.json candidates.json OUTDIR
parts.json: gen3.py と同じ [{"azuma":mp3,"tettou":mp3,"stt":{"azuma":json,"tettou":json}}, ...]
candidates.json: [{"id","reason","rec":"cut|maybe","s","e","part"?}, ...]（s/e はそのファイルの頭からの秒）
OUTDIR/candidates.json（API にそのまま PUT できる形）と OUTDIR/audio/{id}_{before,after}.mp3 を作る。
"""
import json, subprocess, sys, os, datetime
ep, parts, cand, out = int(sys.argv[1]), json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), sys.argv[4]
CTX = 8.0
os.makedirs(f'{out}/audio', exist_ok=True)
LAB = [('azuma', 'あずま'), ('tettou', '鉄塔')]

def words(part):
    st = parts[part].get('stt') or {}
    return {sp: ([w for w in json.load(open(st[sp]))['words'] if w['type'] != 'spacing'] if sp in st else []) for sp, _ in LAB}

def lines(W, a, b, cs, ce):
    U = []
    for sp, lab in LAB:
        cur = None
        for w in W[sp]:
            if w['end'] < a or w['start'] > b: continue
            inn = cs <= w['start'] < ce
            if cur and cur['cut'] != inn: U.append(cur); cur = None
            if cur and (w['start'] - cur['e'] > 0.7 or (cur['t'].endswith(('。', '？', '！')) and w['start'] - cur['e'] > 0.3)):
                U.append(cur); cur = None
            if not cur: cur = dict(sp=lab, s=w['start'], e=w['end'], t='', cut=inn)
            cur['t'] += w['text']; cur['e'] = w['end']
        if cur: U.append(cur)
    for u in U: u['s'] = round(u['s'], 1); u['e'] = round(u['e'], 1)
    return sorted(U, key=lambda u: u['s'])

def mix(p, dst, segs):
    f = []
    for i, (a, b) in enumerate(segs):
        f.append(f"[0:a]atrim={a}:{b},asetpts=PTS-STARTPTS[a{i}];[1:a]atrim={a}:{b},asetpts=PTS-STARTPTS[t{i}];[a{i}][t{i}]amix=inputs=2:normalize=0[m{i}]")
    cat = ''.join(f'[m{i}]' for i in range(len(segs))) + f'concat=n={len(segs)}:v=0:a=1[o]'
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', p['azuma'], '-i', p['tettou'], '-filter_complex',
                    ';'.join(f) + ';' + cat, '-map', '[o]', '-ac', '1', '-ar', '44100', '-b:a', '96k', dst], check=True)

cache, data = {}, []
for c in cand:
    k = c.get('part', 0)
    if k not in cache: cache[k] = words(k)
    a = round(max(0, c['s'] - CTX), 2); b = round(c['e'] + CTX, 2)
    mix(parts[k], f"{out}/audio/{c['id']}_before.mp3", [(a, b)])
    mix(parts[k], f"{out}/audio/{c['id']}_after.mp3", [(a, c['s']), (c['e'], b)])
    d = dict(id=c['id'], reason=c['reason'], rec=c['rec'], s=c['s'], e=c['e'], ctx=[a, b],
             lines=lines(cache[k], a - 6, b + 6, c['s'], c['e']))
    if len(parts) > 1: d['part'] = k
    data.append(d)
doc = dict(ep=ep, cands=data, createdAt=datetime.datetime.now(datetime.timezone.utc).isoformat())
if len(parts) > 1: doc['parts'] = [os.path.basename(p['azuma']) for p in parts]
json.dump(doc, open(f'{out}/candidates.json', 'w'), ensure_ascii=False)
print(f'{len(data)} candidates -> {out}')
