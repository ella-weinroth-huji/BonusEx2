import ctypes
import enum
import sys
from pathlib import Path
from typing import Iterable

NAME_LEN = 21
MAX_NAME_LEN = 20
MIN_DIST, MAX_DIST = 0, 1000
MIN_DUR, MAX_DUR = 10, 100
MIN_FREQ, MAX_FREQ = 1, 50
MAX_SAFE_LINES = 10_000

__all__ = [
    "BusLine",
    "SortType",
    "MAX_SAFE_LINES",
    "bubble_sort_by_name",
    "quick_sort_bus_lines",
    "sort_bus_lines",
    "is_sorted_by_name",
    "is_sorted_by_distance",
    "is_sorted_by_duration",
    "is_sorted_by_frequency",
    "is_equal",
]


def _validate_int_range(value: int, field: str, min_val: int, max_val: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{field} must be an int, got {type(value).__name__}")
    if not (min_val <= value <= max_val):
        raise ValueError(f"{field} must be between {min_val} and {max_val}, got {value}")
    return value


def _validate_name(name: str | bytes) -> bytes:
    if isinstance(name, bytes):
        try:
            name_str = name.decode("ascii")
        except UnicodeDecodeError as exc:
            raise ValueError("name must contain only lowercase ASCII letters and digits") from exc
    elif isinstance(name, str):
        name_str = name
    else:
        raise TypeError(f"name must be str or bytes, got {type(name).__name__}")

    if not (1 <= len(name_str) <= MAX_NAME_LEN):
        raise ValueError(f"name length must be between 1 and {MAX_NAME_LEN}")
    if not all(("a" <= ch <= "z") or ("0" <= ch <= "9") for ch in name_str):
        raise ValueError("name must contain only lowercase letters ('a'-'z') and digits ('0'-'9')")
    return name_str.encode("ascii")


class BusLine(ctypes.Structure):
    """ctypes mapping of C's `struct BusLine` from sort_bus_lines.h."""

    _fields_ = [
        ("name", ctypes.c_char * NAME_LEN),
        ("distance", ctypes.c_int),
        ("duration", ctypes.c_int),
        ("frequency", ctypes.c_int),
    ]

    def __init__(
        self,
        name: str | bytes = b"a",
        distance: int = MIN_DIST,
        duration: int = MIN_DUR,
        frequency: int = MIN_FREQ,
    ) -> None:
        encoded_name = _validate_name(name)
        valid_distance = _validate_int_range(distance, "distance", MIN_DIST, MAX_DIST)
        valid_duration = _validate_int_range(duration, "duration", MIN_DUR, MAX_DUR)
        valid_frequency = _validate_int_range(frequency, "frequency", MIN_FREQ, MAX_FREQ)
        super().__init__(encoded_name, valid_distance, valid_duration, valid_frequency)

    @property
    def name_str(self) -> str:
        return self.name.decode("ascii")

    def to_tuple(self) -> tuple[str, int, int, int]:
        return (self.name_str, self.distance, self.duration, self.frequency)

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, BusLine):
            return NotImplemented
        return self.to_tuple() == other.to_tuple()

    def __repr__(self) -> str:
        return (
            f"BusLine(name={self.name_str!r}, distance={self.distance}, "
            f"duration={self.duration}, frequency={self.frequency})"
        )


class SortType(enum.IntEnum):
    """ctypes mapping of C's `enum SortType` from sort_bus_lines.h."""

    DISTANCE = 0
    DURATION = 1
    FREQUENCY = 2


def _get_library_name() -> str:
    if sys.platform == "win32":
        return "libbuslines.dll"
    if sys.platform == "darwin":
        return "libbuslines.dylib"
    return "libbuslines.so"


# Load the compiled C shared library via an absolute path to prevent search-order hijacking
_LIB_PATH = Path(__file__).resolve().parent / _get_library_name()
if not _LIB_PATH.is_file():
    raise FileNotFoundError(
        f"Compiled shared library not found at {_LIB_PATH}. "
        "Compile sort_bus_lines.c and test_bus_lines.c with gcc -shared first."
    )

_bus_lib = ctypes.CDLL(str(_LIB_PATH))
_BusLinePtr = ctypes.POINTER(BusLine)

# Declare C function signatures from sort_bus_lines.h
_bus_lib.bus_bubble_sort.argtypes = [_BusLinePtr, _BusLinePtr]
_bus_lib.bus_bubble_sort.restype = None

_bus_lib.bus_quick_sort.argtypes = [_BusLinePtr, _BusLinePtr, ctypes.c_int]
_bus_lib.bus_quick_sort.restype = None

# Declare C verification helper signatures from test_bus_lines.h
for _fn_name in (
    "is_sorted_by_distance",
    "is_sorted_by_duration",
    "is_sorted_by_frequency",
    "is_sorted_by_name",
):
    _fn = getattr(_bus_lib, _fn_name)
    _fn.argtypes = [_BusLinePtr, _BusLinePtr]
    _fn.restype = ctypes.c_int

_bus_lib.is_equal.argtypes = [_BusLinePtr, _BusLinePtr, _BusLinePtr, _BusLinePtr]
_bus_lib.is_equal.restype = ctypes.c_int


