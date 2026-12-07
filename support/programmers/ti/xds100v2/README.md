# TI XDS100v2 Programmer Entry

XDS100v2 support uses OpenOCD's existing FTDI adapter backend. The runtime
interface file remains `tcl/interface/ti/xds100v2.cfg`.

`tcl/interface/ti/xds100v2-swd.cfg` is an additional experimental SWD mode.
It requires external TDI/TDO-to-SWDIO resistor wiring and is not a
TI-supported XDS100v2 operating mode.
