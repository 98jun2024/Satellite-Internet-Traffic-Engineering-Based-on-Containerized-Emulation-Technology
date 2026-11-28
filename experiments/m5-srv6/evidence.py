import struct,ipaddress,hashlib,collections,sys,json
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import seqproto
def packets(path,port=5000):
    with open(path,'rb') as f:
        header=f.read(24)
        if len(header)!=24:raise ValueError('short pcap')
        magic=header[:4]
        little=magic in [b'\xd4\xc3\xb2\xa1',b'\x4d\x3c\xb2\xa1'];end='<' if little else '>'
        clock=1e9 if magic in [b'\x4d\x3c\xb2\xa1',b'\xa1\xb2\x3c\x4d'] else 1e6
        link=struct.unpack(end+'I',header[20:24])[0]
        while True:
            h=f.read(16)
            if not h:break
            if len(h)!=16:raise ValueError('truncated pcap record')
            sec,frac,n,_=struct.unpack(end+'IIII',h);b=f.read(n)
            if len(b)!=n:raise ValueError('truncated pcap data')
            off={1:14,113:16,276:20}.get(link)
            if off is None or len(b)<off+40 or b[off]>>4!=6:continue
            nxt=b[off+6];off+=40;segments=[];segments_left=None
            for _ in range(8):
                if nxt==43 and off+8<=len(b):
                    length=(b[off+1]+1)*8
                    if b[off+2]==4:
                        segments_left=b[off+3]
                        last=b[off+4]
                        if off+8+16*(last+1)>min(len(b),off+length):
                            break
                        segments=[str(ipaddress.IPv6Address(b[off+8+16*i:off+24+16*i])) for i in range(last,-1,-1)]
                    nxt=b[off];off+=length
                elif nxt==41 and off+40<=len(b):nxt=b[off+6];off+=40
                else:break
            if nxt!=17 or off+8>len(b):continue
            sport,dport,size,_=struct.unpack('!HHHH',b[off:off+8])
            if dport==port:yield dict(srh=bool(segments),segments=segments,segments_left=segments_left,
                payload=b[off+8:min(len(b),off+size)],timestamp=sec+frac/clock)

def seq_summary(path):
    """Wire-level sequence evidence for one capture (header is not stripped)."""
    valid=invalid=0;seqs=[];sessions=set();streams=set()
    for p in packets(path):
        h=seqproto.parse(p['payload'])
        if h is None:
            invalid+=1;continue
        valid+=1;seqs.append(h['seq']);sessions.add(h['session']);streams.add(h['stream'])
    gaps=sum(1 for a,b in zip(seqs,seqs[1:]) if b!=(a+1)%seqproto.SEQ_MOD)
    return dict(present=valid>0,valid=valid,invalid=invalid,sessions=sorted(sessions),
                streams=sorted(streams),unique_seqs=len(set(seqs)),seq_gaps=gaps,
                first_seq=seqs[0] if seqs else None,last_seq=seqs[-1] if seqs else None)

def media_evidence(out):
    from pathlib import Path
    out=Path(out);tx=collections.Counter();rx=collections.Counter()
    for name,counter in [('media_tx.pcap',tx),('media_rx.pcap',rx)]:
        for p in packets(out/name):counter[hashlib.sha256(p['payload']).hexdigest()]+=1
    matched=sum((tx&rx).values());txcount=sum(tx.values());rxcount=sum(rx.values())
    topology=out/'topology.json'
    branches=json.loads(topology.read_text()).get('media_branch_captures') if topology.exists() else None
    core={n:sum(p['srh'] for p in packets(out/(n+'.pcap'))) for n in (branches or ['r1','r2','r3'])}
    tx_seq=seq_summary(out/'media_tx.pcap');rx_seq=seq_summary(out/'media_rx.pcap')
    seq_ok=(tx_seq['present'] and rx_seq['present'] and tx_seq['invalid']==0 and rx_seq['invalid']==0
            and tx_seq['sessions']==rx_seq['sessions'] and tx_seq['unique_seqs']==txcount
            and rx_seq['unique_seqs']==rxcount)
    return dict(tx_datagrams=txcount,rx_datagrams=rxcount,matched_datagrams=matched,
        tx_not_observed_at_receiver=txcount-matched,receiver_unmatched=rxcount-matched,
        core_media_srh_counts=core,tx_seq=tx_seq,rx_seq=rx_seq,seq_consistent=seq_ok,
        passed=txcount>0 and rxcount>0 and matched==rxcount and sum(core.values())>0,
        scope='payload multiset matching at src egress and dst ingress; does not measure UDP sendto failures or exact ordering')
