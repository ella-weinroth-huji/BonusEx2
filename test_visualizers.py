import ctypes
import re
import subprocess
from pathlib import Path

import pytest

from bus_lines_module import BusLine
from visualize_bubble_sort import (
    BASE_ADDR,
    CELL_STRIDE,
    VisualBusLine,
    default_demo_buses,
    simulate_bubble_sort,
)

ROOT = Path(__file__).resolve().parent
VIS_EXE = ROOT / "visualize_sorts.exe"
STRIDE = ctypes.sizeof(BusLine)  # 36 bytes (0x24)


# --- Python Bubble Sort Visualizer Tests ---


def test_python_visualizer_uses_real_busline_stride():
    assert CELL_STRIDE == STRIDE == 36
    out = simulate_bubble_sort(default_demo_buses())
    assert f"0x{BASE_ADDR:04X}" in out
    assert f"0x{BASE_ADDR + STRIDE:04X}" in out  # 0x1024
    assert f"0x{BASE_ADDR + 2 * STRIDE:04X}" in out  # 0x1048


def test_python_visualizer_trace_and_final_order():
    out = simulate_bubble_sort(default_demo_buses())
    assert 'strcmp("Dan", "Alice")' in out
    assert 'strcmp("Dan", "Charlie")' in out
    assert 'strcmp("Alice", "Charlie")' in out
    assert out.count("SWAP triggered!") == 2
    assert '=== Final sorted array ===\n["Alice", "Charlie", "Dan"]' in out


def test_python_visualizer_edge_cases():
    # Empty array
    assert "empty array" in simulate_bubble_sort([])

    # Single element
    assert "start >= end" in simulate_bubble_sort([VisualBusLine("solo", 10, 20, 5)])

    # Already sorted (0 swaps)
    sorted_buses = [
        VisualBusLine("a1", 10, 20, 5),
        VisualBusLine("b2", 20, 30, 10),
        VisualBusLine("c3", 30, 40, 15),
    ]
    out_sorted = simulate_bubble_sort(sorted_buses)
    assert out_sorted.count("SWAP triggered!") == 0
    assert '["a1", "b2", "c3"]' in out_sorted

    # Reverse sorted (3 swaps for n=3)
    rev_buses = list(reversed(sorted_buses))
    out_rev = simulate_bubble_sort(rev_buses)
    assert out_rev.count("SWAP triggered!") == 3
    assert '["a1", "b2", "c3"]' in out_rev

    # Duplicate names (stable: 0 swaps when equal)
    dup_buses = [
        VisualBusLine("same", 100, 20, 5),
        VisualBusLine("same", 200, 30, 10),
    ]
    out_dup = simulate_bubble_sort(dup_buses)
    assert out_dup.count("SWAP triggered!") == 0


# --- C Visualizer (visualize_sorts.exe) Tests ---


