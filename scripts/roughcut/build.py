"""管理画面で「送信」された回の荒編集を作り、収録フォルダに置いて Discord の回のスレッドに知らせる。

  python3 build.py pending        送信されて荒編集待ちの回
  python3 build.py plan EP        その回の切る区間を出す（/tmp/roughcut/EP/cuts.json）。
                                  「範囲を直す」やメモがあれば、読んで直す必要があると表示する
  python3 build.py make EP [--cuts cuts.json]
                                  荒編集を作って Nextcloud に置き、Discord に知らせ、管理画面に結果を付ける
  python3 build.py run            荒編集待ちを順に。人の判断が要らない回はそのまま作る。
                                  要る回は NEEDS_JUDGMENT と出して作らない（読んで cuts を直してから make）

環境変数: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET（管理 API）、NEXTCLOUD_*、
DISCORD_BOT_TOKEN（無ければ知らせを飛ばすだけ省く）、DISCORD_CHANNEL_ID（既定は #編集）
"""
import json, os, sys, urllib.error, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit, nextcloud

API = os.environ.get('EDITING_API', 'https://caster.image.club/api/editing')
ADMIN = os.environ.get('ADMIN_URL', 'https://caster.image.club')
DISCORD = 'https://discord.com/api/v10'
CHANNEL = os.environ.get('DISCORD_CHANNEL_ID', '1582541253034250391')
WORK = os.environ.get('ROUGHCUT_WORK', '/tmp/roughcut')
NB = ' '
U = 21168000


def api(method, path, body=None, raw=False):
    h = {'CF-Access-Client-Id': os.environ['CF_ACCESS_CLIENT_ID'],
         'CF-Access-Client-Secret': os.environ['CF_ACCESS_CLIENT_SECRET'],
         'User-Agent': 'imagecaster-roughcut/1'}
    data = None
    if body is not None:
        data = json.dumps(body).encode(); h['Content-Type'] = 'application/json'
    req = urllib.request.Request(f'{API}{path}', data=data, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=120) as r:
        b = r.read()
        return b if raw else json.loads(b)


def put_file(ep, name, body):
    h = {'CF-Access-Client-Id': os.environ['CF_ACCESS_CLIENT_ID'],
         'CF-Access-Client-Secret': os.environ['CF_ACCESS_CLIENT_SECRET'],
         'User-Agent': 'imagecaster-roughcut/1', 'Content-Type': 'application/json'}
    req = urllib.request.Request(f'{API}/{ep}/files/{name}', data=body, method='PUT', headers=h)
    with urllib.request.urlopen(req, timeout=120):
        pass


def event(type_, ep, data):
    """出来事を積む（失敗しても荒編集は済んでいるので投げない。見回りが拾い直す）"""
    url = API.rsplit('/editing', 1)[0] + '/events'
    h = {'CF-Access-Client-Id': os.environ['CF_ACCESS_CLIENT_ID'],
         'CF-Access-Client-Secret': os.environ['CF_ACCESS_CLIENT_SECRET'],
         'User-Agent': 'imagecaster-roughcut/1', 'Content-Type': 'application/json'}
    body = json.dumps({'type': type_, 'ep': int(ep), 'by': 'roughcut', 'data': data, 'wake': False}).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method='POST', headers=h), timeout=60):
            pass
    except Exception as e:  # noqa: BLE001
        print(f'出来事 {type_} を積めませんでした: {e}', file=sys.stderr)


# ---- Discord（回ごとのスレッド「#296」に流す。無ければ立てる） ----

def discord(method, path, body=None):
    tok = os.environ.get('DISCORD_BOT_TOKEN')
    if not tok:
        return None
    h = {'Authorization': f'Bot {tok}', 'User-Agent': 'DiscordBot (imagecaster, 1.0)'}
    data = None
    if body is not None:
        data = json.dumps(body).encode(); h['Content-Type'] = 'application/json'
    with urllib.request.urlopen(urllib.request.Request(f'{DISCORD}{path}', data=data, method=method, headers=h), timeout=60) as r:
        b = r.read()
        return json.loads(b) if b else None


def episode_thread(ep):
    name = f'#{int(ep)}'
    ch = discord('GET', f'/channels/{CHANNEL}')
    if ch is None:
        return None
    active = discord('GET', f"/guilds/{ch['guild_id']}/threads/active")
    for t in active.get('threads', []):
        if t.get('parent_id') == CHANNEL and t['name'] == name:
            return t['id']
    arch = discord('GET', f'/channels/{CHANNEL}/threads/archived/public?limit=100')
    for t in arch.get('threads', []):
        if t['name'] == name:
            return t['id']
    t = discord('POST', f'/channels/{CHANNEL}/threads', {'name': name, 'type': 11, 'auto_archive_duration': 10080})
    return t['id']


def notify(ep, text):
    try:
        th = episode_thread(ep)
        if th:
            discord('POST', f'/channels/{th}/messages', {'content': text[:2000], 'allowed_mentions': {'parse': []}})
    except Exception as e:  # 知らせが届かなくても荒編集は置けている
        print(f'Discord に流せませんでした: {e}', file=sys.stderr)


# ---- 計画 ----

def state(ep):
    return api('GET', f'/{ep}')


