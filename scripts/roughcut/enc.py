import struct
class W:
    def __init__(s): s.b=bytearray(b'TSAF\x03\x00\x02\x00'); s.nstr=0; s.hdr=len(s.b); s.b+=b'\x00'*12
    def str(s,x): s.b+=b'\x08'+x.encode()+b'\x00'; s.nstr+=1
    def num(s,v):
        if -128<=v<128:
            s.b+=b'\x0f'+struct.pack('<b',v)
        elif -2**15<=v<2**15:
            s.b+=b'\x10'
            while len(s.b)%2: s.b+=b'\x00'
            s.b+=struct.pack('<h',v)
        elif -2**31<=v<2**31:
            s.b+=b'\x11'
            while len(s.b)%4: s.b+=b'\x00'
            s.b+=struct.pack('<i',v)
        else:
            s.b+=b'\x12'
            while len(s.b)%8: s.b+=b'\x00'
            s.b+=struct.pack('<q',v)
    def done(s,first=1):
        struct.pack_into('<III',s.b,s.hdr,first,0,s.nstr); s.b+=b'\x00'; return bytes(s.b)
def nugget(nid,seq,s,d,cs,ce):
    w=W(); w.b+=b'+'; w.str('Ferrite.ImmutableDocumentNugget')
    w.str(nid); w.str('nuggetID'); w.str(seq); w.str('sequenceID')
    w.num(s); w.str('timeRange.s'); w.num(d); w.str('timeRange.d')
    w.num(cs); w.str('cropStart'); w.num(ce); w.str('cropEnd')
    w.b+=b'.'; w.str('fadeStart'); w.b+=b'.'; w.str('fadeEnd')
    return w.done()
