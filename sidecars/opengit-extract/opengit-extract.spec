# -*- mode: python ; coding: utf-8 -*-
# PyInstaller onedir spec for opengit-extract.
import sys
from PyInstaller.utils.hooks import collect_all

datas, binaries, hiddenimports = [], [], []
REQUIRED_PACKAGES = ("markitdown", "magika")
OPTIONAL_PACKAGES = ("pdfminer", "docx", "pptx", "openpyxl", "xlrd", "extract_msg", "olefile")

for pkg in REQUIRED_PACKAGES + OPTIONAL_PACKAGES:
    try:
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(pkg)
        datas += pkg_datas
        binaries += pkg_binaries
        hiddenimports += pkg_hidden
    except Exception as exc:
        if pkg in REQUIRED_PACKAGES:
            raise
        print(f"warning: failed to collect optional package {pkg!r}: {exc}", file=sys.stderr)

a = Analysis(
    ["opengit_extract.py"],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pytest"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="opengit-extract",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="opengit-extract",
)
