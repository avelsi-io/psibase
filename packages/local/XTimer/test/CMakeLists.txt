function(add suffix)
    add_local_service("${suffix}" XTimerTest XTimerTest.cpp)
endfunction(add)

conditional_add()

add_local_test(XTimer XTimer-test.cpp)
