"""Educational text-based pointer & memory visualizer for bus_bubble_sort.

External simulation only — does NOT modify or replace sort_bus_lines.c.
Translates the C pointer names from sort_bus_lines.c into standard textbook names:
  - start : start (points to first BusLine)
  - end   : end   (points to last BusLine, inclusive, matching sort_bus_lines.c)
  - i     : current_end in sort_bus_lines.c (outer rightmost unsorted boundary)
  - j     : i in sort_bus_lines.c (inner scan pointer)
  - j + 1 : i + 1 in sort_bus_lines.c (adjacent right neighbor)
"""

from dataclasses import dataclass

BASE_ADDR = 0x1000
CELL_STRIDE = 0x24  # 36 bytes == real sizeof(BusLine) (0x1000, 0x1024, 0x1048)


@dataclass
class VisualBusLine:
    name: str
    distance: int
    duration: int
    frequency: int


def format_addr(index: int, base_addr: int = BASE_ADDR, stride: int = CELL_STRIDE) -> str:
    return f"0x{base_addr + index * stride:04X}"


def c_strcmp(a: str, b: str) -> int:
    if a < b:
        return -1
    if a > b:
        return 1
    return 0


def format_memory_cells(
    cells: list[VisualBusLine],
    pointer_tags: dict[int, list[str]],
    base_addr: int = BASE_ADDR,
    stride: int = CELL_STRIDE,
) -> str:
    lines = ["Memory cells (consecutive BusLine objects):"]
    max_name_width = max((len(c.name) + 2 for c in cells), default=6)
    for idx, bus in enumerate(cells):
        addr = format_addr(idx, base_addr, stride)
        quoted = f'"{bus.name}"'
        tags = pointer_tags.get(idx, [])
        arrow = f"  <-- {', '.join(tags)}" if tags else ""
        lines.append(
            f"  [{idx}] addr={addr}  name={quoted:<{max_name_width}}  "
            f"dist={bus.distance:<3}  dur={bus.duration:<3}  freq={bus.frequency:<2}{arrow}"
        )
    return "\n".join(lines)


def simulate_bubble_sort(
    initial_buses: list[VisualBusLine],
    base_addr: int = BASE_ADDR,
    stride: int = CELL_STRIDE,
) -> str:
    cells = [
        VisualBusLine(b.name, b.distance, b.duration, b.frequency) for b in initial_buses
    ]
    n = len(cells)
    output: list[str] = []

    output.append("=== Bubble Sort Pointer & Memory Visualization ===")
    output.append(
        f"Initial array ({n} BusLine structs, base=0x{base_addr:04X}, "
        f"sizeof(BusLine) = {stride} bytes = 0x{stride:X}):"
    )
    if n == 0:
        output.append("  (empty array — nothing to sort)")
        return "\n".join(output)

    start_idx = 0
    end_idx = n - 1  # Inclusive end pointer, matching bus_bubble_sort(start, end)

    init_tags: dict[int, list[str]] = {}
    init_tags.setdefault(start_idx, []).append("start")
    init_tags.setdefault(end_idx, []).append("end")
    output.append(format_memory_cells(cells, init_tags, base_addr, stride))
    output.append("")

    if start_idx >= end_idx:
        output.append("start >= end: fewer than 2 elements, returning immediately.")
        return "\n".join(output)

    step = 1
    pass_num = 1
    i_idx = end_idx  # Outer pointer `i` (corresponds to `current_end` in sort_bus_lines.c)

    while i_idx > start_idx:
        i_addr = format_addr(i_idx, base_addr, stride)
        output.append(
            f"--- Outer loop (pass {pass_num}): i index = {i_idx}, i addr = {i_addr} ---"
        )

        for j_idx in range(start_idx, i_idx):
            j_next_idx = j_idx + 1

            tags: dict[int, list[str]] = {}
            tags.setdefault(start_idx, []).append("start")
            tags.setdefault(end_idx, []).append("end")
            tags.setdefault(i_idx, []).append("i")
            tags.setdefault(j_idx, []).append("j")
            tags.setdefault(j_next_idx, []).append("j + 1")

            output.append(f"\nStep {step}")
            output.append(format_memory_cells(cells, tags, base_addr, stride))

            start_addr = format_addr(start_idx, base_addr, stride)
            end_addr = format_addr(end_idx, base_addr, stride)
            j_addr = format_addr(j_idx, base_addr, stride)
            j_next_addr = format_addr(j_next_idx, base_addr, stride)

            output.append("Pointer values:")
            output.append(f'  start = {start_addr} -> "{cells[start_idx].name}"')
            output.append(
                f'  end   = {end_addr} -> "{cells[end_idx].name}" (inclusive last element)'
            )
            output.append(f'  i     = {i_addr} -> "{cells[i_idx].name}"')
            output.append(f'  j     = {j_addr} -> "{cells[j_idx].name}"')
            output.append(f'  j + 1 = {j_next_addr} -> "{cells[j_next_idx].name}"')

            left_name = cells[j_idx].name
            right_name = cells[j_next_idx].name
            cmp_val = c_strcmp(left_name, right_name)
            output.append(
                f'Compare strcmp(j->name, (j+1)->name): strcmp("{left_name}", "{right_name}")'
            )

            if cmp_val > 0:
                output.append(
                    f"Result > 0: SWAP triggered! swap_buses({j_addr}, {j_next_addr}) "
                    f'swaps [{j_idx}] "{left_name}" <-> [{j_next_idx}] "{right_name}"'
                )
                cells[j_idx], cells[j_next_idx] = cells[j_next_idx], cells[j_idx]
                names_after = ", ".join(f'"{c.name}"' for c in cells)
                output.append(f"Array state after swap: [{names_after}]")
                output.append(format_memory_cells(cells, tags, base_addr, stride))
            else:
                output.append("Result <= 0: no swap")
                names_unchanged = ", ".join(f'"{c.name}"' for c in cells)
                output.append(f"Array unchanged: [{names_unchanged}]")

            step += 1

        prev_i_addr = format_addr(i_idx, base_addr, stride)
        locked_name = cells[i_idx].name
        i_idx -= 1
        new_i_addr = format_addr(i_idx, base_addr, stride)
        output.append(
            f'\nEnd of pass {pass_num}: "{locked_name}" is now locked at {prev_i_addr}; '
            f"i-- moves i from {prev_i_addr} to {new_i_addr}.\n"
        )
        pass_num += 1

    final_tags: dict[int, list[str]] = {}
    final_tags.setdefault(start_idx, []).append("start")
    final_tags.setdefault(start_idx, []).append("i (loop ends: i == start)")
    final_tags.setdefault(end_idx, []).append("end")

    final_names = ", ".join(f'"{c.name}"' for c in cells)
    output.append("=== Final sorted array ===")
    output.append(f"[{final_names}]")
    output.append(format_memory_cells(cells, final_tags, base_addr, stride))
    return "\n".join(output)


def default_demo_buses() -> list[VisualBusLine]:
    return [
        VisualBusLine(name="Dan", distance=12, duration=15, frequency=5),
        VisualBusLine(name="Alice", distance=7, duration=20, frequency=10),
        VisualBusLine(name="Charlie", distance=20, duration=23, frequency=15),
    ]


if __name__ == "__main__":
    print(simulate_bubble_sort(default_demo_buses()))
