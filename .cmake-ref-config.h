/* config.h.  Generated from config.h.in by configure.  */
/* config.h.in.  Generated from configure.ac by autoheader.  */

/* Define if building universal (internal helper macro) */
/* #undef AC_APPLE_UNIVERSAL_BUILD */

/* 0 if you do not want the Bitbanging on AM335x (as found in Beaglebones). */
#define BUILD_AM335XGPIO 0

/* 0 if you do not want the Amontec JTAG-Accelerator driver. */
#define BUILD_AMTJTAGACCEL 0

/* 0 if you do not want the ANGIE Adapter. */
#define BUILD_ANGIE 1

/* 0 if you do not want the Olimex ARM-JTAG-EW Programmer. */
#define BUILD_ARMJTAGEW 1

/* 0 if you do not want the Bitbanging on AT91RM9200-based SBCs. */
#define BUILD_AT91RM9200 0

/* 0 if you do not want the Bitbanging on BCM2835 (as found in Raspberry Pi).
   */
#define BUILD_BCM2835GPIO 0

/* 0 if you do not want the Bus Pirate. */
#define BUILD_BUS_PIRATE 1

/* 0 if you do not want the CH347 based devices. */
#define BUILD_CH347 1

/* 0 if you do not want the T-Head CK-Link JTAG Probe. */
#define BUILD_CKLINK 1

/* 0 if you do not want the CMSIS-DAP v1 compliant dongle (HID). */
#define BUILD_CMSIS_DAP_HID 1

/* 0 if you do not want the CMSIS-DAP v2 compliant dongle (TCP). */
#define BUILD_CMSIS_DAP_TCP 1

/* 0 if you do not want the CMSIS-DAP v2 compliant dongle (USB bulk). */
#define BUILD_CMSIS_DAP_USB 1

/* 0 if you do not want the CoreSight Direct Memory. */
#define BUILD_DMEM 1

/* 0 if you do not want the Dummy Adapter. */
#define BUILD_DUMMY 1

/* 0 if you do not want the Bitbanging on EP93xx-based SBCs. */
#define BUILD_EP93XX 0

/* 0 if you do not want the Espressif JTAG Programmer. */
#define BUILD_ESP_USB_JTAG 1

/* 0 if you do not want the Bitbang mode of FT232R based devices. */
#define BUILD_FT232R 1

/* 0 if you do not want the MPSSE mode of FTDI based devices. */
#define BUILD_FTDI 1

/* 0 if you do not want the cJTAG (OScan1, JScan3) tunneled thru MPSSE. */
#define BUILD_FTDI_CJTAG 1

/* 0 if you don't want the Gateworks GW16012 driver. */
#define BUILD_GW16012 0

/* 0 if you want the High Level JTAG driver. */
#define BUILD_HLADAPTER 1

/* 0 if you do not want the TI ICDI JTAG Programmer. */
#define BUILD_HLADAPTER_ICDI 1

/* 0 if you do not want the Nu-Link Programmer. */
#define BUILD_HLADAPTER_NULINK 1

/* 0 if you do not want the ST-Link Programmer. */
#define BUILD_HLADAPTER_STLINK 1

/* 0 if you do not want the Bitbanging on NXP IMX processors. */
#define BUILD_IMX_GPIO 0

/* 0 if you do not want the SEGGER J-Link Programmer. */
#define BUILD_JLINK 1

/* 0 if you do not want the JTAG DPI Adapter. */
#define BUILD_JTAG_DPI 1

/* 0 if you do not want the JTAG VPI Adapter. */
#define BUILD_JTAG_VPI 1

/* 0 if you do not want the Cypress KitProg Programmer. */
#define BUILD_KITPROG 1

/* 0 if you do not want the Linux GPIO bitbang through libgpiod. */
#define BUILD_LINUXGPIOD 0

/* 0 if you do not want the Linux spidev driver. */
#define BUILD_LINUXSPIDEV 1

/* 0 if you do not want the eStick/opendous JTAG Programmer. */
#define BUILD_OPENDOUS 1

/* 0 if you do not want the OpenJTAG Adapter. */
#define BUILD_OPENJTAG 1

/* 0 if you do not want the OSBDM (JTAG only) Programmer. */
#define BUILD_OSBDM 1

/* 0 if you do not want the PC Parallel Port. */
#define BUILD_PARPORT 0

/* 0 if you do not want the ASIX Presto Adapter. */
#define BUILD_PRESTO 1

