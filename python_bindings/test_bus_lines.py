import ctypes
import pytest

import bus_lines_module
from bus_lines_module import (
    MAX_SAFE_LINES,
    BusLine,
    SortType,
    bubble_sort_by_name,
    is_equal,
    is_sorted_by_distance,
    is_sorted_by_duration,
    is_sorted_by_frequency,
    is_sorted_by_name,
    quick_sort_bus_lines,
    sort_bus_lines,
)


def _sample_lines() -> list[BusLine]:
    return [
        BusLine("line9", 300, 45, 10),
        BusLine("line2", 100, 80, 30),
        BusLine("line10", 500, 20, 5),
        BusLine("alpha", 0, 100, 50),
        BusLine("bus1", 1000, 10, 1),
    ]


# --- Sorting correctness tests ---


def test_sort_by_name():
    lines = _sample_lines()
    result = sort_bus_lines(lines, "name")
    assert [b.name_str for b in result] == ["alpha", "bus1", "line10", "line2", "line9"]
    assert bubble_sort_by_name(lines) == result


def test_sort_by_distance():
    lines = _sample_lines()
    result = sort_bus_lines(lines, "distance")
    assert [b.distance for b in result] == [0, 100, 300, 500, 1000]
    assert quick_sort_bus_lines(lines, SortType.DISTANCE) == result


def test_sort_by_duration():
    lines = _sample_lines()
    result = sort_bus_lines(lines, "duration")
    assert [b.duration for b in result] == [10, 20, 45, 80, 100]
    assert sort_bus_lines(lines, SortType.DURATION) == result


def test_sort_by_frequency():
    lines = _sample_lines()
    result = sort_bus_lines(lines, "frequency")
    assert [b.frequency for b in result] == [1, 5, 10, 30, 50]
    assert sort_bus_lines(lines, SortType.FREQUENCY) == result


def test_sort_with_duplicate_keys():
    lines = [
        BusLine("c", 200, 30, 10),
        BusLine("a", 200, 30, 10),
        BusLine("b", 100, 30, 10),
    ]
    by_dist = sort_bus_lines(lines, "distance")
    assert [b.distance for b in by_dist] == [100, 200, 200]
    assert {b.name_str for b in by_dist} == {"a", "b", "c"}


def test_sort_empty_and_single_element():
    assert sort_bus_lines([], "name") == []
    assert sort_bus_lines([], "distance") == []

    single = [BusLine("only1", 50, 25, 5)]
    for mode in ("name", "distance", "duration", "frequency"):
        assert sort_bus_lines(single, mode) == single


def test_sort_does_not_mutate_input_list_and_accepts_iterables():
    original = _sample_lines()
    snapshot = [b.to_tuple() for b in original]

    sorted_from_gen = sort_bus_lines((b for b in original), "distance")
    assert [b.to_tuple() for b in original] == snapshot
    assert [b.distance for b in sorted_from_gen] == [0, 100, 300, 500, 1000]


def test_sort_mode_case_and_whitespace_insensitive():
    lines = _sample_lines()
    assert sort_bus_lines(lines, "  NAME ") == sort_bus_lines(lines, "name")
    assert sort_bus_lines(lines, "Distance") == sort_bus_lines(lines, "distance")


# --- C verification wrapper & binding tests ---


def test_c_verification_wrappers_agree_with_sorts():
    original = _sample_lines()

    by_name = sort_bus_lines(original, "name")
    by_dist = sort_bus_lines(original, "distance")
    by_dur = sort_bus_lines(original, "duration")
    by_freq = sort_bus_lines(original, "frequency")

    assert is_sorted_by_name(by_name) is True
    assert is_sorted_by_distance(by_dist) is True
    assert is_sorted_by_duration(by_dur) is True
    assert is_sorted_by_frequency(by_freq) is True
    assert is_sorted_by_distance(original) is False

    for sorted_list in (by_name, by_dist, by_dur, by_freq):
        assert is_equal(sorted_list, original) is True

    assert is_equal([], []) is True
    assert is_equal(by_name[:2], original) is False


