function(add suffix)
    add_local_service("${suffix}" XTimer src/XTimer.cpp)
endfunction(add)

conditional_add()

add_subdirectory(test)

install(DIRECTORY include/ TYPE INCLUDE FILES_MATCHING PATTERN "*.hpp")
