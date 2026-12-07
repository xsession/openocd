# SPDX-License-Identifier: GPL-2.0-or-later
cmake_minimum_required(VERSION 3.16)

project(openocd VERSION 0.12.0 LANGUAGES C)
set(VERSION_SUFFIX "+dev")

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

include(CheckIncludeFile)
include(CheckFunctionExists)
include(CheckSymbolExists)
include(CheckTypeSize)
include(GNUInstallDirs)

find_package(Python3 REQUIRED COMPONENTS Interpreter)
find_package(PkgConfig REQUIRED)

# ---------------------------------------------------------------------------
# Options (adapter drivers); defaults mirror the reference configuration
# ---------------------------------------------------------------------------
option(OPENOCD_ENABLE_FTDI "MPSSE mode of FTDI based devices" ON)
option(OPENOCD_ENABLE_JTAG_DRIVERS "Build the standard adapter driver set" ON)
option(OPENOCD_ENABLE_CAPSTONE "Capstone disassembly framework" OFF)

# ---------------------------------------------------------------------------
# Dependencies
# ---------------------------------------------------------------------------
pkg_check_modules(LIBUSB1 REQUIRED libusb-1.0)
if(WIN32)
    pkg_check_modules(HIDAPI REQUIRED hidapi)
else()
    pkg_check_modules(HIDAPI REQUIRED hidapi-hidraw)
endif()
pkg_check_modules(LIBFTDI1 REQUIRED libftdi1)
pkg_check_modules(ZLIB zlib)

# ---------------------------------------------------------------------------
# Platform variables
# ---------------------------------------------------------------------------
if(WIN32)
    set(IS_WIN32 1)
    if(MINGW)
        set(IS_MINGW 1)
    endif()
    if(CYGWIN)
        set(IS_CYGWIN 1)
    endif()
else()
    set(IS_WIN32 0)
    set(IS_MINGW 0)
    set(IS_CYGWIN 0)
endif()
if(APPLE)
    set(IS_DARWIN 1)
else()
    set(IS_DARWIN 0)
endif()

# ---------------------------------------------------------------------------
# Feature checks for openocd config.h
# ---------------------------------------------------------------------------
foreach(h arpa/inet.h dlfcn.h elf.h fcntl.h inttypes.h linux/pci.h linux/spi/spidev.h
          netdb.h netinet/in.h netinet/tcp.h poll.h stdbool.h stdint.h stdio.h stdlib.h
          strings.h string.h sys/ioctl.h sys/io.h sys/mman.h sys/param.h sys/select.h
          sys/socket.h sys/stat.h sys/sysctl.h sys/time.h sys/types.h unistd.h)
    string(TOUPPER "HAVE_${h}" var)
    string(REGEX REPLACE "[/.]" "_" var "${var}")
    check_include_file("${h}" "${var}")
endforeach()

foreach(fn clock_gettime mallinfo mallinfo2 realpath strndup strnlen usleep)
    string(TOUPPER "HAVE_${fn}" var)
    check_function_exists("${fn}" "${var}")
endforeach()

check_type_size("long long int" LONG_LONG_INT)
check_type_size("unsigned long long int" UNSIGNED_LONG_LONG_INT)
check_type_size("_Bool" BBOOL)
if(HAVE_LONG_LONG_INT)
    set(HAVE_LONG_LONG_INT 1)
endif()
if(HAVE_UNSIGNED_LONG_LONG_INT)
    set(HAVE_UNSIGNED_LONG_LONG_INT 1)
endif()
if(HAVE_BBOOL)
    set(HAVE__BOOL 1)
endif()
set(CMAKE_EXTRA_INCLUDE_FILES elf.h)
check_type_size("Elf64_Ehdr" ELF64 LANGUAGE C)
set(CMAKE_EXTRA_INCLUDE_FILES)

