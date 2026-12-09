#include "sort_bus_lines.h"
#include "test_bus_lines.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ERR_MEG_ARG "Usage: Invalid argument\n"
#define BUS_DATA 62
#define MAX_NAME_LEN 20
#define MIN_DIST 0
#define MAX_DIST 1000
#define MIN_DUR 10
#define MAX_DUR 100
#define MIN_FREQ 1
#define MAX_FREQ 50
#define NUM_ARGS 2
#define NUM_FIELDS 4

int check_if_args_ok(int argc, char *argv[]) {
    if (argc != NUM_ARGS)
    {
        return 0;
    }
    if (strcmp(argv[1],"test") != 0 &&
        strcmp(argv[1], "duration" ) != 0 &&
        strcmp(argv[1], "distance" ) != 0 &&
        strcmp(argv[1],"frequency") != 0 &&
        strcmp(argv[1],"name") != 0)
    {
        return 0;
    }
    return 1;
}

int get_num_lines() {
    int num_lines = 0;
    char buffer[BUS_DATA];
    int ok_input = 0;
    while (!ok_input)
    {
        printf("Enter number of lines. Then enter\n");
        if(fgets(buffer, BUS_DATA, stdin) != NULL) {
            if (sscanf(buffer,"%d", &num_lines) != 1||num_lines<=0){
                printf("Error: Number of lines must be a positive integer\n");
            } else {
                ok_input = 1;
            }
        }
    }
    return num_lines;
}
int enter_bus_info(char *buffer, BusLine *bus) {
    char line_name[BUS_DATA];
    int distance = 0, dur = 0, freqency = 0;
    if (sscanf(buffer,"%[^,],%d,%d,%d",
        line_name,&distance,&dur,&freqency)==NUM_FIELDS){
        int is_name_ok = 1;
        if (strlen(line_name)==0 ||strlen(line_name) >MAX_NAME_LEN) {
            is_name_ok = 0;
        }else{
            int i= 0;
            while (line_name[i] != '\0') {
                char letter = line_name[i];
                if (!((letter>= 'a' && letter <='z')||
                    (letter >= '0' && letter <= '9'))) {
                    is_name_ok= 0;
                    break;
                }
                i++;
            }
        }
        if (is_name_ok ==0)
        {
            printf("Error: name only digits and small chars\n");
            return 0;
        }else if (distance< MIN_DIST|| distance > MAX_DIST) {
            printf("Error: distance only int allowed 0 to 1000\n");
            return 0;
        }else if (dur< MIN_DUR ||dur > MAX_DUR) {
            printf("Error: duration only int allowed 10 to 100\n");
            return 0;
        }else if(freqency < MIN_FREQ || freqency > MAX_FREQ) {
            printf("Error: frequency only int allowed 1 to 50\n");
            return 0;
        }else {
            strcpy(bus->name,line_name);
            bus->distance= distance;
            bus->duration=dur;
            bus->frequency=freqency;
            return 1;
        }
    }else {
        printf("Error: invalid input format\n");
        return 0;
    }
}
void test_first_4(BusLine *buses, BusLine *copy_of_the_buses,
                  int num_lines, int memory_size_needed) {
    BusLine *buses_end = buses+num_lines - 1;
    BusLine *copy_end = copy_of_the_buses+num_lines - 1;
    memcpy(copy_of_the_buses, buses,memory_size_needed);
    bus_quick_sort(copy_of_the_buses,copy_end, DISTANCE);
    if (is_sorted_by_distance(copy_of_the_buses,copy_end) !=0) {
        printf("TEST 1 PASSED: sorted by dist\n");
    } else {
        printf("TEST 1 FAILED: not sorted by dist\n");
    }
    if (is_equal(copy_of_the_buses, copy_end, buses, buses_end) != 0) {
        printf("TEST 2 PASSED: equal after dist sort\n");
    } else {
        printf("TEST 2 FAILED: not equal after dist sort\n");
    }
    memcpy(copy_of_the_buses, buses,memory_size_needed);
    bus_quick_sort(copy_of_the_buses,copy_end, DURATION);
    if (is_sorted_by_duration(copy_of_the_buses, copy_end) != 0) {
        printf("TEST 3 PASSED: yes sorted by duration\n");
    } else {
        printf("TEST 3 FAILED: not sorted by duration\n");
    }
    if (is_equal(copy_of_the_buses, copy_end,buses, buses_end) != 0) {
        printf("TEST 4 PASSED: yes equal after duration sort\n");
    } else {
        printf("TEST 4 FAILED: not equal after duration sort\n");
    }
}

