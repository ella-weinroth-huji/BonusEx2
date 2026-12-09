import concurrent.futures
import ctypes
import decimal
import enum
import fractions
import pytest

from fib_module import fib, fib_lib


def test_fib_zero():
    """Base case: fib(0) should return 0."""
    assert fib(0) == 0


def test_fib_one():
    """Base case: fib(1) should return 1."""
    assert fib(1) == 1


def test_fib_small_values():
    """Verify early Fibonacci sequence values."""
    expected = [0, 1, 1, 2, 3, 5, 8, 13]
    for n, value in enumerate(expected):
        assert fib(n) == value


def test_fib_ten():
    """Larger calculation: fib(10) should return 55."""
    assert fib(10) == 55


def test_fib_negative_inputs():
    """CFib returns n directly when n <= 1, including negative numbers."""
    assert fib(-1) == -1
    assert fib(-5) == -5


@pytest.mark.parametrize("bad_input", ["10", 3.5, None])
def test_fib_invalid_types(bad_input):
    """argtypes = [c_int] rejects non-integer arguments in Python."""
    with pytest.raises(ctypes.ArgumentError):
        fib(bad_input)


def test_fib_bool_inputs():
    """In Python, bool is a subclass of int, so c_int accepts True/False."""
    assert fib(False) == 0
    assert fib(True) == 1


def test_fib_32bit_input_wraparound():
    """Values outside signed 32-bit int wrap silently in ctypes.c_int."""
    assert fib(2**31) == -(2**31)
    assert fib(2**32) == 0


def test_fib_negative_wrap_to_positive():
    """A large negative input can wrap in 32-bit c_int into a positive n."""
    assert fib(-(2**31)) == -(2**31)
    assert fib(-(2**32) + 10) == 55


def test_fib_int_like_objects():
    """ctypes.c_int accepts IntEnum, ctypes.c_int, and __index__ objects."""
    class MyIntEnum(enum.IntEnum):
        TEN = 10

    class IndexOnly:
        def __index__(self):
            return 10

    assert fib(MyIntEnum.TEN) == 55
    assert fib(ctypes.c_int(10)) == 55
    assert fib(IndexOnly()) == 55


def test_fib_wrapper_rejects_extra_args():
    """Python wrapper enforces exact arity, unlike raw ctypes argtypes."""
    with pytest.raises(TypeError):
        fib(10, 999)
    assert fib_lib.CFib(10, 999) == 55


def test_fib_concurrent_calls():
    """CFib has no mutable global state and works safely across threads."""
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(fib, [0, 1, 5, 10]))
    assert results == [0, 1, 5, 55]


def test_fib_keyword_argument():
    """Wrapper supports keyword arguments, unlike raw ctypes functions."""
    assert fib(n=10) == 55
    with pytest.raises(TypeError):
        fib_lib.CFib(n=10)


def test_fib_return_type_is_python_int():
    """ctypes unboxes c_int return values to native Python int."""
    assert type(fib(10)) is int
    assert type(fib(False)) is int


def test_fib_int_subclass_uses_value_not_dunder_int():
    """ctypes reads the underlying int value rather than calling __int__."""
    class WeirdInt(int):
        def __int__(self):
            return 99

    assert fib(WeirdInt(10)) == 55


@pytest.mark.parametrize("numeric", [decimal.Decimal(10), fractions.Fraction(10, 1), b"10"])
def test_fib_rejects_numeric_types_without_index(numeric):
    """Types without __index__ (Decimal, Fraction, bytes) are rejected."""
    with pytest.raises(ctypes.ArgumentError):
        fib(numeric)


def test_fib_matches_python_reference():
    """Cross-check C implementation against iterative Python Fibonacci for 0..20."""
    a, b = 0, 1
    for n in range(21):
        assert fib(n) == a
        a, b = b, a + b
