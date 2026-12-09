#include "sort_bus_lines.h"
#include <stdio.h>


//swap location of two bus structs using pointers to busline types
void swap_buses(BusLine *bus_1, BusLine *bus_2) {
    BusLine temp_bus = *bus_1;
    *bus_1 = *bus_2;
    *bus_2 = temp_bus;
}

//initalize bubble sort to sort by bus name
void bus_bubble_sort(BusLine *start, BusLine *end) {
    if (start == NULL || end == NULL || start >= end) {
        return;
    }
    BusLine *current_end = end;
    while (current_end > start) {
        for (BusLine *i = start; i<current_end; i++) {
            const int compare = strcmp(i->name, (i+1)->name);
            if (compare >0) {
                swap_buses(i,i+1);
            }
        }
        current_end --;
    }
}

//retrives the type of sort wanted
int get_bus_value(const BusLine *bus, SortType sort_type)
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

// partition function in quick sort
BusLine *partition (BusLine *start, BusLine *end, SortType sort_type) {
    BusLine *i = start;
    BusLine *j = start;
    while (j<end) {
        if (get_bus_value(j,sort_type) <= get_bus_value(end,sort_type)) {
            swap_buses(j,i);
            i++;
        }
        j++;
    }
    swap_buses(i,end);
    return i;
}

void bus_quick_sort(BusLine *start, BusLine *end, SortType sort_type) {
    if (start == NULL || end == NULL || start >= end) {
        return;
    }
    BusLine *p = partition(start,end,sort_type);
    if (p>start) {
        bus_quick_sort(start,p-1,sort_type);
    }
    if (p<end) {
        bus_quick_sort(p+1,end,sort_type);
    }

}