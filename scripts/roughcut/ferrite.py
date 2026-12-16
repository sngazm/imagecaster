"""荒編集の Ferrite アーカイブを作る（テンプレート cast_02 を土台にする。複数ファイルの回にも対応）。
usage: ferrite.py EP AZUMA_MP3 TETTOU_MP3 OUTDIR [--stt-az a.json --stt-te t.json] [--cuts cuts.json]
- トラック・ダッキング・BGM はテンプレートのまま。声のクリップには 100ms のフェード。
- タイトルコール「ImageCast」を二人で揃える（鉄塔さんを 40ms 後ろに）。
- OP はタイトルコールの声の終わり +0.1 秒、本編の最初の声は OP 開始 +7.8 秒。
- ED は最後の声の終わり +2.5 秒で終わる。フェードイン 29.5 秒。
"""
import sys,os,json,shutil,sqlite3,hashlib,uuid,struct,plistlib,argparse,zipfile
import numpy as np
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import enc,tsaf
from vad import vad
from audio import decode,envelope,plan,mapper
U=21168000
# 土台（kit.py が Nextcloud のテンプレートと #292 のアーカイブから作る）
KIT=os.environ.get('ROUGHCUT_KIT',os.path.expanduser('~/.cache/roughcut-kit'))
TPLD=f'{KIT}/tpl'; TPL_DB=f'{TPLD}/cast_02.ferrite-template/document.db'
OLD=f'{KIT}/old'; OLD_DB=f'{OLD}/0292_cast.ferrite-edit/document.db'; OLD_PROJ=f'{OLD}/0292_cast.ferrite-edit'
VOICE={'azuma':dict(track='Track:98C30763-2C04-4C42-891F-250403325499',seq='Sequence:2284EA7D-4E26-41BA-9BCF-2B2D748B16CB',tplname='0296_azuma_de.mp3'),
       'tettou':dict(track='Track:4A324C3C-472C-407B-9011-B42FE45C328A',seq='Sequence:8F234AFA-0CA7-4A36-AA75-1AB26D20FBA4',tplname='0292_tettou771_de.mp3')}
BGM_TRACK='Track:7C818BAB-8D85-4826-A3AC-2C61F45114F1'
OP_SEQ,OP_LEN='Sequence:F655F624-E766-42A9-984B-249D72A49A7A',1280240640
ED_SEQ,ED_LEN='Sequence:ED89B664-1426-46B3-9DF4-A67614DFF77A',1270080000
TPL_VOICE_SEQS=['Sequence:03B0F5DA-1751-448A-A9F6-2CB07AE4BF56','Sequence:1777B492-2A51-49F6-9FEE-443E08D31451','Sequence:97B5B953-B17E-4E34-BF4F-CA5372AA119B']
FADE=2094240; ED_FADEIN=624476874
PRE,POST=0.150,0.135
TITLE_LAG=0.040; OP_AFTER_TITLE=0.15; TALK_AFTER_OP=7.8; ED_AFTER_TALK=2.5
def nug(nid,seq,s,d,cs,ce,fs,fe):
    w=enc.W(); w.b+=b'+'; w.str('Ferrite.ImmutableDocumentNugget')
    w.str(nid); w.str('nuggetID'); w.str(seq); w.str('sequenceID')
    w.num(s); w.str('timeRange.s'); w.num(d); w.str('timeRange.d')
    for v,k in [(cs,'cropStart'),(ce,'cropEnd'),(fs,'fadeStart'),(fe,'fadeEnd')]:
        if v is None: w.b+=b'.'
        else: w.num(v)
        w.str(k)
    return w.done()
def find_title(env,stt):
    """「ImageCast」の語の終わりに一番近い発話を返す（編集前の秒）"""
    if not stt: return None
    W=[w for w in json.load(open(stt))['words'] if w['start']<120 and 'mage' in w['text'].lower()]
    if not W: return None
    W=[w for w in W if w['start']<40] or W
    te=W[-1]['end']
    segs=vad(env,48,0.3,0.08,0,0)
    cand=[s for s in segs if abs(s[1]-te)<0.6 and 0.4<s[1]-s[0]<2.5]
    if not cand: return None
    s=min(cand,key=lambda s:abs(s[1]-te)); return [s[0],min(s[1],te+0.02),s[1]]
