#include "sort_bus_lines.h"
#include "test_bus_lines.h"
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * External educational pointer & memory visualization for:
 *   1. bus_bubble_sort  (sorts by name)
 *   2. bus_quick_sort + partition  (sorts by DISTANCE, DURATION, or FREQUENCY)
 *
 * Original C files (sort_bus_lines.c, sort_bus_lines.h, test_bus_lines.c, main.c)
 * remain 100% unmodified. The instrumented static functions below preserve the
 * exact pointer logic of sort_bus_lines.c while printing live memory addresses.
 */

static void visual_swap_buses(BusLine *bus_1, BusLine *bus_2)
{
    BusLine temp_bus = *bus_1;
    *bus_1 = *bus_2;
    *bus_2 = temp_bus;
}

static int visual_get_bus_value(const BusLine *bus, SortType sort_type)
{
    switch (sort_type)
    {
        case DISTANCE:
            return bus->distance;
        case DURATION:
            return bus->duration;
        case FREQUENCY:
            return bus->frequency;
    }
    return 0;
}

static const char *sort_type_name(SortType sort_type)
{
    switch (sort_type)
    {
        case DISTANCE:
            return "DISTANCE";
        case DURATION:
            return "DURATION";
        case FREQUENCY:
            return "FREQUENCY";
    }
    return "UNKNOWN";
}

