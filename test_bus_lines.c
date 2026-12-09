#include "test_bus_lines.h"
#include <stdio.h>
#include <string.h>

int is_sorted_by_distance (const BusLine *start, const BusLine *end) {
    if (start == NULL || end == NULL)
    {
        return 0;
    }
    while (start <end) {
        if (start->distance > (start+1)->distance) {
            return 0;
        }
        start++;
    }
    return 1;
}

int is_sorted_by_duration (const BusLine *start, const BusLine *end) {
    if (start == NULL || end == NULL)
    {
        return 0;
    }
    while (start <end) {
        if (start->duration > (start+1)->duration) {
            return 0;
        }
        start++;
    }
    return 1;
}


int is_sorted_by_frequency (const BusLine *start, const BusLine *end) {
    if (start == NULL || end == NULL)
    {
        return 0;
    }
    while (start <end) {
        if (start->frequency > (start+1)->frequency) {
            return 0;
        }
        start++;
    }
    return 1;

}

int is_sorted_by_name (const BusLine *start, const BusLine *end) {
    if (start == NULL || end == NULL)
    {
        return 0;
    }
    while (start <end) {
        if (strcmp(start->name,(start+1)->name) >0) {
            return 0;
        }
        start++;
    }
    return 1;

}


int is_equal (const BusLine *start_sorted,
              const BusLine *end_sorted,
              const BusLine *start_original,
              const BusLine *end_original) {
    if (start_sorted == NULL || end_sorted == NULL
        || start_original == NULL || end_original == NULL) {
        return 0;
    }
    if ((end_sorted - start_sorted) != (end_original - start_original)) {
        return 0;
    }
    while (start_sorted <= end_sorted) {
        int found_match = 0;
        const BusLine *og_loop_start = start_original;
        while (og_loop_start <= end_original) {
            if (strcmp(og_loop_start->name, start_sorted->name) == 0) {
                found_match = 1;
                break;
            }
            og_loop_start++;
        }
        if (found_match == 0) {
            return 0;
        }
        start_sorted++;
    }
    return 1;
}