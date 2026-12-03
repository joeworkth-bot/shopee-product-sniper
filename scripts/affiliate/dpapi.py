import base64
import ctypes
import json
import os
import sys
import uuid


class DataBlob(ctypes.Structure):
    _fields_ = [
        ('cbData', ctypes.c_ulong),
        ('pbData', ctypes.POINTER(ctypes.c_ubyte)),
    ]


CRYPTPROTECT_UI_FORBIDDEN = 0x1


def _dpapi(data: bytes, decrypt: bool = False) -> bytes:
    if sys.platform != 'win32':
        raise RuntimeError('Windows DPAPI required')
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32

    crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(DataBlob),
        ctypes.c_wchar_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(DataBlob),
    ]
    crypt32.CryptProtectData.restype = ctypes.c_int

    crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(DataBlob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(DataBlob),
    ]
    crypt32.CryptUnprotectData.restype = ctypes.c_int

    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    buf = ctypes.create_string_buffer(data, len(data)) if data else ctypes.create_string_buffer(1)
    source = DataBlob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)))
    target = DataBlob()
    fn = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    ok = fn(ctypes.byref(source), None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(target))
    if not ok:
        raise RuntimeError('DPAPI operation failed')
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        if target.pbData:
            kernel32.LocalFree(target.pbData)


def _atomic_write(path: str, payload: bytes) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    pending = f'{path}.{uuid.uuid4().hex}.pending'
    try:
        with open(pending, 'wb') as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(pending, path)
    except Exception:
        try:
            if os.path.exists(pending):
                os.unlink(pending)
        except OSError:
            pass
        raise


def main() -> int:
    try:
        raw = sys.stdin.read()
        cmd = json.loads(raw)
        op = cmd.get('op')
        path = cmd.get('path')
        if not isinstance(path, str) or not path:
            print(json.dumps({'ok': False, 'code': 'INVALID_PATH'}))
            return 1
        if op == 'encrypt':
            b64 = cmd.get('plaintext_b64')
            if not isinstance(b64, str):
                print(json.dumps({'ok': False, 'code': 'INVALID_PAYLOAD'}))
                return 1
            plaintext = base64.b64decode(b64.encode('ascii'), validate=True)
            encrypted = _dpapi(plaintext, decrypt=False)
            _atomic_write(path, encrypted)
            print(json.dumps({'ok': True}))
            return 0
        if op == 'decrypt':
            if not os.path.exists(path):
                print(json.dumps({'ok': False, 'code': 'NOT_FOUND'}))
                return 0
            with open(path, 'rb') as stream:
                encrypted = stream.read()
            plaintext = _dpapi(encrypted, decrypt=True)
            print(json.dumps({'ok': True, 'plaintext_b64': base64.b64encode(plaintext).decode('ascii')}))
            return 0
        print(json.dumps({'ok': False, 'code': 'UNKNOWN_OP'}))
        return 1
    except Exception:
        print(json.dumps({'ok': False, 'code': 'DPAPI_ERROR'}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
