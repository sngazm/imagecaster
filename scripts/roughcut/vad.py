import numpy as np
def vad(env,thr=48,merge=0.30,minlen=0.08,pre=0.150,post=0.135):
    act=env>thr; T=len(act); segs=[];t=0
    while t<T:
        if act[t]:
            s=t
            while t<T and act[t]: t+=1
            segs.append([s/100,t/100])
        else: t+=1
    out=[]
    for s,e in segs:
        if out and s-out[-1][1]<merge: out[-1][1]=e
        else: out.append([s,e])
    out=[x for x in out if x[1]-x[0]>=minlen]
    P=[]
    for s,e in out:
        s=max(0,s-pre); e=e+post
        if P and s<=P[-1][1]: P[-1][1]=e
        else: P.append([s,e])
    return P