def plan(ep):
    d = state(ep)
    cuts, judge = [], []
    for c in d['cands']:
        dec = d['decisions'].get(str(c['id'])) or {}
        v = dec.get('v')
        if v == 'cut':
            cuts.append([c.get('part', 0), c['s'], c['e']])
        if v == 'adjust' or dec.get('note'):
            judge.append({'id': c['id'], 'reason': c['reason'], 'v': v, 'note': dec.get('note', ''),
                          'part': c.get('part', 0), 's': c['s'], 'e': c['e'],
                          'lines': [f"{l['s']:.1f} {l['sp']}: {l['t']}" for l in c['lines']]})
    if d.get('note'):
        judge.append({'id': None, 'note': d['note']})
    out = os.path.join(WORK, str(ep)); os.makedirs(out, exist_ok=True)
    json.dump(cuts, open(f'{out}/cuts.json', 'w'))
    json.dump(judge, open(f'{out}/judge.json', 'w'), ensure_ascii=False, indent=1)
    return d, cuts, judge


# ---- 作る ----

def free_name(dir_, ep):
    for i in range(1, 100):
        stem = f'{ep:04d}_rough' + ('' if i == 1 else f'_{i}')
        if not any(nextcloud.exists(f'{dir_}/{stem} —{sp}Archive.zip') for sp in (NB, ' ')):
            return stem
    raise RuntimeError('名前が空きません')


def make(ep, cuts_file=None):
    import ferrite
    d = state(ep)
    sub = d.get('submittedAt')
    if not sub:
        raise SystemExit(f'#{ep} はまだ送信されていません')
    src = d.get('source')
    if not src:
        raise SystemExit(f'#{ep} の候補に素材の在りか（source）がありません')
    api('PUT', f'/{ep}/build', {'submittedAt': sub, 'status': 'building'})
    try:
        if cuts_file:
            cuts = json.load(open(cuts_file))
        else:
            _, cuts, _ = plan(ep)
        cuts = [c if len(c) == 3 else [0] + c for c in cuts]
        kit.ensure()
        out = os.path.join(WORK, str(ep)); os.makedirs(f'{out}/src', exist_ok=True)
        parts = []
        for k, P in enumerate(src['parts']):
            part = {'stt': {}}
            for sp, fname in P.items():
                dst = f'{out}/src/{fname}'
                if not os.path.exists(dst):
                    nextcloud.download(f"{src['dir']}/{fname}", dst)
                part[sp] = dst
                try:
                    b = api('GET', f'/{ep}/files/stt_{k}_{sp}.json', raw=True)
                    open(f'{out}/src/stt_{k}_{sp}.json', 'wb').write(b)
                    part['stt'][sp] = f'{out}/src/stt_{k}_{sp}.json'
                except urllib.error.HTTPError:
                    pass  # 文字起こしが無ければタイトルコールの位置合わせを省く
            parts.append(part)
        stem = free_name(src['dir'], ep)
        info = ferrite.build(ep, parts, out, cuts, stem)
        dest = f"{src['dir']}/{stem} —{NB}Archive.zip"
        if not nextcloud.upload_new(dest, info['zip']):
            raise RuntimeError(f'{dest} が既にあります')
        length = info['ed_start'] + ferrite.ED_LEN / U
        cut_s = sum(e - s for _, s, e in cuts)
        folder = src['dir'].rsplit('/', 1)[-1]
        msg = (f"#{ep} の荒編集ができました: `{stem} — Archive.zip`（収録フォルダ {folder}）\n"
               f"切った候補 {len(cuts)} 件（約 {cut_s / 60:.1f} 分）、荒編集の長さ {int(length // 60)}:{int(length % 60):02d}。"
               f"Ferrite で開いて確かめてください。\n候補と選択: {ADMIN}/editing/{ep}")
        api('PUT', f'/{ep}/build', {'submittedAt': sub, 'status': 'done', 'file': dest,
                                     'message': f'切った候補 {len(cuts)} 件、長さ {int(length // 60)}:{int(length % 60):02d}'})
        notify(ep, msg)
        # 切った区間を残す（荒編集の後の文字起こしを作るのに使う。edited_transcript.py）
        put_file(ep, 'cuts.json', json.dumps(cuts).encode())
        # メインエージェントに「荒編集ができた」を渡す。同じ実行の中で続けて拾うので起こさない
        event('roughcut.done', ep, {'file': dest, 'submittedAt': sub})
        print(msg)
    except Exception as e:
        api('PUT', f'/{ep}/build', {'submittedAt': sub, 'status': 'failed', 'message': str(e)[:500]})
        notify(ep, f'#{ep} の荒編集を作れませんでした: {str(e)[:300]}')
        raise


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'run'
    if cmd == 'pending':
        print(json.dumps(api('GET', '/pending'), ensure_ascii=False, indent=1))
    elif cmd == 'plan':
        _, cuts, judge = plan(int(sys.argv[2]))
        print(json.dumps({'cuts': cuts, 'judge': judge}, ensure_ascii=False, indent=1))
    elif cmd == 'make':
        cf = sys.argv[sys.argv.index('--cuts') + 1] if '--cuts' in sys.argv else None
        make(int(sys.argv[2]), cf)
    elif cmd == 'run':
        eps = api('GET', '/pending')['episodes']
        if not eps:
            print('荒編集待ちはありません')
        for x in eps:
            ep = x['ep']
            if x.get('build', {}).get('status') == 'building' and x['build']['submittedAt'] == x['submittedAt']:
                print(f'#{ep} は作っている途中です（止まっていれば make {ep} で作り直す）')
                continue
            _, cuts, judge = plan(ep)
            if judge:
                print(f'NEEDS_JUDGMENT {ep} {os.path.join(WORK, str(ep))}/judge.json')
                continue
            make(ep)
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    main()
