"""Exercise the packaged thumbnail path with an isolated, empty cache."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np
import OpenEXR


def run(executable):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        hdr = root / "fixture.hdr"
        row = bytes([0, 0, 0, 0]) * 16 + bytes([180, 90, 45, 129]) * 16
        hdr.write_bytes(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 32\n" + row * 16)
        values = np.zeros((16, 32), dtype=np.float32)
        values[:, 16:] = 1
        paths = [hdr]
        for name, channels in [("rgb", dict(R=values, G=values * .25, B=values * .05)),
                               ("gray", dict(Y=values))]:
            path = root / (name + ".exr")
            OpenEXR.File({"compression": OpenEXR.ZIP_COMPRESSION}, channels).write(str(path))
            paths.append(path)
        subprocess.run([executable, "--preview-test", *paths], check=True, timeout=90,
                       env={**os.environ, "HANGAR_HOME": str(root / "home")})


if __name__ == "__main__":
    run(sys.argv[1])