set(HAVE_LIBUSB1 1)
set(CMAKE_REQUIRED_LIBRARIES ${LIBUSB1_LIBRARIES})
check_symbol_exists(libusb_get_port_numbers "libusb-1.0/libusb.h" HAVE_LIBUSB_GET_PORT_NUMBERS)
set(CMAKE_REQUIRED_LIBRARIES)
set(CMAKE_REQUIRED_INCLUDES ${LIBFTDI1_INCLUDE_DIRS})
set(CMAKE_REQUIRED_LIBRARIES ${LIBFTDI1_LIBRARIES})
check_symbol_exists(ftdi_tcioflush "ftdi.h" HAVE_LIBFTDI_TCIOFLUSH)
set(CMAKE_REQUIRED_INCLUDES)
set(CMAKE_REQUIRED_LIBRARIES)
if(ZLIB_FOUND)
    set(HAVE_ZLIB 1)
endif()

# Adapter driver BUILD_* selection (1 = built in). Mirrors the reference
# configuration: everything portable is on, platform-specific bitbangs off.
set(BUILD_AM335XGPIO 0)
set(BUILD_AMTJTAGACCEL 0)
set(BUILD_AT91RM9200 0)
set(BUILD_BCM2835GPIO 0)
set(BUILD_EP93XX 0)
set(BUILD_GW16012 0)
set(BUILD_IMX_GPIO 0)
set(BUILD_LINUXGPIOD 0)
set(BUILD_PARPORT 0)
set(PARPORT_USE_GIVEIO 0)
set(PARPORT_USE_PPDEV 1)
set(USE_GCOV 0)
foreach(drv ANGIE ARMJTAGEW BUS_PIRATE CH347 CKLINK CMSIS_DAP_HID CMSIS_DAP_TCP
            CMSIS_DAP_USB DMEM DUMMY ESP_USB_JTAG FT232R FTDI FTDI_CJTAG HLADAPTER
            HLADAPTER_ICDI HLADAPTER_NULINK HLADAPTER_STLINK JLINK JTAG_DPI JTAG_VPI
            KITPROG LINUXSPIDEV OPENDOUS OPENJTAG OSBDM PRESTO REMOTE_BITBANG RLINK
            RSHIM SYSFSGPIO ULINK USBPROG USB_BLASTER USB_BLASTER_2 VDEBUG VSLLINK
            XDS110 XLNX_XVC XVC)
    set(BUILD_${drv} 1)
endforeach()
if(WIN32)
    set(BUILD_BUS_PIRATE 0)
    set(BUILD_DMEM 0)
    set(BUILD_LINUXSPIDEV 0)
    set(BUILD_SYSFSGPIO 0)
    set(BUILD_RSHIM 0)
    set(BUILD_XLNX_XVC 0)
endif()

configure_file(cmake/config.h.in config.h)

# ---------------------------------------------------------------------------
# jimtcl static library
# ---------------------------------------------------------------------------
set(JIMTCL_DIR ${CMAKE_CURRENT_SOURCE_DIR}/externals/jimtcl)
set(JIMTCL_GEN ${CMAKE_CURRENT_BINARY_DIR}/jimtcl-gen)
file(MAKE_DIRECTORY ${JIMTCL_GEN})

# Feature checks for jimautoconf.h
foreach(h arpa/inet.h crt_externs.h dirent.h dlfcn.h execinfo.h fcntl.h math.h netdb.h
          netinet/in.h pty.h stdlib.h strings.h sys/socket.h sys/stat.h sys/sysinfo.h
          sys/time.h sys/types.h sys/un.h termios.h time.h unistd.h util.h)
    string(TOUPPER "HAVE_${h}" var)
    string(REGEX REPLACE "[/.]" "_" var "${var}")
    check_include_file("${h}" "${var}")
endforeach()
if(WIN32)
    set(CMAKE_REQUIRED_LIBRARIES ws2_32)
endif()
foreach(fn backtrace dlopen dup execvpe fork fstat fsync getaddrinfo geteuid gmtime
           inet_ntop isascii isatty link localtime lstat mkstemp opendir pipe posix_openpt
           readlink realpath regcomp select shutdown sigaction sleep socket socketpair
           strptime symlink sysinfo syslog system ualarm umask usleep utimes vfork
           waitpid clock_gettime)
    string(TOUPPER "HAVE_${fn}" var)
    check_function_exists("${fn}" "${var}")