/* 0 if you do not want the Remote Bitbang driver. */
#define BUILD_REMOTE_BITBANG 1

/* 0 if you do not want the Raisonance RLink JTAG Programmer. */
#define BUILD_RLINK 1

/* 0 if you do not want the BlueField SoC via rshim. */
#define BUILD_RSHIM 1

/* 0 if you do not want the Linux GPIO bitbang through sysfs. */
#define BUILD_SYSFSGPIO 1

/* 0 if you do not want the Keil ULINK JTAG Programmer. */
#define BUILD_ULINK 1

/* 0 if you do not want the USBProg JTAG Programmer. */
#define BUILD_USBPROG 1

/* 0 if you do not want the Altera USB-Blaster Compatible. */
#define BUILD_USB_BLASTER 1

/* 0 if you do not want the Altera USB-Blaster II Compatible. */
#define BUILD_USB_BLASTER_2 1

/* 0 if you do not want the Cadence Virtual Debug Interface. */
#define BUILD_VDEBUG 1

/* 0 if you do not want the Versaloon-Link JTAG Programmer. */
#define BUILD_VSLLINK 1

/* 0 if you do not want the TI XDS110 Debug Probe. */
#define BUILD_XDS110 1

/* 0 if you do not want the Xilinx XVC PCIe and AXI drives. */
#define BUILD_XLNX_XVC 1

/* 0 if you do not want the Xilinx XVC TCP. */
#define BUILD_XVC 1

/* Define to 1 if you have the <arpa/inet.h> header file. */
#define HAVE_ARPA_INET_H 1

/* 1 if you have Capstone disassembly framework. */
/* #undef HAVE_CAPSTONE */

/* Define to 1 if you have the `clock_gettime' function. */
#define HAVE_CLOCK_GETTIME 1

/* Define to 1 if you have the <dlfcn.h> header file. */
#define HAVE_DLFCN_H 1

/* Define to 1 if the system has the type 'Elf64_Ehdr'. */
#define HAVE_ELF64 1

/* Define to 1 if you have the <elf.h> header file. */
#define HAVE_ELF_H 1

/* Define to 1 if you have the <fcntl.h> header file. */
#define HAVE_FCNTL_H 1

/* Define to 1 if you have the <inttypes.h> header file. */
#define HAVE_INTTYPES_H 1

/* Define if your libftdi has ftdi_tcioflush() */
#define HAVE_LIBFTDI_TCIOFLUSH 1

/* define if libgpiod v1 has line request flags bias */
/* #undef HAVE_LIBGPIOD1_FLAGS_BIAS */

/* define if libgpiod is version v1.x */
/* #undef HAVE_LIBGPIOD_V1 */

/* Define if you have libusb-1.x */
#define HAVE_LIBUSB1 1

/* Define if your libusb has libusb_get_port_numbers() */
#define HAVE_LIBUSB_GET_PORT_NUMBERS 1

/* Define to 1 if you have the <linux/pci.h> header file. */
#define HAVE_LINUX_PCI_H 1

/* Define to 1 if you have the <linux/spi/spidev.h> header file. */
#define HAVE_LINUX_SPI_SPIDEV_H 1

/* Define to 1 if the system has the type `long long int'. */
#define HAVE_LONG_LONG_INT 1

/* Define to 1 if you have the `mallinfo' function. */
#define HAVE_MALLINFO 1

/* Define to 1 if you have the `mallinfo2' function. */
#define HAVE_MALLINFO2 1

/* Define to 1 if you have the <netdb.h> header file. */
#define HAVE_NETDB_H 1

/* Define to 1 if you have the <netinet/in.h> header file. */
#define HAVE_NETINET_IN_H 1

/* Define to 1 if you have the <netinet/tcp.h> header file. */
#define HAVE_NETINET_TCP_H 1

/* Define to 1 if you have the <poll.h> header file. */
#define HAVE_POLL_H 1

/* Define to 1 if you have the `realpath' function. */
#define HAVE_REALPATH 1

/* Define to 1 if stdbool.h conforms to C99. */
#define HAVE_STDBOOL_H 1

/* Define to 1 if you have the <stdint.h> header file. */
#define HAVE_STDINT_H 1

/* Define to 1 if you have the <stdio.h> header file. */
#define HAVE_STDIO_H 1

/* Define to 1 if you have the <stdlib.h> header file. */
#define HAVE_STDLIB_H 1

