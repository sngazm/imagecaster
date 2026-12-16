"""音声の読み込みと、無音を詰める計画（粗編集の芯）"""
import subprocess
import numpy as np
from vad import vad
def decode(mp3):
    x=subprocess.run(['ffmpeg','-v','error','-i',mp3,'-f','s16le','-ac','1','-'],capture_output=True,check=True).stdout
    sr=int(subprocess.run(['ffprobe','-v','error','-select_streams','a:0','-show_entries','stream=sample_rate','-of','csv=p=0',mp3],capture_output=True,text=True).stdout.strip())
    a=np.frombuffer(x,np.int16)
    return a,sr
def envelope(a,sr):
    h=sr//100; n=len(a)//h; y=a[:n*h].astype(np.float32).reshape(n,h)
    return 10*np.log10((y*y).mean(1)+1)
def plan(env_a,env_t,cuts,same_pause=1.0):
    segs={'azuma':vad(env_a,48,0.8),'tettou':vad(env_t,48,0.8)}
    # 消す区間（内容）を各トラックのセグメントから外す
    def subtract(S,C):
        out=[]
        for s,e in S:
            parts=[[s,e]]
            for cs,ce in C:
                nxt=[]
                for ps,pe in parts:
                    if ce<=ps or cs>=pe: nxt.append([ps,pe])
                    else:
                        if cs>ps: nxt.append([ps,cs])
                        if ce<pe: nxt.append([ce,pe])
                parts=nxt
            out+= [p for p in parts if p[1]-p[0]>0.05]
        return out
    for k in segs: segs[k]=subtract(segs[k],cuts)
    ev=sorted([(s,e,k) for k in segs for s,e in segs[k]])
    # 両方とも無音の区間を集める
    removed=[]; cur_end=0; last_spk=None
    first=ev[0][0]
    removed.append([0,max(0,first-0.5)])
    for s,e,k in ev:
        if s>cur_end and cur_end>0:
            gap=[cur_end,s]
            inside_cut=any(cs<=gap[0]+0.01 and ce>=gap[1]-0.01 or (cs<gap[1] and ce>gap[0]) for cs,ce in cuts)
            if k!=last_spk or inside_cut or (s-cur_end)+0.285>same_pause:
                removed.append(gap)
        if e>cur_end: cur_end=e; last_spk=k
        elif s>=cur_end: last_spk=k
    removed=[r for r in removed if r[1]-r[0]>0.001]
    return segs,removed,cur_end
def mapper(removed):
    R=sorted(removed)
    starts=np.array([r[0] for r in R]); cum=np.cumsum([r[1]-r[0] for r in R])
    def f(t):
        i=np.searchsorted(starts,t,side='right')-1
        if i<0: return t
        r=R[i]
        if t<r[1]: return r[0]-(cum[i]-(r[1]-r[0]))
        return t-cum[i]
    return f
