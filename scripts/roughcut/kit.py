"""荒編集の土台（kit）を作る。Nextcloud からテンプレート cast_02 と #292 のアーカイブを取ってきて、
要る部分だけを取り出す。ROUGHCUT_KIT（既定 ~/.cache/roughcut-kit）に置く。一度作れば使い回す。

- tpl/ … テンプレート（トラック・ダッキング・BGM の設定と OP / ED の音声）
- old/ … #292 のアーカイブから、声のシーケンスの雛形とメタデータ（声の音声は持たない）
"""
import os, sys, shutil, sqlite3, tempfile, zipfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import nextcloud

NB = ' '
TEMPLATE = f'{nextcloud.ROOT}/resources/cast_02 —{NB}Archive.zip'
OLD_ARCHIVE = f'{nextcloud.ROOT}/record/record_2026/2026-11-05/0292_cast —{NB}Archive.zip'
OLD_SEQS = ['Sequence:2284EA7D-4E26-41BA-9BCF-2B2D748B16CB', 'Sequence:8F234AFA-0CA7-4A36-AA75-1AB26D20FBA4']


def kit_dir():
    return os.environ.get('ROUGHCUT_KIT', os.path.expanduser('~/.cache/roughcut-kit'))


def ensure():
    kit = kit_dir()
    if os.path.exists(f'{kit}/ok'):
        return kit
    shutil.rmtree(kit, ignore_errors=True)
    os.makedirs(kit)
    with tempfile.TemporaryDirectory() as tmp:
        z = nextcloud.download(TEMPLATE, f'{tmp}/tpl.zip')
        with zipfile.ZipFile(z) as zf:
            zf.extractall(f'{kit}/tpl')
        os.remove(z)
        z = nextcloud.download(OLD_ARCHIVE, f'{tmp}/old.zip')
        x = f'{tmp}/old'
        with zipfile.ZipFile(z) as zf:
            keep = [n for n in zf.namelist() if n.startswith('0292_cast.ferrite-edit/') or n.endswith('.v3-metadata')]
            zf.extractall(x, keep)
        os.remove(z)
        proj = f'{kit}/old/0292_cast.ferrite-edit'
        os.makedirs(proj)
        for f in ('user.v3-metadata', 'auto.v3-metadata', 'project.metadata'):
            shutil.copy(f'{x}/0292_cast.ferrite-edit/{f}', proj)
        # 声のシーケンスの雛形 2 件だけを小さな db に移す
        src = sqlite3.connect(f'{x}/0292_cast.ferrite-edit/document.db')
        dst = sqlite3.connect(f'{proj}/document.db')
        dst.execute('create table database2(rowid INTEGER PRIMARY KEY, collection CHAR NOT NULL, key CHAR NOT NULL, data BLOB, metadata BLOB)')
        for sq in OLD_SEQS:
            row = src.execute("select collection,key,data,metadata from database2 where collection='sequences' and key=?", (sq,)).fetchone()
            assert row, sq
            dst.execute('insert into database2(collection,key,data,metadata) values(?,?,?,?)', row)
        dst.commit(); dst.close(); src.close()
        for d in ('0296_azuma_de.mp3.ferrite-audio', '0292_tettou771_de.mp3.ferrite-audio'):
            os.makedirs(f'{kit}/old/{d}')
            for f in ('user.v3-metadata', 'auto.v3-metadata'):
                shutil.copy(f'{x}/{d}/{f}', f'{kit}/old/{d}')
    open(f'{kit}/ok', 'w').close()
    return kit


if __name__ == '__main__':
    print(ensure())