/* Print the entire BusLine array with real memory addresses and active pointer tags */
static void print_bubble_memory(const BusLine *base,
                                size_t total_len,
                                const BusLine *start,
                                const BusLine *end,
                                const BusLine *current_end,
                                const BusLine *scan_i,
                                const BusLine *scan_next)
{
    printf("  Memory cells (sizeof(BusLine) = %zu bytes = 0x%zX):\n",
           sizeof(BusLine), sizeof(BusLine));
    for (size_t k = 0; k < total_len; k++)
    {
        const BusLine *cell = base + k;
        printf("    [%zu] addr=%p  name=\"%-8.20s\" dist=%-4d dur=%-3d freq=%-2d",
               k, (const void *)cell, cell->name,
               cell->distance, cell->duration, cell->frequency);

        int first_tag = 1;
        if (cell == start || cell == end || cell == current_end ||
            cell == scan_i || cell == scan_next)
        {
            printf("  <-- ");
            if (cell == start)
            {
                printf("%sstart", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == end)
            {
                printf("%send", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == current_end)
            {
                printf("%scurrent_end", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == scan_i)
            {
                printf("%si", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == scan_next)
            {
                printf("%si+1", first_tag ? "" : ", ");
                first_tag = 0;
            }
        }
        printf("\n");
    }
}

static void visual_bubble_sort(BusLine *base, size_t total_len, BusLine *start, BusLine *end)
{
    printf("======================================================================\n");
    printf("BUBBLE SORT POINTER & MEMORY VISUALIZATION (by name)\n");
    printf("======================================================================\n");
    if (start == NULL || end == NULL)
    {
        printf("NULL pointer guard (start=%p, end=%p) -> return.\n\n",
               (const void *)start, (const void *)end);
        return;
    }
    if (start >= end)
    {
        printf("Base/guard hit (start=%p >= end=%p): fewer than 2 elements, return.\n\n",
               (const void *)start, (const void *)end);
        return;
    }

    print_bubble_memory(base, total_len, start, end, NULL, NULL, NULL);
    printf("\n");

    int pass = 1;
    int step = 1;
    BusLine *current_end = end;
    while (current_end > start)
    {
        printf("--- Outer Pass %d: current_end = %p (index %td, \"%.20s\") ---\n",
               pass, (const void *)current_end, current_end - base, current_end->name);

        for (BusLine *i = start; i < current_end; i++)
        {
            printf("\n  [Bubble Step %d]\n", step++);
            print_bubble_memory(base, total_len, start, end, current_end, i, i + 1);
            printf("  Pointers: start=%p, end=%p, current_end=%p, i=%p (\"%.20s\"), i+1=%p (\"%.20s\")\n",
                   (const void *)start, (const void *)end, (const void *)current_end,
                   (const void *)i, i->name, (const void *)(i + 1), (i + 1)->name);

            const int compare = strcmp(i->name, (i + 1)->name);
            printf("  Compare: strcmp(\"%.20s\", \"%.20s\") = %d -> ", i->name, (i + 1)->name, compare);
            if (compare > 0)
            {
                printf("SWAP (%p <-> %p)\n", (const void *)i, (const void *)(i + 1));
                visual_swap_buses(i, i + 1);
                print_bubble_memory(base, total_len, start, end, current_end, i, i + 1);
            }
            else
            {
                printf("no swap\n");
            }
        }
        printf("\n  End of Pass %d: \"%.20s\" locked at %p; current_end-- -> %p\n\n",
               pass, current_end->name, (const void *)current_end, (const void *)(current_end - 1));
        current_end--;
        pass++;
    }

    printf("=== Bubble Sort Final Memory State ===\n");
    print_bubble_memory(base, total_len, start, end, NULL, NULL, NULL);
    printf("\n");
}

/* Print the entire BusLine array with Quick Sort pointers and active slice markers */
static void print_quick_memory(const BusLine *base,
                               size_t total_len,
                               const BusLine *slice_start,
                               const BusLine *slice_end,
                               const BusLine *ptr_i,
                               const BusLine *ptr_j,
                               const BusLine *ptr_p,
                               SortType sort_type)
{
    printf("    Memory cells (active slice [%td..%td], key=%s):\n",
           slice_start - base, slice_end - base, sort_type_name(sort_type));
    for (size_t k = 0; k < total_len; k++)
    {
        const BusLine *cell = base + k;
        int in_slice = (cell >= slice_start && cell <= slice_end);
        printf("      %s[%zu] addr=%p  name=\"%-8.20s\" key=%-4d (dist=%d, dur=%d, freq=%d)",
               in_slice ? "*" : " ",
               k,
               (const void *)cell,
               cell->name,
               visual_get_bus_value(cell, sort_type),
               cell->distance,
               cell->duration,
               cell->frequency);

        int first_tag = 1;
        if (cell == slice_start || cell == slice_end ||
            cell == ptr_i || cell == ptr_j || cell == ptr_p)
        {
            printf("  <-- ");
            if (cell == slice_start)
            {
                printf("%sstart", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == slice_end)
            {
                const char *end_label = (ptr_i != NULL || ptr_j != NULL) ? "end(pivot)" : "end";
                printf("%s%s", first_tag ? "" : ", ", end_label);
                first_tag = 0;
            }
            if (cell == ptr_i)
            {
                printf("%si", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == ptr_j)
            {
                printf("%sj", first_tag ? "" : ", ");
                first_tag = 0;
            }
            if (cell == ptr_p)
            {
                printf("%sp(pivot locked)", first_tag ? "" : ", ");
                first_tag = 0;
            }
        }
        printf("\n");
    }
}

static BusLine *visual_partition(BusLine *base,
                                 size_t total_len,
                                 BusLine *start,
                                 BusLine *end,
                                 SortType sort_type,
                                 int depth,
                                 int *step_counter)
{
    BusLine *i = start;
    BusLine *j = start;
    int pivot_val = visual_get_bus_value(end, sort_type);

    printf("  [Depth %d] Enter partition(start=%p [idx %td], end=%p [idx %td], %s)\n",
           depth, (const void *)start, start - base,
           (const void *)end, end - base, sort_type_name(sort_type));
    printf("  Pivot is *end at %p -> name=\"%.20s\", key=%d\n",
           (const void *)end, end->name, pivot_val);

    while (j < end)
    {
        int j_val = visual_get_bus_value(j, sort_type);
        printf("\n    --- Partition Step %d (while j < end: %p < %p) ---\n",
               (*step_counter)++, (const void *)j, (const void *)end);
        print_quick_memory(base, total_len, start, end, i, j, NULL, sort_type);
        printf("    Pointers: start=%p, end(pivot)=%p, i=%p (idx %td), j=%p (idx %td)\n",
               (const void *)start, (const void *)end,
               (const void *)i, i - base, (const void *)j, j - base);
        printf("    Compare: key(*j)=%d <= key(*end)=%d ? ", j_val, pivot_val);

        if (j_val <= pivot_val)
        {
            printf("YES -> swap_buses(j=%p, i=%p), then i++ (%p -> %p)\n",
                   (const void *)j, (const void *)i,
                   (const void *)i, (const void *)(i + 1));
            visual_swap_buses(j, i);
            i++;
        }
        else
        {
            printf("NO  -> no swap, i stays at %p\n", (const void *)i);
        }
        printf("    Advance scanner: j++ (%p -> %p)\n",
               (const void *)j, (const void *)(j + 1));
        j++;
    }

    printf("\n    Loop ended (j == end == %p). Final pivot swap: swap_buses(i=%p, end=%p)\n",
           (const void *)end, (const void *)i, (const void *)end);
    visual_swap_buses(i, end);
    print_quick_memory(base, total_len, start, end, NULL, NULL, i, sort_type);
    printf("  [Depth %d] partition returns p = %p (idx %td, \"%.20s\", key=%d)\n\n",
           depth, (const void *)i, i - base, i->name, visual_get_bus_value(i, sort_type));
    return i;
}

static void visual_quick_sort_rec(BusLine *base,
                                  size_t total_len,
                                  BusLine *start,
                                  BusLine *end,
                                  SortType sort_type,
                                  int depth,
                                  int *step_counter)
{
    printf("[Depth %d] Call bus_quick_sort(start=%p [idx %td], end=%p [idx %td], %s)\n",
           depth,
           (const void *)start, (start != NULL && base != NULL ? start - base : -1),
           (const void *)end, (end != NULL && base != NULL ? end - base : -1),
           sort_type_name(sort_type));

    if (start == NULL || end == NULL)
    {
        printf("[Depth %d] NULL pointer guard (start=%p, end=%p) -> return.\n\n",
               depth, (const void *)start, (const void *)end);
        return;
    }
    if (start >= end)
    {
        printf("[Depth %d] Base case (start >= end: %p >= %p) -> single/empty slice, return.\n\n",
               depth, (const void *)start, (const void *)end);
        return;
    }

    BusLine *p = visual_partition(base, total_len, start, end, sort_type, depth, step_counter);

    if (p > start)
    {
        printf("[Depth %d] p > start (%p > %p): recurse LEFT on [%p .. p-1=%p]\n",
               depth, (const void *)p, (const void *)start,
               (const void *)start, (const void *)(p - 1));
        visual_quick_sort_rec(base, total_len, start, p - 1, sort_type, depth + 1, step_counter);
    }
    else
    {
        printf("[Depth %d] p > start is FALSE (p == start == %p): skip empty left slice.\n",
               depth, (const void *)p);
    }

    if (p < end)
    {
        printf("[Depth %d] p < end (%p < %p): recurse RIGHT on [p+1=%p .. %p]\n",
               depth, (const void *)p, (const void *)end,
               (const void *)(p + 1), (const void *)end);
        visual_quick_sort_rec(base, total_len, p + 1, end, sort_type, depth + 1, step_counter);
    }
    else
    {
        printf("[Depth %d] p < end is FALSE (p == end == %p): skip empty right slice.\n",
               depth, (const void *)p);
    }
}

static void visual_quick_sort(BusLine *base,
                              size_t total_len,
                              BusLine *start,
                              BusLine *end,
                              SortType sort_type)
{
    printf("======================================================================\n");
    printf("QUICK SORT POINTER & MEMORY VISUALIZATION (by %s)\n", sort_type_name(sort_type));
    printf("======================================================================\n");
    printf("Initial array (%zu BusLine structs, sizeof(BusLine) = %zu bytes = 0x%zX):\n",
           total_len, sizeof(BusLine), sizeof(BusLine));
    if (total_len > 0 && start != NULL && end != NULL && start <= end)
    {
        print_quick_memory(base, total_len, start, end, NULL, NULL, NULL, sort_type);
    }
    printf("\n");

    int step_counter = 1;
    visual_quick_sort_rec(base, total_len, start, end, sort_type, 0, &step_counter);

    printf("=== Quick Sort Final Memory State (%s) ===\n", sort_type_name(sort_type));
    if (total_len > 0)
    {
        print_quick_memory(base, total_len, base, base + total_len - 1, NULL, NULL, NULL, sort_type);
    }
    printf("\n");
}

static int check_is_sorted(const BusLine *start, const BusLine *end, int use_quick, SortType st)
{
    if (!use_quick)
    {
        return is_sorted_by_name(start, end);
    }
    if (st == DISTANCE)
    {
        return is_sorted_by_distance(start, end);
    }
    if (st == DURATION)
    {
        return is_sorted_by_duration(start, end);
    }
    if (st == FREQUENCY)
    {
        return is_sorted_by_frequency(start, end);
    }
    return 0;
}

static int run_bubble_demo(void)
{
    const BusLine init[] = {
        {"dan", 12, 15, 5},
        {"alice", 7, 20, 10},
        {"charlie", 20, 23, 15},
    };
    size_t n = sizeof(init) / sizeof(init[0]);
    /* Heap-allocate with malloc/free to match main.c's dynamic memory model */
    BusLine *demo = malloc(n * sizeof(BusLine));
    BusLine *expected = malloc(n * sizeof(BusLine));
    if (demo == NULL || expected == NULL)
    {
        free(demo);
        free(expected);
        return 1;
    }
    memcpy(demo, init, sizeof(init));
    memcpy(expected, init, sizeof(init));

    visual_bubble_sort(demo, n, demo, demo + n - 1);
    bus_bubble_sort(expected, expected + n - 1);

    int matches_c = (memcmp(demo, expected, sizeof(init)) == 0);
    int sorted_ok = is_sorted_by_name(demo, demo + n - 1);
    int equal_ok = is_equal(demo, demo + n - 1, init, init + n - 1);
    printf("[Verification] Matches original bus_bubble_sort byte-for-byte: %s | is_sorted_by_name: %s | is_equal: %s\n\n",
           matches_c ? "YES" : "NO", sorted_ok ? "YES" : "NO", equal_ok ? "YES" : "NO");

    free(demo);
    free(expected);
    return (matches_c && sorted_ok && equal_ok) ? 0 : 1;
}

static int run_quick_demo(SortType sort_type)
{
    const BusLine init[] = {
        {"b1", 40, 80, 30},
        {"b2", 10, 20, 5},
        {"b3", 50, 60, 40},
        {"b4", 30, 45, 15},
    };
    size_t n = sizeof(init) / sizeof(init[0]);
    /* Heap-allocate with malloc/free to match main.c's dynamic memory model */
    BusLine *demo = malloc(n * sizeof(BusLine));
    BusLine *expected = malloc(n * sizeof(BusLine));
    if (demo == NULL || expected == NULL)
    {
        free(demo);
        free(expected);
        return 1;
    }
    memcpy(demo, init, sizeof(init));
    memcpy(expected, init, sizeof(init));

    visual_quick_sort(demo, n, demo, demo + n - 1, sort_type);
    bus_quick_sort(expected, expected + n - 1, sort_type);

    int matches_c = (memcmp(demo, expected, sizeof(init)) == 0);
    int sorted_ok = check_is_sorted(demo, demo + n - 1, 1, sort_type);
    int equal_ok = is_equal(demo, demo + n - 1, init, init + n - 1);
    printf("[Verification] Matches original bus_quick_sort byte-for-byte: %s | is_sorted: %s | is_equal: %s\n\n",
           matches_c ? "YES" : "NO", sorted_ok ? "YES" : "NO", equal_ok ? "YES" : "NO");

    free(demo);
    free(expected);
    return (matches_c && sorted_ok && equal_ok) ? 0 : 1;
}

static int verify_case(const char *label, const BusLine *init, size_t n, int use_quick, SortType st)
{
    if (init == NULL || n == 0 || n > SIZE_MAX / sizeof(BusLine))
    {
        return 0;
    }
    BusLine *vis_arr = malloc(n * sizeof(BusLine));
    BusLine *ref_arr = malloc(n * sizeof(BusLine));
    if (vis_arr == NULL || ref_arr == NULL)
    {
        free(vis_arr);
        free(ref_arr);
        return 0;
    }
    memcpy(vis_arr, init, n * sizeof(BusLine));
    memcpy(ref_arr, init, n * sizeof(BusLine));

    printf(">>> EDGE CASE: %s (%s) <<<\n", label, use_quick ? sort_type_name(st) : "BUBBLE_NAME");
    if (use_quick)
    {
        visual_quick_sort(vis_arr, n, vis_arr, vis_arr + n - 1, st);
        bus_quick_sort(ref_arr, ref_arr + n - 1, st);
    }
    else
    {
        visual_bubble_sort(vis_arr, n, vis_arr, vis_arr + n - 1);
        bus_bubble_sort(ref_arr, ref_arr + n - 1);
    }

    int matches = (memcmp(vis_arr, ref_arr, n * sizeof(BusLine)) == 0);
    int sorted_ok = check_is_sorted(vis_arr, vis_arr + n - 1, use_quick, st);
    int equal_ok = is_equal(vis_arr, vis_arr + n - 1, init, init + n - 1);
    printf("[Edge Verification: %s] byte-for-byte: %s | is_sorted: %s | is_equal: %s\n\n",
           label, matches ? "YES" : "NO", sorted_ok ? "YES" : "NO", equal_ok ? "YES" : "NO");

    free(vis_arr);
    free(ref_arr);
    return matches && sorted_ok && equal_ok;
}

static int run_edge_cases(void)
{
    int all_ok = 1;
    BusLine guard_sample[2] = {{"b2", 20, 30, 5}, {"a1", 10, 20, 5}};

    /* 1. NULL and reversed-bounds guards */
    printf(">>> EDGE CASE: NULL and reversed-bounds pointer guards <<<\n");
    visual_bubble_sort(guard_sample, 2, NULL, guard_sample + 1);
    visual_bubble_sort(guard_sample, 2, guard_sample + 1, guard_sample);
    visual_quick_sort(guard_sample, 2, NULL, guard_sample + 1, DISTANCE);
    visual_quick_sort(guard_sample, 2, guard_sample + 1, guard_sample, DISTANCE);
    if (strcmp(guard_sample[0].name, "b2") != 0 || guard_sample[0].distance != 20)
    {
        all_ok = 0;
    }

    /* 2. Single-element array (start == end) */
    BusLine single[1] = {{"solo", 42, 30, 10}};
    all_ok = all_ok && verify_case("single_element_bubble", single, 1, 0, DISTANCE);
    all_ok = all_ok && verify_case("single_element_quick", single, 1, 1, DISTANCE);

    /* 3. Already-sorted array */
    BusLine sorted_in[4] = {
        {"a1", 10, 20, 5},
        {"b2", 20, 30, 10},
        {"c3", 30, 40, 15},
        {"d4", 40, 50, 20},
    };
    all_ok = all_ok && verify_case("already_sorted_bubble", sorted_in, 4, 0, DISTANCE);
    all_ok = all_ok && verify_case("already_sorted_quick", sorted_in, 4, 1, DISTANCE);

    /* 4. Reverse-sorted array */
    BusLine reverse_in[4] = {
        {"d4", 40, 50, 20},
        {"c3", 30, 40, 15},
        {"b2", 20, 30, 10},
        {"a1", 10, 20, 5},
    };
    all_ok = all_ok && verify_case("reverse_sorted_bubble", reverse_in, 4, 0, DISTANCE);
    all_ok = all_ok && verify_case("reverse_sorted_quick", reverse_in, 4, 1, DISTANCE);

    /* 5. Duplicate keys with distinct secondary fields (across DISTANCE, DURATION, FREQUENCY) */
    BusLine dup_in[5] = {
        {"x1", 20, 30, 10},
        {"a1", 10, 20, 5},
        {"x2", 20, 30, 10},
        {"z9", 30, 40, 20},
        {"x3", 20, 25, 10},
    };
    all_ok = all_ok && verify_case("duplicate_keys_bubble", dup_in, 5, 0, DISTANCE);
    all_ok = all_ok && verify_case("duplicate_keys_quick_dist", dup_in, 5, 1, DISTANCE);
    all_ok = all_ok && verify_case("duplicate_keys_quick_dur", dup_in, 5, 1, DURATION);
    all_ok = all_ok && verify_case("duplicate_keys_quick_freq", dup_in, 5, 1, FREQUENCY);

    printf("=== EDGE CASE SUITE SUMMARY: %s ===\n", all_ok ? "ALL PASSED" : "FAILED");
    return all_ok ? 0 : 1;
}

int main(int argc, char *argv[])
{
    if (argc == 1)
    {
        int rc1 = run_bubble_demo();
        int rc2 = run_quick_demo(DISTANCE);
        return (rc1 == 0 && rc2 == 0) ? 0 : 1;
    }

    if (argc != 2)
    {
        printf("Usage: %s [bubble | quick_distance | quick_duration | quick_frequency | edge_cases]\n",
               argv[0]);
        return 1;
    }

    if (strcmp(argv[1], "bubble") == 0)
    {
        return run_bubble_demo();
    }
    if (strcmp(argv[1], "quick_distance") == 0)
    {
        return run_quick_demo(DISTANCE);
    }
    if (strcmp(argv[1], "quick_duration") == 0)
    {
        return run_quick_demo(DURATION);
    }
    if (strcmp(argv[1], "quick_frequency") == 0)
    {
        return run_quick_demo(FREQUENCY);
    }
    if (strcmp(argv[1], "edge_cases") == 0)
    {
        return run_edge_cases();
    }

    printf("Usage: %s [bubble | quick_distance | quick_duration | quick_frequency | edge_cases]\n",
           argv[0]);
    return 1;
}
