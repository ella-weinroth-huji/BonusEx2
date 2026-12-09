import ctypes
import sys
from pathlib import Path

# Locate the compiled shared library next to this module
_lib_name = "libfib.dll" if sys.platform == "win32" else "libfib.so"
_LIB_PATH = Path(__file__).resolve().parent / _lib_name

# Load the shared library into Python
fib_lib = ctypes.CDLL(str(_LIB_PATH))

# Explicitly declare the C function's parameter and return types: int CFib(int n)
fib_lib.CFib.argtypes = [ctypes.c_int]
fib_lib.CFib.restype = ctypes.c_int


def fib(n: int) -> int:
    """Return the n-th Fibonacci number by calling the C CFib(n) function."""
    return fib_lib.CFib(n)