/* Define to 1 if you have the <strings.h> header file. */
#define HAVE_STRINGS_H 1

/* Define to 1 if you have the <string.h> header file. */
#define HAVE_STRING_H 1

/* Define to 1 if you have the `strndup' function. */
#define HAVE_STRNDUP 1

/* Define to 1 if you have the `strnlen' function. */
#define HAVE_STRNLEN 1

/* Define to 1 if you have the <sys/ioctl.h> header file. */
#define HAVE_SYS_IOCTL_H 1

/* Define to 1 if you have the <sys/io.h> header file. */
/* #undef HAVE_SYS_IO_H */

/* Define to 1 if you have the <sys/mman.h> header file. */
#define HAVE_SYS_MMAN_H 1

/* Define to 1 if you have the <sys/param.h> header file. */
#define HAVE_SYS_PARAM_H 1

/* Define to 1 if you have the <sys/select.h> header file. */
#define HAVE_SYS_SELECT_H 1

/* Define to 1 if you have the <sys/socket.h> header file. */
#define HAVE_SYS_SOCKET_H 1

/* Define to 1 if you have the <sys/stat.h> header file. */
#define HAVE_SYS_STAT_H 1

/* Define to 1 if you have the <sys/sysctl.h> header file. */
/* #undef HAVE_SYS_SYSCTL_H */

/* Define to 1 if you have the <sys/time.h> header file. */
#define HAVE_SYS_TIME_H 1

/* Define to 1 if you have the <sys/types.h> header file. */
#define HAVE_SYS_TYPES_H 1

/* Define to 1 if you have the <unistd.h> header file. */
#define HAVE_UNISTD_H 1

/* Define to 1 if the system has the type `unsigned long long int'. */
#define HAVE_UNSIGNED_LONG_LONG_INT 1

/* Define to 1 if you have the `usleep' function. */
#define HAVE_USLEEP 1

/* Define if zlib is available */
#define HAVE_ZLIB 1

/* Define to 1 if the system has the type `_Bool'. */
#define HAVE__BOOL 1

/* 0 if not building for Cygwin. */
#define IS_CYGWIN 0

/* 0 if not building for Darwin. */
#define IS_DARWIN 0

/* 0 if not building for Mingw. */
#define IS_MINGW 0

/* 0 if not building for Win32. */
#define IS_WIN32 0

/* Define to the sub-directory where libtool stores uninstalled libraries. */
#define LT_OBJDIR ".libs/"

/* Define to 1 if assertions should be disabled. */
/* #undef NDEBUG */

/* Must declare 'environ' to use it. */
/* #undef NEED_ENVIRON_EXTERN */

/* Name of package */
#define PACKAGE "openocd"

/* Define to the address where bug reports for this package should be sent. */
#define PACKAGE_BUGREPORT "OpenOCD Mailing List <openocd-devel@lists.sourceforge.net>"

/* Define to the full name of this package. */
#define PACKAGE_NAME "openocd"

/* Define to the full name and version of this package. */
#define PACKAGE_STRING "openocd 0.12.0+dev"

/* Define to the one symbol short name of this package. */
#define PACKAGE_TARNAME "openocd"

/* Define to the home page for this package. */
#define PACKAGE_URL ""

/* Define to the version of this package. */
#define PACKAGE_VERSION "0.12.0+dev"

/* 0 if you don't want parport to use giveio. */
#define PARPORT_USE_GIVEIO 0

/* 0 if you don't want parport to use ppdev. */
#define PARPORT_USE_PPDEV 1

/* Define to 1 if all of the C90 standard headers exist (not just the ones
   required in a freestanding environment). This macro is provided for
   backward compatibility; new code need not use it. */
#define STDC_HEADERS 1

/* 0 to leave coverage collection disabled. */
#define USE_GCOV 0

/* Version number of package */
#define VERSION "0.12.0+dev"

/* Define WORDS_BIGENDIAN to 1 if your processor stores words with the most
   significant byte first (like Motorola and SPARC, unlike Intel). */
#if defined AC_APPLE_UNIVERSAL_BUILD
# if defined __BIG_ENDIAN__
#  define WORDS_BIGENDIAN 1
# endif
#else
# ifndef WORDS_BIGENDIAN
/* #  undef WORDS_BIGENDIAN */
# endif
#endif

/* Use GNU C library extensions (e.g. stdndup). */
#define _GNU_SOURCE 1

/* Define to empty if `const' does not conform to ANSI C. */
/* #undef const */
