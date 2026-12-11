function(add suffix)
    add_local_service("${suffix}" XHookTest XHookTest.cpp)
endfunction(add)

conditional_add()

add_local_test(XHttp XHttp-test.cpp)
