cmake_minimum_required(VERSION 3.20)
project(p4x LANGUAGES CXX)

foreach(input P4API_DIR OPENSSL_DIR RIP4_OUTPUT_DIR)
  if(NOT DEFINED ${input})
    message(FATAL_ERROR "Missing ${input}; use vp run native:build")
  endif()
endforeach()
if(APPLE AND NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  message(FATAL_ERROR "Missing CMAKE_OSX_DEPLOYMENT_TARGET; use vp run native:build")
endif()

# Warnings are errors only when asked (RIP4_WERROR=1 in vp run native:build), so a
# newer compiler cannot break a release build over a new warning.
option(RIP4_WERROR "Treat compiler warnings as errors" OFF)

find_package(Threads REQUIRED)
add_library(p4x SHARED p4x.cc)
target_compile_features(p4x PRIVATE cxx_std_17)
target_include_directories(p4x SYSTEM PRIVATE "${P4API_DIR}/include/p4")
set_target_properties(p4x PROPERTIES
  PREFIX "lib"
  CXX_VISIBILITY_PRESET hidden
  LIBRARY_OUTPUT_DIRECTORY "${RIP4_OUTPUT_DIR}"
  RUNTIME_OUTPUT_DIRECTORY "${RIP4_OUTPUT_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${RIP4_OUTPUT_DIR}"
  ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

if(MSVC)
  # Perforce's VS2022 static SDK and OpenSSL VC Configure both use /MT.
  set_property(TARGET p4x PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded")
  # OS_NT selects the Windows branches of the P4API headers (P4MT, for one).
  target_compile_definitions(p4x PRIVATE OS_NT _CRT_SECURE_NO_WARNINGS)
  target_compile_options(p4x PRIVATE /W4 /external:W0 /guard:cf /GS $<$<BOOL:${RIP4_WERROR}>:/WX>)
  target_link_options(p4x PRIVATE /GUARD:CF /DYNAMICBASE /NXCOMPAT /OPT:REF /OPT:ICF)
  target_link_libraries(p4x PRIVATE
    "${P4API_DIR}/lib/libp4api.lib"
    "${OPENSSL_DIR}/libssl.lib" "${OPENSSL_DIR}/libcrypto.lib"
    ws2_32 crypt32 advapi32 user32 shell32 iphlpapi bcrypt secur32 version
  )
else()
  target_compile_options(p4x PRIVATE
    -Wall -Wextra $<$<BOOL:${RIP4_WERROR}>:-Werror>
    -fstack-protector-strong -ffunction-sections -fdata-sections
  )
  # _FORTIFY_SOURCE needs optimisation, which Release provides. Undefine first, since
  # some distribution compilers predefine it at another level.
  target_compile_options(p4x PRIVATE
    $<$<NOT:$<CONFIG:Debug>>:-U_FORTIFY_SOURCE> $<$<NOT:$<CONFIG:Debug>>:-D_FORTIFY_SOURCE=2>
  )
  target_link_libraries(p4x PRIVATE
    "${P4API_DIR}/lib/libp4api.a"
    "${OPENSSL_DIR}/libssl.a" "${OPENSSL_DIR}/libcrypto.a"
    Threads::Threads ${CMAKE_DL_LIBS}
  )
  if(APPLE)
    target_link_libraries(p4x PRIVATE
      "-framework CoreFoundation" "-framework Security"
      "-framework Foundation" "-framework ApplicationServices"
    )
    target_link_options(p4x PRIVATE
      "LINKER:-exported_symbols_list,${CMAKE_CURRENT_SOURCE_DIR}/exports.txt"
      "LINKER:-dead_strip"
    )
  else()
    target_link_options(p4x PRIVATE
      "LINKER:--exclude-libs,ALL" "LINKER:--no-undefined" "LINKER:--gc-sections"
      "LINKER:-z,relro" "LINKER:-z,now" "LINKER:-z,noexecstack"
    )
  endif()
endif()
