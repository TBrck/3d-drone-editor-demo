"""Bundle editor/ into ONE self-contained HTML file (three.js + code + CSS + drone model inlined).

    python scripts/build_editor.py          # -> editor/dist/aeroframe-editor.html

Needs esbuild once:  npm i --prefix .editor-build esbuild   (or have `esbuild` on PATH / set ESBUILD=...)
The result opens by double-click (file://) in any modern browser, including Firefox and phones, and can be hosted anywhere static.
"""
from __future__ import annotations

import base64, os, re, shutil, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ED = ROOT / "editor"


def find_esbuild() -> str:
    for c in (os.environ.get("ESBUILD"), shutil.which("esbuild"), str(ROOT / ".editor-build/node_modules/.bin/esbuild")):
        if c and Path(c).exists():
            return c
    sys.exit("esbuild not found: run `npm i --prefix .editor-build esbuild` (or set ESBUILD=/path/to/esbuild)")


def main() -> None:
    out = ED / "dist"
    out.mkdir(exist_ok=True)
    js = out / "_bundle.js"
    alias = {
        "three": ROOT / "web/vendor/three.module.js",
    }
    # esbuild has no importmap support: express the same mapping as aliases, specific entries first.
    args = [find_esbuild(), str(ED / "editor.js"), "--bundle", "--minify", "--format=iife", "--target=es2019,chrome90,firefox90,safari15",
            f"--outfile={js}", "--log-level=warning",
            f"--alias:three={alias['three']}",
            f"--alias:three/addons/controls/TransformControls.js={ED / 'vendor/addons/controls/TransformControls.js'}",
            f"--alias:three/addons/exporters/GLTFExporter.js={ED / 'vendor/addons/exporters/GLTFExporter.js'}",
            f"--alias:three/addons/exporters/STLExporter.js={ED / 'vendor/addons/exporters/STLExporter.js'}",
            f"--alias:three/addons={ROOT / 'web/vendor/addons'}"]
    subprocess.run(args, check=True)
    html = (ED / "index.html").read_text(encoding="utf-8")
    html = re.sub(r'<script type="importmap">.*?</script>', "", html, flags=re.S)
    html = re.sub(r'<!-- Dev mode.*?-->\s*', "", html, flags=re.S)
    css = (ED / "editor.css").read_text(encoding="utf-8")
    html = html.replace('<link rel="stylesheet" href="editor.css">', f"<style>{css}</style>")
    glb = base64.b64encode((ROOT / "web/assets/drone.glb").read_bytes()).decode()
    code = js.read_text(encoding="utf-8").replace("</script", "<\\/script")
    html = html.replace('<script type="module" src="editor.js"></script>',
                        f'<script>window.EDITOR_DRONE_B64="{glb}";</script>\n<script>{code}</script>')
    target = out / "aeroframe-editor.html"
    target.write_text(html, encoding="utf-8")
    js.unlink()
    print(f"wrote {target} ({target.stat().st_size/1e6:.1f} MB)")


if __name__ == "__main__":
    main()
