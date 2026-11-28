"""Wire format for the P1 media sequence layer.

12-byte header, network byte order (big endian):

    0     version     1 byte   must be 1
    1     flags       1 byte   reserved, 0
    2-3   session     2 bytes  random per sender start
    4-7   seq         4 bytes  per-datagram counter, wraps at 2^32
    8-9   length      2 bytes  payload bytes that follow
    10    stream      1 byte   1 = media
    11    reserved    1 byte   0

The payload stays an unmodified MPEG-TS datagram (1316 bytes from FFmpeg's
udp pkt_size), so stripping the header gives back the exact v4 byte stream.
"""
import secrets
import struct

VERSION = 1
HEADER = struct.Struct('!BBHIHBB')
HEADER_BYTES = HEADER.size  # 12
STREAM_MEDIA = 1
SEQ_MOD = 1 << 32
HALF = 1 << 31


def new_session():
    return secrets.randbelow(1 << 16)


def pack(session, seq, payload, stream=STREAM_MEDIA, flags=0):
    return HEADER.pack(VERSION, flags, session, seq % SEQ_MOD, len(payload), stream, 0) + payload


def parse(data):
    """Return dict(version, flags, session, seq, length, stream, payload) or None."""
    if len(data) < HEADER_BYTES:
        return None
    version, flags, session, seq, length, stream, reserved = HEADER.unpack_from(data, 0)
    if version != VERSION or reserved != 0:
        return None
    if length != len(data) - HEADER_BYTES:
        return None
    return dict(version=version, flags=flags, session=session, seq=seq, length=length,
                stream=stream, payload=data[HEADER_BYTES:])


def ahead(seq, base):
    """Forward distance from base to seq in 32-bit sequence space."""
    return (seq - base) % SEQ_MOD


def is_ahead(seq, base):
    """True when seq is the same as or later than base (wrap-safe)."""
    return ahead(seq, base) < HALF
