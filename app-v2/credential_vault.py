"""Windows DPAPI credential helper. Secret text is read from stdin only."""
import base64
import ctypes
import sys
from ctypes import wintypes


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def blob_from_bytes(value):
    buffer = ctypes.create_string_buffer(value)
    return DATA_BLOB(len(value), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_byte))), buffer


def protect(value):
    source, source_buffer = blob_from_bytes(value)
    target = DATA_BLOB()
    ok = ctypes.windll.crypt32.CryptProtectData(
        ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)
    )
    if not ok:
        raise OSError(ctypes.GetLastError(), "DPAPI protect failed")
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(target.pbData)
        del source_buffer


def unprotect(value):
    source, source_buffer = blob_from_bytes(value)
    target = DATA_BLOB()
    ok = ctypes.windll.crypt32.CryptUnprotectData(
        ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)
    )
    if not ok:
        raise OSError(ctypes.GetLastError(), "DPAPI unprotect failed")
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(target.pbData)
        del source_buffer


def main():
    command = sys.argv[1]
    payload = sys.stdin.buffer.read()
    if len(payload) > 16384:
        raise ValueError("credential payload too large")
    if command == "protect":
        result = base64.b64encode(protect(payload))
        sys.stdout.write(result.decode("ascii"))
    elif command == "unprotect":
        result = unprotect(base64.b64decode(payload.strip(), validate=True))
        sys.stdout.buffer.write(result)
    else:
        raise ValueError("unsupported command")


if __name__ == "__main__":
    main()