def _prepare_array(lines: Iterable[BusLine]) -> tuple[ctypes.Array, int]:
    """Validate (including against post-init mutation) and pack into a C BusLine array."""
    if isinstance(lines, (str, bytes)):
        raise TypeError("lines must be an iterable of BusLine objects, not str/bytes")

    validated: list[BusLine] = []
    for item in lines:
        if not isinstance(item, BusLine):
            raise TypeError(f"Expected BusLine instance, got {type(item).__name__}")
        if len(validated) >= MAX_SAFE_LINES:
            raise ValueError(
                f"Input exceeds MAX_SAFE_LINES ({MAX_SAFE_LINES}); "
                "rejected to avoid C quicksort stack overflow."
            )
        # Re-validate all fields so post-construction mutations cannot pass
        # out-of-range values or non-null-terminated 21-byte names to C.
        validated.append(
            BusLine(item.name, item.distance, item.duration, item.frequency)
        )

    count = len(validated)
    c_array = (BusLine * count)(*validated)
    return c_array, count


def _array_to_list(c_array: ctypes.Array, count: int) -> list[BusLine]:
    return [
        BusLine(c_array[i].name_str, c_array[i].distance, c_array[i].duration, c_array[i].frequency)
        for i in range(count)
    ]


def bubble_sort_by_name(lines: Iterable[BusLine]) -> list[BusLine]:
    """Sort BusLine items by name using C's `bus_bubble_sort`."""
    c_array, count = _prepare_array(lines)
    if count > 1:
        _bus_lib.bus_bubble_sort(ctypes.byref(c_array[0]), ctypes.byref(c_array[count - 1]))
    return _array_to_list(c_array, count)


def quick_sort_bus_lines(lines: Iterable[BusLine], sort_type: SortType) -> list[BusLine]:
    """Sort BusLine items numerically using C's `bus_quick_sort`."""
    if not isinstance(sort_type, SortType):
        raise TypeError(f"sort_type must be a SortType enum, got {type(sort_type).__name__}")
    c_array, count = _prepare_array(lines)
    if count > 1:
        _bus_lib.bus_quick_sort(
            ctypes.byref(c_array[0]), ctypes.byref(c_array[count - 1]), int(sort_type)
        )
    return _array_to_list(c_array, count)


def sort_bus_lines(lines: Iterable[BusLine], sort_by: str | SortType) -> list[BusLine]:
    """Unified wrapper replacing main.c's mode dispatch.

    `sort_by` may be "name", "distance", "duration", "frequency", or a SortType enum.
    """
    if isinstance(sort_by, SortType):
        return quick_sort_bus_lines(lines, sort_by)
    if not isinstance(sort_by, str):
        raise TypeError(f"sort_by must be a str or SortType, got {type(sort_by).__name__}")

    mode = sort_by.strip().lower()
    if mode == "name":
        return bubble_sort_by_name(lines)
    if mode == "distance":
        return quick_sort_bus_lines(lines, SortType.DISTANCE)
    if mode == "duration":
        return quick_sort_bus_lines(lines, SortType.DURATION)
    if mode == "frequency":
        return quick_sort_bus_lines(lines, SortType.FREQUENCY)

    raise ValueError(
        f"Invalid sort_by mode {sort_by!r}. Expected 'name', 'distance', 'duration', or 'frequency'."
    )


def _check_sorted(lines: Iterable[BusLine], c_func) -> bool:
    c_array, count = _prepare_array(lines)
    if count <= 1:
        return True
    return bool(c_func(ctypes.byref(c_array[0]), ctypes.byref(c_array[count - 1])))


def is_sorted_by_name(lines: Iterable[BusLine]) -> bool:
    """Verify ordering by name using C's `is_sorted_by_name`."""
    return _check_sorted(lines, _bus_lib.is_sorted_by_name)


def is_sorted_by_distance(lines: Iterable[BusLine]) -> bool:
    """Verify ordering by distance using C's `is_sorted_by_distance`."""
    return _check_sorted(lines, _bus_lib.is_sorted_by_distance)


def is_sorted_by_duration(lines: Iterable[BusLine]) -> bool:
    """Verify ordering by duration using C's `is_sorted_by_duration`."""
    return _check_sorted(lines, _bus_lib.is_sorted_by_duration)


def is_sorted_by_frequency(lines: Iterable[BusLine]) -> bool:
    """Verify ordering by frequency using C's `is_sorted_by_frequency`."""
    return _check_sorted(lines, _bus_lib.is_sorted_by_frequency)


def is_equal(sorted_lines: Iterable[BusLine], original_lines: Iterable[BusLine]) -> bool:
    """Verify two BusLine sequences match using C's `is_equal`."""
    sorted_arr, sorted_count = _prepare_array(sorted_lines)
    orig_arr, orig_count = _prepare_array(original_lines)
    if sorted_count != orig_count:
        return False
    if sorted_count == 0:
        return True
    return bool(
        _bus_lib.is_equal(
            ctypes.byref(sorted_arr[0]),
            ctypes.byref(sorted_arr[sorted_count - 1]),
            ctypes.byref(orig_arr[0]),
            ctypes.byref(orig_arr[orig_count - 1]),
        )
    )
