#ifndef EX2_REPO_SORTBUSLINES_H
#define EX2_REPO_SORTBUSLINES_H
#include <string.h>
#define NAME_LEN 21

typedef struct BusLine
{
    char name[NAME_LEN];
    int distance, duration, frequency;
} BusLine;

typedef enum SortType
{
    DISTANCE,
    DURATION,
    FREQUENCY
} SortType;

void bus_bubble_sort (BusLine *start, BusLine *end);

void bus_quick_sort (BusLine *start, BusLine *end, SortType sort_type);

BusLine *partition (BusLine *start, BusLine *end, SortType sort_type);
#endif //EX2_REPO_SORTBUSLINES_H