def test_busline_struct_size_and_boundary_values():
    assert ctypes.sizeof(BusLine) == 36
    b_min = BusLine("a", 0, 10, 1)
    b_max = BusLine("z" * 20, 1000, 100, 50)
    assert b_min.to_tuple() == ("a", 0, 10, 1)
    assert b_max.to_tuple() == ("z" * 20, 1000, 100, 50)


# --- Security & hardening regression tests (Step 16) ---


def test_raw_cdll_handle_is_not_publicly_exported():
    assert not hasattr(bus_lines_module, "bus_lib")
    assert "_bus_lib" not in bus_lines_module.__all__


def test_post_construction_mutation_is_rejected_before_c_call():
    b1 = BusLine("line1", 100, 20, 5)
    b2 = BusLine("line2", 200, 30, 10)

    # Mutate distance out of range
    b1.distance = -5
    with pytest.raises(ValueError):
        sort_bus_lines([b1, b2], "distance")

    # Restore distance and mutate name to 21 non-null bytes (no null terminator)
    b1.distance = 100
    b1.name = b"a" * 21
    with pytest.raises(ValueError):
        sort_bus_lines([b1, b2], "name")

    # Mutate name to invalid non-ASCII byte
    b1.name = b"\xff"
    with pytest.raises(ValueError):
        sort_bus_lines([b1, b2], "name")


def test_excessively_large_input_rejected_to_prevent_c_stack_overflow():
    sample = BusLine("a1", 10, 20, 5)
    too_many = (sample for _ in range(MAX_SAFE_LINES + 1))
    with pytest.raises(ValueError, match="MAX_SAFE_LINES"):
        sort_bus_lines(too_many, "distance")


# --- Invalid input tests ---


@pytest.mark.parametrize(
    "bad_name",
    ["", "a" * 21, "Line1", "bus-1", "bus 1", "bus_1", "קו1", b"\xff"],
)
def test_invalid_busline_name_raises_value_error(bad_name):
    with pytest.raises(ValueError):
        BusLine(bad_name, 100, 20, 5)


def test_invalid_busline_name_type_raises_type_error():
    with pytest.raises(TypeError):
        BusLine(123, 100, 20, 5)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "distance,duration,frequency",
    [
        (-1, 20, 5),
        (1001, 20, 5),
        (100, 9, 5),
        (100, 101, 5),
        (100, 20, 0),
        (100, 20, 51),
    ],
)
def test_invalid_busline_numeric_ranges_raise_value_error(distance, duration, frequency):
    with pytest.raises(ValueError):
        BusLine("line1", distance, duration, frequency)


@pytest.mark.parametrize(
    "distance,duration,frequency",
    [
        (True, 20, 5),
        (100, False, 5),
        (100, 20, True),
        (12.5, 20, 5),
        ("100", 20, 5),
    ],
)
def test_invalid_busline_numeric_types_raise_type_error(distance, duration, frequency):
    with pytest.raises(TypeError):
        BusLine("line1", distance, duration, frequency)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad_mode", ["", "speed", "test", "invalid"])
def test_invalid_sort_by_mode_raises_value_error(bad_mode):
    with pytest.raises(ValueError):
        sort_bus_lines(_sample_lines(), bad_mode)


@pytest.mark.parametrize("bad_mode_type", [0, None, ["name"]])
def test_invalid_sort_by_type_raises_type_error(bad_mode_type):
    with pytest.raises(TypeError):
        sort_bus_lines(_sample_lines(), bad_mode_type)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad_lines", ["line1", b"line1", None, [("a", 1, 10, 1)]])
def test_invalid_lines_collection_raises_type_error(bad_lines):
    with pytest.raises(TypeError):
        sort_bus_lines(bad_lines, "name")  # type: ignore[arg-type]


def test_quick_sort_rejects_raw_int_sort_type():
    with pytest.raises(TypeError):
        quick_sort_bus_lines(_sample_lines(), 0)  # type: ignore[arg-type]