SEQ_SRC={('azuma',17):(OLD_DB,'Sequence:2284EA7D-4E26-41BA-9BCF-2B2D748B16CB','0296_azuma_de.mp3'),
 ('tettou',21):(OLD_DB,'Sequence:8F234AFA-0CA7-4A36-AA75-1AB26D20FBA4','0292_tettou771_de.mp3'),
 ('azuma',19):('TPL','Sequence:1777B492-2A51-49F6-9FEE-443E08D31451','0204_1_azuma_de.mp3'),
 ('tettou',23):('TPL','Sequence:97B5B953-B17E-4E34-BF4F-CA5372AA119B','0204_1_tettou771_de.mp3')}
PART_GAP=0.10
def layout_part(files,cuts,stt,first_part):
    titles={k:find_title(files[k]['env'],stt.get(k)) for k in files} if first_part else {'azuma':None,'tettou':None}
    allcuts=list(cuts)
    if all(titles.values()):
        ts=min(t[0] for t in titles.values())-PRE; tend=max(t[2] for t in titles.values())+POST
        allcuts.append([ts,tend])
    segs,removed,raw_end=plan(files['azuma']['env'],files['tettou']['env'],allcuts)
    m=mapper(removed)
    clips={k:[] for k in files}; op=None
    if all(titles.values()):
        pre={k:[s for s in segs[k] if s[1]<=ts+1e-6] for k in segs}
        for k in pre: pre[k]=[s for s in pre[k] if not (s[1]>titles[k][0]-PRE-0.4 and s[1]-s[0]<0.8) and not (s[0]<1.0 and s[1]-s[0]<1.0)]
        post={k:[s for s in segs[k] if s[0]>=tend-1e-6] for k in segs}
        pre_end=max([m(e) for k in pre for s,e in pre[k]],default=0.4)
        T=pre_end+0.1
        for k in pre:
            for s,e in pre[k]: clips[k].append((m(s),s,e))
        clips['azuma'].append((T,titles['azuma'][0]-PRE,titles['azuma'][1]+POST))
        clips['tettou'].append((T+TITLE_LAG,titles['tettou'][0]-PRE,titles['tettou'][1]+POST))
        title_voice_end=max(T+(titles['azuma'][1]-titles['azuma'][0])+PRE, T+TITLE_LAG+(titles['tettou'][1]-titles['tettou'][0])+PRE)
        op=title_voice_end+OP_AFTER_TITLE
        first=min(s for k in post for s,e in post[k])
        off=(op+TALK_AFTER_OP-PRE)-m(first)
        for k in post:
            for s,e in post[k]: clips[k].append((m(s)+off,s,e))
    else:
        for k in segs:
            for s,e in segs[k]:
                if first_part or not (s<1.0 and e-s<1.0): clips[k].append((m(s),s,e))
    t0=min(t for k in clips for t,s,e in clips[k])
    clips={k:[(t-t0,s,e) for t,s,e in v] for k,v in clips.items()}
    if op is not None: op-=t0
    return clips,op,titles
