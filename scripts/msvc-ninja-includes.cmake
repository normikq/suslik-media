# Ninja with UTF-8 build files expects the exact bytes printed by cl /showIncludes.
# Some CMake versions decode the localized MSVC prefix using the OEM code page.
if(MSVC AND CMAKE_GENERATOR STREQUAL "Ninja")
    execute_process(COMMAND "${CMAKE_MAKE_PROGRAM}" -t wincodepage
                    OUTPUT_VARIABLE encoding ERROR_QUIET)
    if(encoding MATCHES "UTF-8")
        set(probe "${CMAKE_BINARY_DIR}/CMakeFiles/IncludeProbe")
        file(MAKE_DIRECTORY "${probe}")
        file(WRITE "${probe}/header.h" "")
        file(WRITE "${probe}/source.cpp" "#include \"header.h\"\n")
        execute_process(COMMAND "${CMAKE_CXX_COMPILER}" /nologo /showIncludes /c source.cpp
                        WORKING_DIRECTORY "${probe}" OUTPUT_VARIABLE includes
                        ENCODING UTF-8 COMMAND_ERROR_IS_FATAL ANY)
        if(includes MATCHES "([^\r\n]+: +)[A-Za-z]:[^\r\n]*header[.]h")
            set(CMAKE_CL_SHOWINCLUDES_PREFIX "${CMAKE_MATCH_1}")
        endif()
    endif()
endif()
