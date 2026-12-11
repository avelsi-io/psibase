function(add suffix)
    add_local_service("${suffix}" XHttp src/XHttp.cpp)
endfunction(add)

conditional_add()

add_subdirectory(test)

install(DIRECTORY include/ TYPE INCLUDE FILES_MATCHING PATTERN "*.hpp")