def build(ep,parts,outdir,cuts,name=None):
    """parts: [{'azuma':mp3,'tettou':mp3,'stt':{'azuma':json,'tettou':json}}]  cuts: [[part_index,s,e],...]（編集前のパート内の秒）"""
    name=name or f'{ep:04d}_rough'
    work=os.path.join(outdir,'build'); shutil.rmtree(work,ignore_errors=True); os.makedirs(work)
    allclips={'azuma':[],'tettou':[]}   # (timeline_s, raw_s, raw_e, part)
    files=[]; offset=0.0; op=None; titles=None
    for pi,P in enumerate(parts):
        F={}
        for k in ('azuma','tettou'):
            src=P[k]; a,sr=decode(src); env=envelope(a,sr)
            F[k]=dict(src=src,sr=sr,n=len(a),env=env,name=os.path.basename(src),size=os.path.getsize(src),sha1=hashlib.sha1(open(src,'rb').read()).hexdigest(),units=len(a)*(U//sr),seq='Sequence:'+str(uuid.uuid4()).upper())
        files.append(F)
        pc=[[s,e] for p,s,e in cuts if p==pi]
        clips,pop,ti=layout_part(F,pc,P.get('stt',{}),pi==0)
        if pi==0: op=pop; titles=ti
        for k in clips:
            for t,s,e in clips[k]: allclips[k].append((t+offset,s,e,pi))
        offset=max(t+(e-s) for k in allclips for t,s,e,_ in allclips[k])+PART_GAP
    talk_end=max(t+(e-s) for k in allclips for t,s,e,_ in allclips[k])-POST
    ed_s=talk_end+ED_AFTER_TALK-ED_LEN/U
    proj=os.path.join(work,f'{name}.ferrite-edit'); os.makedirs(proj)
    tmp=os.path.join(outdir,'tpldb'); shutil.rmtree(tmp,ignore_errors=True); shutil.copytree(os.path.dirname(TPL_DB),tmp)
    c=sqlite3.connect(os.path.join(tmp,'document.db')); c.execute('pragma wal_checkpoint(TRUNCATE)'); c.commit(); c.close()
    db=os.path.join(proj,'document.db'); shutil.copy(os.path.join(tmp,'document.db'),db)
    c=sqlite3.connect(db); srcdb={'TPL':sqlite3.connect(os.path.join(tmp,'document.db')),OLD_DB:sqlite3.connect(OLD_DB)}
    c.execute("delete from database2 where collection like '__VERSION%'")
    c.execute("update yap2 set data=0 where extension='versions' and key in ('version','high-water')")
    c.execute("delete from database2 where collection='selection'")
    for sq in TPL_VOICE_SEQS: c.execute("delete from database2 where collection='sequences' and key=?",(sq,))
    c.execute("delete from database2 where collection in ('pathBookmarks','pathHashes') and key not in ('Documents/OP2-normal.mp3','Documents/ED4_60s.wav')")
    count={}
    for k,V in VOICE.items():
        c.execute('delete from database2 where collection=?',(V['track']+'-N',))
        for F in files:
            Fk=F[k]; dbk,sk,tn=SEQ_SRC[(k,len(Fk['name']))]
            (d,md)=srcdb[dbk].execute("select data,metadata from database2 where collection='sequences' and key=?",(sk,)).fetchone()
            old=[v for t,v in tsaf.parse(d)[1] if t=='i64'][0]
            d2=d.replace(tn.encode(),Fk['name'].encode()).replace(struct.pack('<q',old),struct.pack('<q',Fk['units']))
            assert len(d2)==len(d)
            c.execute('insert into database2(collection,key,data,metadata) values(?,?,?,?)',('sequences',Fk['seq'],d2,md))
        n=0
        for t,s,e,pi in sorted(allclips[k]):
            Fk=files[pi][k]
            s=max(0,s); e=min(e,Fk['n']/Fk['sr'])
            S=int(round(t*U)); cs=int(round(s*U)); d=int(round((e-s)*U)); ce=Fk['units']-cs-d
            if d<=0 or ce<0 or S<0: continue
            f=min(FADE,d//2)
            nid='Nugget:'+str(uuid.uuid4()).upper()
            c.execute('insert into database2(collection,key,data,metadata) values(?,?,?,?)',(V['track']+'-N',nid,nug(nid,Fk['seq'],S,d,cs,ce,f,f),b''))
            n+=1
        count[k]=n
    c.execute('delete from database2 where collection=?',(BGM_TRACK+'-N',))
    bgm=[]
    if op is not None: bgm.append((OP_SEQ,op,OP_LEN,None))
    bgm.append((ED_SEQ,ed_s,ED_LEN,ED_FADEIN))
    for sq,t,L,fi in bgm:
        nid='Nugget:'+str(uuid.uuid4()).upper()
        c.execute('insert into database2(collection,key,data,metadata) values(?,?,?,?)',(BGM_TRACK+'-N',nid,nug(nid,sq,int(round(t*U)),L,None,None,fi,None),b''))
    c.commit(); c.execute('vacuum'); c.close()
    for x in ('-wal','-shm'):
        if os.path.exists(db+x): os.remove(db+x)
    open(db+'-wal','wb').close()
    dur=int(round((ed_s*U)))+ED_LEN
    um=json.load(open(f'{OLD_PROJ}/user.v3-metadata')); um['name']=name; json.dump(um,open(f'{proj}/user.v3-metadata','w'),separators=(',',':'))
    am=json.load(open(f'{OLD_PROJ}/auto.v3-metadata'))
    flat=[F[k] for F in files for k in ('azuma','tettou')]
    cur=[{'name':x['name'][:-4],'reference':{'content':{'_0':f"audio/mp3:{x['size']}:{x['sha1']}"}}} for x in flat]
    cur+=[{'name':'OP2-normal','reference':{'content':{'_0':'audio/mp3:796023:6c0b7fa2bbe7a7a4c98313f9c6d7474ead9c9689'}}},
          {'name':'ED4_60s','reference':{'content':{'_0':'audio/wav:10584044:282e7fda4bd44a4d010f043fa1687ecd128fa9c9'}}}]
    am['usedClips']={'current':cur,'historic':cur}; am['duration']=dur; am['identity']=str(uuid.uuid4()).upper()
    json.dump(am,open(f'{proj}/auto.v3-metadata','w'),separators=(',',':'))
    refs=[{'rawKey':'Documents/'+x['name']} for x in flat]+[{'rawKey':'Documents/OP2-normal.mp3'},{'rawKey':'Documents/ED4_60s.wav'}]
    json.dump({'current':refs,'historic':refs},open(f'{proj}/project.references','w'),separators=(',',':'))
    pm=plistlib.load(open(f'{OLD_PROJ}/project.metadata','rb'))
    pm['$objects']=[name if o_=='0292_cast' else (dur if isinstance(o_,int) and o_>10**9 else o_) for o_ in pm['$objects']]
    plistlib.dump(pm,open(f'{proj}/project.metadata','wb'),fmt=plistlib.FMT_BINARY)
    for k,F in [(k,P[k]) for P in files for k in ('azuma','tettou')]:
        tdir=f"{OLD}/{VOICE[k]['tplname']}.ferrite-audio"; ad=os.path.join(work,F['name']+'.ferrite-audio'); os.makedirs(ad)
        shutil.copy(F['src'],os.path.join(ad,F['name'])); shutil.copy(f'{tdir}/user.v3-metadata',ad)
        a=json.load(open(f'{tdir}/auto.v3-metadata')); a.update(contentHash=F['sha1'],rawAudioSize=F['size'],duration=F['units'],sampleRate=F['sr'])
        json.dump(a,open(f'{ad}/auto.v3-metadata','w'),separators=(',',':'))
    for nm in ['OP2-normal.mp3','ED4_60s.wav']: shutil.copytree(f'{TPLD}/{nm}.ferrite-audio',os.path.join(work,nm+'.ferrite-audio'))
    zp=os.path.join(outdir,f'{name} — Archive.zip')
    with zipfile.ZipFile(zp,'w',zipfile.ZIP_STORED) as z:
        for root,_,fs in os.walk(work):
            for f in sorted(fs):
                p=os.path.join(root,f); z.write(p,os.path.relpath(p,work))
    info=dict(zip=zp,clips=count,titles=titles,op=op,talk_end=talk_end,ed_start=ed_s,clipsdetail={k:sorted(v) for k,v in allclips.items()})
    json.dump(info,open(os.path.join(outdir,f'{name}.plan.json'),'w'))
    return info
if __name__=='__main__':
    ap=argparse.ArgumentParser(description='parts.json: [{"azuma":mp3,"tettou":mp3,"stt":{"azuma":json,"tettou":json}}, ...] パート順')
    ap.add_argument('ep',type=int); ap.add_argument('parts'); ap.add_argument('out')
    ap.add_argument('--cuts',help='[[part,s,e],...] または [[s,e],...]（パート0）'); ap.add_argument('--name')
    a=ap.parse_args()
    cuts=json.load(open(a.cuts)) if a.cuts else []
    cuts=[c if len(c)==3 else [0]+c for c in cuts]
    info=build(a.ep,json.load(open(a.parts)),a.out,cuts,a.name)
    print({k:v for k,v in info.items() if k!='clipsdetail'})