void tests_last_4(BusLine *buses, BusLine *copy_of_the_buses,
                  int num_lines, int memory_size_needed) {
    BusLine *buses_end = buses+ num_lines - 1;
    BusLine *copy_end = copy_of_the_buses +num_lines - 1;
    memcpy(copy_of_the_buses, buses, memory_size_needed);
    bus_quick_sort(copy_of_the_buses,copy_end, FREQUENCY);
    if (is_sorted_by_frequency(copy_of_the_buses,copy_end) != 0) {
        printf("TEST 5 PASSED: sorted by frequency\n");
    } else {
        printf("TEST 5 FAILED: not sorted by frequency\n");
    }
    if (is_equal(copy_of_the_buses, copy_end,buses, buses_end) != 0) {
        printf("TEST 6 PASSED: equal after frequency sort\n");
    } else {
        printf("TEST 6 FAILED: not equal after frequency sort\n");
    }
    memcpy(copy_of_the_buses, buses,memory_size_needed);
    bus_bubble_sort(copy_of_the_buses,copy_end);
    if (is_sorted_by_name(copy_of_the_buses, copy_end) != 0) {
        printf("TEST 7 PASSED: yes sorted by name\n");
    } else {
        printf("TEST 7 FAILED: not sorted by name\n");
    }
    if (is_equal(copy_of_the_buses, copy_end,buses,buses_end) != 0) {
        printf("TEST 8 PASSED: yes equal after name sort\n");
    } else {
        printf("TEST 8 FAILED: not equal after name sort\n");
    }
}

int tests(BusLine *buses, int num_lines) {
    int memory_size_needed= sizeof(BusLine)*num_lines;
    BusLine *copy_of_the_buses= malloc(memory_size_needed);
    if (copy_of_the_buses== NULL) {
        return 0;
    }
    test_first_4(buses,copy_of_the_buses,num_lines,memory_size_needed);
    tests_last_4(buses,copy_of_the_buses,num_lines,memory_size_needed);
    free(copy_of_the_buses);
    return 1;
}

void sort_and_print(BusLine *buses,int num_lines, char *task) {
    if (strcmp(task,"distance")== 0) {
        bus_quick_sort(buses,buses+num_lines-1, DISTANCE);
    }else if (strcmp(task, "frequency")== 0) {
        bus_quick_sort(buses,buses +num_lines-1, FREQUENCY);
    }else if (strcmp(task, "name")== 0) {
        bus_bubble_sort(buses, buses+ num_lines-1);
    } else if (strcmp(task, "duration")== 0) {
        bus_quick_sort(buses,buses+num_lines - 1,DURATION);
    }
    for (int j = 0; j < num_lines; j++) {
        printf("%s,%d,%d,%d\n",buses[j].name,buses[j].distance,
            buses[j].duration, buses[j].frequency);
    }
}
int main(int argc, char *argv[]) {
    if (!check_if_args_ok(argc, argv)) {
        fprintf(stdout, ERR_MEG_ARG);
        return EXIT_FAILURE;
    }
    int num_lines= get_num_lines();
    BusLine *buses= malloc(sizeof(BusLine) * num_lines);
    if (buses== NULL) {
        return EXIT_FAILURE;
    }
    int busses_counted= 0;
    char buffer[BUS_DATA];
    while (busses_counted < num_lines) {
        printf("Enter line info. Then enter\n");
        if (fgets(buffer,BUS_DATA, stdin) != NULL) {
            if (enter_bus_info(buffer,&buses[busses_counted])) {
                busses_counted++;
            }
        }
    }
    if (strcmp(argv[1],"test") ==0) {
        if (!tests(buses, num_lines)) {
            free(buses);
            return EXIT_FAILURE;
        }
    }else {
        sort_and_print(buses,num_lines,argv[1]);
    }
    free(buses);
    return EXIT_SUCCESS;
}