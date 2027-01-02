"""Bounded reads for locally generated PSD examples. Never change the source."""
from pathlib import Path

from psd_tools import PSDImage
from psd_tools.psd.parse_limits import ParseLimits

MIB = 1024 * 1024


def open_local(filename):
    path = Path(filename)
    if not path.is_file() or not 0 < path.stat().st_size <= 320 * MIB:
        raise ValueError("file-size")
    return PSDImage.open(
        path,
        max_alloc_bytes=384 * MIB,
        parse_limits=ParseLimits(max_read_bytes=320 * MIB, max_total_bytes=512 * MIB),
    )