@pytest.mark.parametrize(
    "mode",
    ["bubble", "quick_distance", "quick_duration", "quick_frequency"],
)
def test_c_visualizer_modes_match_original_c_and_addresses_are_consistent(mode):
    result = subprocess.run(
        [str(VIS_EXE), mode],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    out = result.stdout

    # Built-in byte-for-byte comparison with original sort_bus_lines.c passed
    assert "byte-for-byte: YES" in out
    assert ": NO" not in out

    # Parse every memory-cell address printed during the run: `[k] addr=<HEX>`
    cell_matches = re.findall(r"\[(\d+)\]\s+addr=(?:0x)?([0-9A-Fa-f]+)", out)
    assert len(cell_matches) >= 3

    addrs_by_index: dict[int, set[int]] = {}
    for idx_str, hex_addr in cell_matches:
        idx = int(idx_str)
        addrs_by_index.setdefault(idx, set()).add(int(hex_addr, 16))

    # Invariant 1: Every index [k] keeps the exact same RAM address throughout the entire run
    for idx, seen_addrs in addrs_by_index.items():
        assert len(seen_addrs) == 1, f"Address for index [{idx}] changed during run: {seen_addrs}"

    # Invariant 2: Consecutive cells are spaced by exact sizeof(BusLine) == 36 bytes (0x24)
    base_addr = next(iter(addrs_by_index[0]))
    valid_addrs = set()
    for idx in sorted(addrs_by_index):
        addr = next(iter(addrs_by_index[idx]))
        assert addr - base_addr == idx * STRIDE
        valid_addrs.add(addr)

    # Invariant 3: Verify pointer-arithmetic transitions printed in trace lines
    if mode == "bubble":
        # Check `i=<HEX> (...), i+1=<HEX>` always steps by +36 bytes and stays in valid_addrs
        pair_matches = re.findall(
            r'i=(?:0x)?([0-9A-Fa-f]+) \("[^"]+"\), i\+1=(?:0x)?([0-9A-Fa-f]+)', out
        )
        assert len(pair_matches) == 3
        for i_hex, next_hex in pair_matches:
            i_addr, next_addr = int(i_hex, 16), int(next_hex, 16)
            assert i_addr in valid_addrs and next_addr in valid_addrs
            assert next_addr - i_addr == STRIDE

        # Check `current_end--` always steps back by -36 bytes
        dec_matches = re.findall(
            r"locked at (?:0x)?([0-9A-Fa-f]+); current_end-- -> (?:0x)?([0-9A-Fa-f]+)", out
        )
        assert len(dec_matches) == 2
        for cur_hex, prev_hex in dec_matches:
            assert int(cur_hex, 16) - int(prev_hex, 16) == STRIDE
    else:
        # Quick Sort: check every `j++ (<HEX> -> <HEX>)` and `i++ (<HEX> -> <HEX>)` steps by +36 bytes
        for old_hex, new_hex in re.findall(
            r"[ij]\+\+ \((?:0x)?([0-9A-Fa-f]+) -> (?:0x)?([0-9A-Fa-f]+)\)", out
        ):
            assert int(new_hex, 16) - int(old_hex, 16) == STRIDE

        # Check `p-1` and `p+1` recursive boundary arithmetic
        for p_hex, pm1_hex in re.findall(
            r"p > start \((?:0x)?([0-9A-Fa-f]+) > (?:0x)?[0-9A-Fa-f]+\): recurse LEFT on \[(?:0x)?[0-9A-Fa-f]+ \.\. p-1=(?:0x)?([0-9A-Fa-f]+)\]",
            out,
        ):
            assert int(p_hex, 16) - int(pm1_hex, 16) == STRIDE

        for p_hex, pp1_hex in re.findall(
            r"p < end \((?:0x)?([0-9A-Fa-f]+) < (?:0x)?[0-9A-Fa-f]+\): recurse RIGHT on \[p\+1=(?:0x)?([0-9A-Fa-f]+)",
            out,
        ):
            assert int(pp1_hex, 16) - int(p_hex, 16) == STRIDE


def test_c_visualizer_edge_cases_suite():
    """Runs NULL/reversed guards, 1-element, sorted, reverse-sorted, and duplicate-key cases in C."""
    result = subprocess.run(
        [str(VIS_EXE), "edge_cases"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "=== EDGE CASE SUITE SUMMARY: ALL PASSED ===" in result.stdout
    assert result.stdout.count("NULL pointer guard") == 2
    assert result.stdout.count("byte-for-byte: YES | is_sorted: YES | is_equal: YES") == 10


def test_c_visualizer_default_runs_both_sorts():
    result = subprocess.run([str(VIS_EXE)], capture_output=True, text=True, check=False)
    assert result.returncode == 0
    assert "BUBBLE SORT POINTER & MEMORY VISUALIZATION" in result.stdout
    assert "QUICK SORT POINTER & MEMORY VISUALIZATION" in result.stdout
    assert result.stdout.count("byte-for-byte: YES") == 2
    assert result.stdout.count("is_equal: YES") == 2


@pytest.mark.parametrize("bad_args", [["unknown_mode"], ["bubble", "extra_arg"]])
def test_c_visualizer_invalid_args_return_nonzero(bad_args):
    result = subprocess.run(
        [str(VIS_EXE), *bad_args],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "Usage:" in result.stdout
