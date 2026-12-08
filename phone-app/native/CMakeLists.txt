cmake_minimum_required(VERSION 3.22.1)
project(astra_edge_jni LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

set(ASTRA_LLAMA_CPP_DIR "" CACHE PATH "Optional path to local llama.cpp checkout for native GGUF inference")
set(ASTRA_LITERT_DIR "" CACHE PATH "Optional path to local LiteRT-LM SDK directory for Gemma 4 E2B/E4B inference")

add_library(astra_edge_jni SHARED
    astra_edge_jni.cpp
)

target_compile_definitions(astra_edge_jni PRIVATE ASTRA_PAGE_SIZE_16K=1)
target_compile_options(astra_edge_jni PRIVATE -Wall -Wextra -Werror -fvisibility=hidden)

# Android 15/16 mandatory 16 KB ELF LOAD segment alignment (PT_LOAD Align >= 0x4000).
target_link_options(astra_edge_jni PRIVATE
    "-Wl,-z,max-page-size=16384"
    "-Wl,-z,common-page-size=16384"
)

if(ASTRA_LLAMA_CPP_DIR AND EXISTS "${ASTRA_LLAMA_CPP_DIR}/CMakeLists.txt")
    set(LLAMA_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    set(LLAMA_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
    set(LLAMA_BUILD_SERVER OFF CACHE BOOL "" FORCE)
    add_subdirectory("${ASTRA_LLAMA_CPP_DIR}" "${CMAKE_BINARY_DIR}/llama_cpp" EXCLUDE_FROM_ALL)
    target_compile_definitions(astra_edge_jni PRIVATE ASTRA_WITH_LLAMA_CPP=1)
    target_link_libraries(astra_edge_jni PRIVATE llama)
endif()

if(ASTRA_LITERT_DIR AND EXISTS "${ASTRA_LITERT_DIR}/include")
    target_include_directories(astra_edge_jni PRIVATE "${ASTRA_LITERT_DIR}/include")
    target_compile_definitions(astra_edge_jni PRIVATE ASTRA_WITH_LITERT=1)
endif()

if(ANDROID)
    find_library(log-lib log)
    target_link_libraries(astra_edge_jni PRIVATE ${log-lib})
endif()
