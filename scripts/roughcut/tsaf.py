import struct
def parse(b):
    assert b[:4]==b'TSAF'
    p=8
    hdr=struct.unpack_from('<III',b,p); p+=12
    toks=[]
    while p<len(b):
        t=b[p]; p+=1
        if t==0x08:
            e=b.index(b'\x00',p); toks.append(('s',b[p:e].decode('utf8','replace'))); p=e+1
        elif t==0x2b: toks.append(('cls',None))
        elif t==0x11:
            p=(p+3)//4*4; toks.append(('i32',struct.unpack_from('<i',b,p)[0])); p+=4
        elif t==0x12:
            p=(p+7)//8*8; toks.append(('i64',struct.unpack_from('<q',b,p)[0])); p+=8
        elif t==0x13:
            p=(p+3)//4*4; toks.append(('f32',struct.unpack_from('<f',b,p)[0])); p+=4
        elif t==0x14:
            p=(p+7)//8*8; toks.append(('f64',struct.unpack_from('<d',b,p)[0])); p+=8
        elif t==0x0f: toks.append(('i8',struct.unpack_from('<b',b,p)[0])); p+=1
        elif t==0x10:
            p=(p+1)//2*2; toks.append(('i16',struct.unpack_from('<h',b,p)[0])); p+=2
        elif t==0x2e: toks.append(('nil',None))
        elif t==0x2d: toks.append(('true?',None))
        elif t==0x00: toks.append(('end',None))
        else: toks.append(('?%02x'%t,None))
    return hdr,toks
def nugget(b):
    hdr,toks=parse(b); d={}; last=None
    for k,v in toks:
        if k=='s' and last is not None: d[v]=last; last=None
        elif k=='s': last=v
        else: last=v if k!='end' else None
    return d
