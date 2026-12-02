# SPDX-License-Identifier: GPL-2.0-or-later

%C%_libavr_la_SOURCES = \
	%D%/avr_catalog.c \
	%D%/avr_catalog.h \
	%D%/avr_catalog_data.c \
	%D%/programmers/usbasp.c \
	%D%/programmers/usbasp.h

noinst_LTLIBRARIES += %D%/libavr.la

%C%_libavr_la_CPPFLAGS =
%C%_libavr_la_LIBADD =

if USE_LIBUSB1
%C%_libavr_la_CPPFLAGS += $(LIBUSB1_CFLAGS)
%C%_libavr_la_LIBADD += $(LIBUSB1_LIBS)
endif
