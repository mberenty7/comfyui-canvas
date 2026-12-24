"""matlib.backend - where the arrays live: CPU (NumPy/SciPy) or an NVIDIA GPU (CuPy).

MATLIB_DEVICE picks it: "cpu" (default), "gpu" (CuPy, error if unavailable), "auto" (GPU when CuPy and a
CUDA device are there, else CPU), or "fake" (CPU arrays that refuse to mix with plain NumPy arrays, the way
CuPy does: it finds host/device mix-ups on a machine without a GPU).

The library writes array code against `xp` (numpy or cupy) and `ndi` (scipy.ndimage or cupyx's). Code that
only runs on the CPU - numba kernels, cKDTree, NumPy random streams, PIL - gets host arrays via host() and
hands results back with dev(); @on_host does both for a function. On the CPU all of these are no-ops, so
results there are exactly what they were before this module existed.
"""
import functools, os
import numpy
import scipy.ndimage

WANT = os.environ.get("MATLIB_DEVICE", "cpu").strip().lower() or "cpu"
xp, ndi, DEVICE, DEVICE_NAME, DEVICE_ERROR = numpy, scipy.ndimage, "cpu", "CPU", None
_cupy = None

if WANT in ("gpu", "auto"):
    try:
        import cupy as _cupy
        import cupyx.scipy.ndimage as _cndi
        if _cupy.cuda.runtime.getDeviceCount() < 1: raise RuntimeError("no CUDA device found")
        xp, ndi, DEVICE = _cupy, _cndi, "gpu"
        p = _cupy.cuda.runtime.getDeviceProperties(_cupy.cuda.Device().id)
        DEVICE_NAME = p["name"].decode() if isinstance(p["name"], bytes) else str(p["name"])
    except Exception as e:                                   # no CuPy, no driver, no device
        _cupy, DEVICE_ERROR = None, f"{type(e).__name__}: {e}"
        if WANT == "gpu": raise RuntimeError(f"MATLIB_DEVICE=gpu but the GPU can't be used ({DEVICE_ERROR})") from e

# ---- fake device: strict CPU stand-in for CuPy, for tests ----
class FakeDeviceArray(numpy.ndarray):
    """A 'device' array that, like CuPy, refuses arithmetic with plain NumPy arrays."""
    def __array_ufunc__(self, ufunc, method, *inputs, **kw):
        _no_mixing(inputs, ufunc.__name__)
        conv = lambda a: a.view(numpy.ndarray) if isinstance(a, FakeDeviceArray) else a
        if "out" in kw: kw["out"] = tuple(conv(o) for o in kw["out"])
        return _fake_wrap(getattr(ufunc, method)(*map(conv, inputs), **kw))
    def __array_function__(self, func, types, args, kwargs):
        _no_mixing(_flat(args) + _flat(list(kwargs.values())), func.__name__)
        return _fake_wrap(func._implementation(*_fake_unwrap(args), **_fake_unwrap(kwargs)) if hasattr(func, "_implementation")
                          else super().__array_function__(func, types, args, kwargs))

def _flat(xs):
    out = []
    for x in xs:
        if isinstance(x, (list, tuple)): out += _flat(x)
        else: out.append(x)
    return out
def _no_mixing(xs, what):
    if any(isinstance(x, FakeDeviceArray) for x in xs) and any(type(x) is numpy.ndarray for x in xs):
        raise TypeError(f"{what}: a host (NumPy) array was mixed with a device array; CuPy would refuse this. Use xp / dev() / host().")
def _fake_wrap(r):
    if type(r) is numpy.ndarray: return r.view(FakeDeviceArray)
    if isinstance(r, tuple): return tuple(_fake_wrap(x) for x in r)
    if isinstance(r, list): return [_fake_wrap(x) for x in r]
    return r
def _fake_unwrap(x):
    if isinstance(x, FakeDeviceArray): return x.view(numpy.ndarray)
    if isinstance(x, tuple): return tuple(_fake_unwrap(v) for v in x)
    if isinstance(x, list): return [_fake_unwrap(v) for v in x]
    if isinstance(x, dict): return {k: _fake_unwrap(v) for k, v in x.items()}
    return x

class _FakeModule:
    """numpy, scipy.ndimage or numpy.fft, with every array result living on the 'device'."""
    def __init__(s, mod): s._mod = mod
    def __getattr__(s, name):
        a = getattr(s._mod, name)
        if isinstance(a, type(numpy)): return _FakeModule(a)
        if callable(a) and not isinstance(a, type):
            f = lambda *args, **kw: _fake_wrap(a(*_fake_unwrap(args), **_fake_unwrap(kw)))
            return functools.wraps(a)(f)
        return a

if WANT == "fake":
    xp, ndi, DEVICE, DEVICE_NAME = _FakeModule(numpy), _FakeModule(scipy.ndimage), "fake", "fake device (CPU)"

ON_DEVICE = DEVICE != "cpu"
ARRAY_TYPES = (numpy.ndarray,) + ((_cupy.ndarray,) if _cupy is not None else ())

def is_dev(x): return (DEVICE == "gpu" and isinstance(x, _cupy.ndarray)) or (DEVICE == "fake" and isinstance(x, FakeDeviceArray))

def host(x):
    """A NumPy array (or tuple/list of them) from whatever x is. No copy on the CPU."""
    if isinstance(x, tuple): return tuple(host(v) for v in x)
    if isinstance(x, list): return [host(v) for v in x]
    if DEVICE == "gpu" and isinstance(x, _cupy.ndarray): return _cupy.asnumpy(x)
    if DEVICE == "fake" and isinstance(x, FakeDeviceArray): return x.view(numpy.ndarray)
    return x

def dev(x):
    """The device version of x (or a tuple/list of them). Scalars and non-arrays pass through. No copy on the CPU."""
    if isinstance(x, tuple): return tuple(dev(v) for v in x)
    if isinstance(x, list): return [dev(v) for v in x]
    if not ON_DEVICE or not isinstance(x, numpy.ndarray) or is_dev(x): return x
    return _cupy.asarray(x) if DEVICE == "gpu" else x.view(FakeDeviceArray)

def on_host(f):
    """Run f on the CPU: array arguments are brought to the host, array results go back to the device."""
    if not ON_DEVICE: return f
    @functools.wraps(f)
    def g(*a, **k): return dev(f(*host(a), **{n: host(v) for n, v in k.items()}))
    return g

def kernel(f):
    """Mark a top-level numba kernel. On a (fake) device, passing it a device array is an error: CuPy arrays can't go into numba."""
    if not ON_DEVICE: return f
    @functools.wraps(f)
    def g(*a, **k):
        if any(is_dev(x) for x in _flat(list(a) + list(k.values()))): raise TypeError(f"{f.__name__}: numba kernel given a device array; call it through on_host")
        return f(*a, **k)
    g.py_func = getattr(f, "py_func", f)
    return g

def checksum(a):
    """Content key for a device array without copying it to the host: position-weighted sums of its raw bits."""
    b = xp.ascontiguousarray(a).reshape(-1).view(xp.uint8 if a.dtype.itemsize == 1 else xp.uint16 if a.dtype.itemsize == 2 else xp.uint32).astype(xp.uint64)
    w = (xp.arange(b.size, dtype=xp.uint64) * 2654435761 + 97) % 4294967291
    return (int((b * w).sum()), int((b ^ (w >> 7)).sum()), str(a.shape), str(a.dtype))

def info():
    return dict(device=DEVICE, name=DEVICE_NAME, wanted=WANT, error=DEVICE_ERROR)
