# CMake toolchain file for cross-compiling openocd to Windows x86_64
# with mingw-w64. Usage:
#   cmake -DCMAKE_TOOLCHAIN_FILE=cmake/mingw-w64-toolchain.cmake ..
#
# MINGW_PREFIX points at the dependency install prefix (libusb, hidapi,
# libftdi, ...); it is added to the pkg-config and library search paths.

set(CMAKE_SYSTEM_NAME Windows)
set(CMAKE_SYSTEM_PROCESSOR x86_64)

set(TARGET x86_64-w64-mingw32 CACHE STRING "mingw-w64 target triplet")
set(CMAKE_C_COMPILER ${TARGET}-gcc)
set(CMAKE_CXX_COMPILER ${TARGET}-g++)
set(CMAKE_RC_COMPILER ${TARGET}-windres)
set(CMAKE_AR ${TARGET}-ar)
set(CMAKE_RANLIB ${TARGET}-ranlib)
set(CMAKE_STRIP ${TARGET}-strip)

set(MINGW_PREFIX "/opt/openocd-win64" CACHE PATH "mingw dependency prefix")

set(CMAKE_FIND_ROOT_PATH /usr/${TARGET} ${MINGW_PREFIX})
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

# pkg-config must resolve the cross-compiled dependencies, not the host ones
set(ENV{PKG_CONFIG_LIBDIR} "${MINGW_PREFIX}/lib/pkgconfig")
set(ENV{PKG_CONFIG_PATH} "${MINGW_PREFIX}/lib/pkgconfig")
set(PKG_CONFIG_USE_CMAKE_PREFIX_PATH FALSE)

# static link so the package is portable
set(CMAKE_EXE_LINKER_FLAGS "-static -static-libgcc -L${MINGW_PREFIX}/lib" CACHE STRING "linker flags")
set(CMAKE_C_FLAGS "-I${MINGW_PREFIX}/include -I${MINGW_PREFIX}/include/libusb-1.0" CACHE STRING "c flags")