endforeach()
set(CMAKE_REQUIRED_LIBRARIES)
check_symbol_exists(isinf "math.h" HAVE_DECL_ISINF)
check_symbol_exists(isnan "math.h" HAVE_DECL_ISNAN)
check_symbol_exists(S_IRWXG "sys/stat.h" HAVE_DECL_S_IRWXG)
check_symbol_exists(S_IRWXO "sys/stat.h" HAVE_DECL_S_IRWXO)
check_symbol_exists(S_IXUSR "sys/stat.h" HAVE_DECL_S_IXUSR)
check_symbol_exists(restrict "stdio.h" HAVE_RESTRICT)
check_symbol_exists(_NSGetEnviron "crt_externs.h" HAVE__NSGETENVIRON)

# struct/stat member probes
include(CheckStructHasMember)
check_struct_has_member("struct stat" st_mtim "sys/stat.h" HAVE_STRUCT_STAT_ST_MTIM)
check_struct_has_member("struct stat" st_mtimespec "sys/stat.h" HAVE_STRUCT_STAT_ST_MTIMESPEC)
check_struct_has_member("struct sysinfo" uptime "sys/sysinfo.h" HAVE_STRUCT_SYSINFO_UPTIME)
include(CheckCSourceCompiles)
check_c_source_compiles("#include <sys/types.h>
#include <fcntl.h>
int main(void) { struct flock fl; fl.l_type = 0; return 0; }" HAVE_STRUCT_FLOCK)
if(WIN32)
    # MinGW/MSVCRT mkdir() takes only one argument; the compile probe is
    # unreliable cross-compiling because mkdir is declared in io.h/direct.h.
    set(HAVE_MKDIR_ONE_ARG 1)
else()
    check_c_source_compiles("#include <sys/types.h>
#include <sys/stat.h>
int main(void) { return mkdir(\"/dummy\"); }" HAVE_MKDIR_ONE_ARG)
endif()
set(HAVE_LONG_LONG 1)
set(HAVE_LFS 1)

check_type_size("int" SIZEOF_INT)
check_type_size("off_t" SIZEOF_OFF_T)
check_type_size("time_t" SIZEOF_TIME_T)

if(WIN32)
    set(TCL_PLATFORM_OS "windows")
    set(TCL_PLATFORM_PATH_SEPARATOR ";")
    set(TCL_PLATFORM_PLATFORM "windows")
elseif(APPLE)
    set(TCL_PLATFORM_OS "darwin")
    set(TCL_PLATFORM_PATH_SEPARATOR ":")
    set(TCL_PLATFORM_PLATFORM "unix")
else()
    set(TCL_PLATFORM_OS "linux")
    set(TCL_PLATFORM_PATH_SEPARATOR ":")
    set(TCL_PLATFORM_PLATFORM "unix")
endif()
set(TCL_LIBRARY "${CMAKE_INSTALL_PREFIX}/${CMAKE_INSTALL_DATADIR}/jim")

configure_file(cmake/jimautoconf.h.in ${JIMTCL_GEN}/jimautoconf.h)
file(WRITE ${JIMTCL_GEN}/jim-config.h
"#ifndef _JIM_CONFIG_H
#define _JIM_CONFIG_H
#define HAVE_LONG_LONG 1
/* #undef JIM_UTF8 */
#define JIM_VERSION 83
#define SIZEOF_INT ${SIZEOF_INT}
#endif
")

# Tcl extension conversion (pure-Tcl extensions compiled into C)
set(JIM_TCL_EXTS glob jsonencode nshelper oo stdlib tclcompat tree)
set(JIM_TCL_EXT_SRCS)
foreach(ext ${JIM_TCL_EXTS})
    set(out ${JIMTCL_GEN}/_${ext}.c)
    add_custom_command(
        OUTPUT ${out}
        COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/cmake/make_c_ext.py
                ${JIMTCL_DIR}/${ext}.tcl ${out}
        DEPENDS ${JIMTCL_DIR}/${ext}.tcl ${CMAKE_CURRENT_SOURCE_DIR}/cmake/make_c_ext.py
        VERBATIM)
    list(APPEND JIM_TCL_EXT_SRCS ${out})
endforeach()

# Static extension loader, in dependency order (stdlib first, glob/tree last)
set(JIM_EXT_ORDER stdlib aio array clock eventloop exec file history interp json
                  jsonencode load namespace nshelper oo pack package posix readdir
                  regexp signal syslog tclcompat glob tree)
if(WIN32)
    list(REMOVE_ITEM JIM_EXT_ORDER posix signal syslog)
endif()
set(load_static_exts "/* autogenerated - do not edit */\n#include \"jim.h\"\n#include \"jimautoconf.h\"\nint Jim_InitStaticExtensions(Jim_Interp *interp)\n{\n")
foreach(ext ${JIM_EXT_ORDER})
    string(APPEND load_static_exts "\textern int Jim_${ext}Init(Jim_Interp *);\n")
endforeach()
foreach(ext ${JIM_EXT_ORDER})
    string(APPEND load_static_exts "\tJim_${ext}Init(interp);\n")
endforeach()
string(APPEND load_static_exts "\treturn JIM_OK;\n}\n")
file(WRITE ${JIMTCL_GEN}/_load-static-exts.c "${load_static_exts}")

if(WIN32)
    set(JIM_PLATFORM_SOURCES ${JIMTCL_DIR}/jim-win32compat.c)
else()
    set(JIM_PLATFORM_SOURCES
        ${JIMTCL_DIR}/jim-tty.c
        ${JIMTCL_DIR}/openpty.c
        ${JIMTCL_DIR}/jim-posix.c
        ${JIMTCL_DIR}/jim-signal.c
        ${JIMTCL_DIR}/jim-syslog.c
    )
endif()

add_library(jim STATIC
    ${JIMTCL_GEN}/_load-static-exts.c
    ${JIM_TCL_EXT_SRCS}
    ${JIM_PLATFORM_SOURCES}
    ${JIMTCL_DIR}/jim-subcmd.c
    ${JIMTCL_DIR}/jim-interactive.c
    ${JIMTCL_DIR}/jim-format.c
    ${JIMTCL_DIR}/jim.c
    ${JIMTCL_DIR}/utf8.c
    ${JIMTCL_DIR}/jimregexp.c
    ${JIMTCL_DIR}/jimiocompat.c
    ${JIMTCL_DIR}/jsmn/jsmn.c
    ${JIMTCL_DIR}/jim-aio.c
    ${JIMTCL_DIR}/jim-array.c
    ${JIMTCL_DIR}/jim-clock.c
    ${JIMTCL_DIR}/jim-eventloop.c
    ${JIMTCL_DIR}/jim-exec.c
    ${JIMTCL_DIR}/jim-file.c
    ${JIMTCL_DIR}/jim-history.c
    ${JIMTCL_DIR}/jim-interp.c
    ${JIMTCL_DIR}/jim-json.c
    ${JIMTCL_DIR}/jim-load.c
    ${JIMTCL_DIR}/jim-namespace.c
    ${JIMTCL_DIR}/jim-pack.c
    ${JIMTCL_DIR}/jim-package.c
    ${JIMTCL_DIR}/jim-readdir.c
    ${JIMTCL_DIR}/jim-regexp.c
)
target_include_directories(jim PUBLIC ${JIMTCL_DIR} ${JIMTCL_GEN})
if(NOT WIN32)
    target_link_libraries(jim PUBLIC m dl)
endif()
# jimtcl expects GNU extensions (strptime, execvpe, ptsname); autosetup passes this too.
target_compile_definitions(jim PRIVATE HAVE_CONFIG_H _GNU_SOURCE)
if(WIN32)
    target_compile_definitions(jim PRIVATE HAVE_DLOPEN_COMPAT)
endif()

# ---------------------------------------------------------------------------
# libjaylink static library
# ---------------------------------------------------------------------------
set(JAYLINK_DIR ${CMAKE_CURRENT_SOURCE_DIR}/externals/libjaylink)
set(JAYLINK_GEN ${CMAKE_CURRENT_BINARY_DIR}/libjaylink-gen)
file(MAKE_DIRECTORY ${JAYLINK_GEN})
set(HAVE_LIBUSB 1)
foreach(h inttypes.h stdint.h stdio.h stdlib.h strings.h string.h sys/stat.h sys/types.h unistd.h dlfcn.h)
    string(TOUPPER "HAVE_${h}" var)
    string(REGEX REPLACE "[/.]" "_" var "${var}")
    check_include_file("${h}" "${var}")
endforeach()
configure_file(cmake/jaylink-config.h.in ${JAYLINK_GEN}/config.h)

# version.h for the pinned libjaylink checkout (0.3.1, libtool interface 2:0:2
# per the submodule's configure.ac)
set(JAYLINK_VERSION_PACKAGE_MAJOR 0)
set(JAYLINK_VERSION_PACKAGE_MINOR 3)
set(JAYLINK_VERSION_PACKAGE_MICRO 1)
set(JAYLINK_VERSION_PACKAGE "0.3.1")
set(JAYLINK_VERSION_LIBRARY_CURRENT 2)
set(JAYLINK_VERSION_LIBRARY_REVISION 0)
set(JAYLINK_VERSION_LIBRARY_AGE 2)
set(JAYLINK_VERSION_LIBRARY "2:0:2")
configure_file(${JAYLINK_DIR}/libjaylink/version.h.in ${JAYLINK_GEN}/version.h @ONLY)

file(GLOB JAYLINK_SOURCES ${JAYLINK_DIR}/libjaylink/*.c)
list(REMOVE_ITEM JAYLINK_SOURCES ${JAYLINK_DIR}/libjaylink/version.c)
add_library(jaylink STATIC ${JAYLINK_SOURCES} ${JAYLINK_DIR}/libjaylink/version.c)
target_include_directories(jaylink PUBLIC ${JAYLINK_DIR} PRIVATE ${JAYLINK_GEN})
target_compile_definitions(jaylink PRIVATE HAVE_CONFIG_H)
target_compile_options(jaylink PRIVATE -fvisibility=hidden)
target_include_directories(jaylink PRIVATE ${LIBUSB1_INCLUDE_DIRS})

# ---------------------------------------------------------------------------
# openocd sources (generated from the former automake fragments)
# ---------------------------------------------------------------------------
include(cmake/openocd-sources.cmake)

if(WIN32)
    list(REMOVE_ITEM src_jtag_drivers_libocdjtagdrivers_la_SOURCES
        src/jtag/drivers/buspirate.c
        src/jtag/drivers/dmem.c
        src/jtag/drivers/linuxspidev.c
        src/jtag/drivers/rshim.c
        src/jtag/drivers/sysfsgpio.c
        src/jtag/drivers/xlnx-xvc.c
    )
endif()

set(OPENOCD_ALL_SOURCES
    ${src_libopenocd_la_SOURCES}
    ${src_avr_libavr_la_SOURCES}
    ${src_flash_libflash_la_SOURCES}
    ${src_flash_nand_libocdflashnand_la_SOURCES}
    ${src_flash_nor_libocdflashnor_la_SOURCES}
    ${src_helper_libhelper_la_SOURCES}
    ${src_jtag_libjtag_la_SOURCES}
    ${src_jtag_hla_libocdhla_la_SOURCES}
    ${src_jtag_drivers_libocdjtagdrivers_la_SOURCES}
    ${src_jtag_drivers_usb_blaster_libocdusbblaster_la_SOURCES}
    ${src_pld_libpld_la_SOURCES}
    ${src_programmer_libprogrammer_la_SOURCES}
    ${src_rtos_librtos_la_SOURCES}
    ${src_rtt_librtt_la_SOURCES}
    ${src_server_libserver_la_SOURCES}
    ${src_svf_libsvf_la_SOURCES}
    ${src_target_libtarget_la_SOURCES}
    ${src_target_espressif_libespressif_la_SOURCES}
    ${src_target_openrisc_libopenrisc_la_SOURCES}
    ${src_target_riscv_libriscv_la_SOURCES}
    ${src_target_xtensa_libxtensa_la_SOURCES}
    ${src_transport_libtransport_la_SOURCES}
    ${src_xsvf_libxsvf_la_SOURCES}
)

# startup_tcl.inc: concatenated startup scripts converted to a C array
set(STARTUP_TCL_INC ${CMAKE_CURRENT_BINARY_DIR}/startup_tcl.inc)
set(STARTUP_TCL_ABS)
foreach(f ${STARTUP_TCL_SRCS})
    list(APPEND STARTUP_TCL_ABS ${CMAKE_CURRENT_SOURCE_DIR}/${f})
endforeach()
add_custom_command(
    OUTPUT ${STARTUP_TCL_INC}
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/cmake/bin2c.py
            ${STARTUP_TCL_INC} ${STARTUP_TCL_ABS}
    DEPENDS ${STARTUP_TCL_ABS} ${CMAKE_CURRENT_SOURCE_DIR}/cmake/bin2c.py
    VERBATIM)

add_executable(openocd src/main.c ${OPENOCD_ALL_SOURCES} ${STARTUP_TCL_INC})

target_include_directories(openocd PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
    ${CMAKE_CURRENT_SOURCE_DIR}/src/jtag/drivers
    ${CMAKE_CURRENT_SOURCE_DIR}/src/jtag/drivers/usb_blaster
    ${CMAKE_CURRENT_BINARY_DIR}
    ${CMAKE_CURRENT_SOURCE_DIR}/externals/jimtcl
    ${JIMTCL_GEN}
    ${CMAKE_CURRENT_BINARY_DIR}/libjaylink-gen
    ${CMAKE_CURRENT_SOURCE_DIR}/externals/libjaylink
    ${CMAKE_CURRENT_BINARY_DIR}/libjaylink-gen
    ${LIBUSB1_INCLUDE_DIRS}
    ${HIDAPI_INCLUDE_DIRS}
    ${LIBFTDI1_INCLUDE_DIRS}
)

# version/banner compile definitions
find_package(Git QUIET)
if(GIT_FOUND AND EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/.git)
    execute_process(COMMAND ${GIT_EXECUTABLE} describe --tags --always
        WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
        OUTPUT_VARIABLE GITVERSION OUTPUT_STRIP_TRAILING_WHITESPACE
        ERROR_QUIET)
    execute_process(COMMAND ${GIT_EXECUTABLE} rev-parse --short HEAD
        WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
        OUTPUT_VARIABLE GITREV OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
endif()
if(NOT GITVERSION)
    set(GITVERSION "")
endif()
execute_process(COMMAND ${CMAKE_COMMAND} -E time echo "" OUTPUT_QUIET ERROR_QUIET)
string(TIMESTAMP PKGBLDDATE "%Y-%m-%d-%H:%M" UTC)
target_compile_definitions(openocd PRIVATE
    HAVE_CONFIG_H
    PKGDATADIR="${CMAKE_INSTALL_FULL_DATADIR}/openocd"
    BINDIR="${CMAKE_INSTALL_FULL_BINDIR}"
    RELSTR="${GITREV}"
    GITVERSION="${GITVERSION}"
    PKGBLDDATE="${PKGBLDDATE}"
)

target_link_libraries(openocd PRIVATE
    jim jaylink
    ${LIBUSB1_LIBRARIES}
    ${HIDAPI_LIBRARIES}
    ${LIBFTDI1_LIBRARIES}
)
target_link_directories(openocd PRIVATE
    ${LIBUSB1_LIBRARY_DIRS}
    ${HIDAPI_LIBRARY_DIRS}
    ${LIBFTDI1_LIBRARY_DIRS}
)
if(ZLIB_FOUND)
    target_link_libraries(openocd PRIVATE ${ZLIB_LIBRARIES})
    target_link_directories(openocd PRIVATE ${ZLIB_LIBRARY_DIRS})
endif()
if(WIN32)
    target_link_libraries(openocd PRIVATE ws2_32 setupapi ole32 uuid)
else()
    target_link_libraries(openocd PRIVATE m dl pthread util)
endif()

# default compiler warnings, mirroring the automake set loosely
target_compile_options(openocd PRIVATE
    -Wall -Wstrict-prototypes -Wformat-security -Wshadow
    -Wno-unused-parameter -Wbad-function-cast -Wcast-align
    -Wpointer-arith -Wundef
)

# ---------------------------------------------------------------------------
# install
# ---------------------------------------------------------------------------
install(TARGETS openocd RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY tcl/ DESTINATION ${CMAKE_INSTALL_DATADIR}/openocd/scripts)
install(DIRECTORY contrib/udev-not-existing DESTINATION ${CMAKE_INSTALL_DATADIR}/openocd/contrib OPTIONAL)
install(FILES contrib/60-openocd.rules DESTINATION lib/udev/rules.d OPTIONAL)
