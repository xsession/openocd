"""One-shot conversion of automake fragments to a CMake source list.

Evaluates automake conditionals against the reference Linux configuration
(internal jimtcl/libjaylink, libusb-1.x, hidapi, libftdi) and emits
cmake/openocd-sources.cmake.
"""
import re
import os
import glob

TRUE_CONDS = {
    'USE_LIBUSB1', 'USE_HIDAPI', 'USE_LIBFTDI', 'USE_LIBJAYLINK', 'INTERNAL_LIBJAYLINK',
    'INTERNAL_JIMTCL',
    'ANGIE', 'ARMJTAGEW', 'BUS_PIRATE', 'CH347', 'CKLINK', 'CMSIS_DAP_HID', 'CMSIS_DAP_TCP',
    'CMSIS_DAP_USB', 'CMSIS_DAP_CORE', 'DMEM', 'DUMMY', 'ESP_USB_JTAG', 'FT232R', 'FTDI',
    'FTDI_CJTAG', 'HLADAPTER', 'HLADAPTER_ICDI', 'HLADAPTER_NULINK', 'HLADAPTER_STLINK',
    'JLINK', 'JTAG_DPI', 'JTAG_VPI', 'KITPROG', 'LINUXSPIDEV', 'OPENDOUS', 'OPENJTAG',
    'OSBDM', 'PRESTO', 'REMOTE_BITBANG', 'RLINK', 'RSHIM', 'SYSFSGPIO', 'ULINK', 'USBPROG',
    'USB_BLASTER', 'USB_BLASTER_2', 'USB_BLASTER_DRIVER', 'VDEBUG', 'VSLLINK', 'XDS110',
    'XLNX_XVC', 'XVC', 'BITBANG', 'BITQ',
}
FALSE_CONDS = {
    'IS_MINGW', 'IS_WIN32', 'IS_DARWIN', 'IS_CYGWIN', 'HAVE_CAPSTONE', 'USE_LIBGPIOD',
    'PARPORT', 'AM335XGPIO', 'AT91RM9200', 'BCM2835GPIO', 'EP93XX', 'GW16012',
    'AMTJTAGACCEL', 'IMX_GPIO', 'LINUXGPIOD', 'HAVE_JIMTCL_PKG_CONFIG', 'RELEASE',
    'USE_GCOV', 'PARPORT_USE_PPDEV', 'PARPORT_USE_GIVEIO',
}


def canon(name):
    return re.sub(r'[^A-Za-z0-9_]', '_', name)


def main():
    results = {}
    startup_tcl = []

    fragments = sorted(glob.glob('src/**/Makefile.am', recursive=True))
    if 'src/Makefile.am' not in fragments:
        fragments.append('src/Makefile.am')

    for am in fragments:
        d = os.path.dirname(am).replace('\\', '/')
        with open(am, encoding='utf-8') as f:
            text = f.read()
        text = re.sub(r'\\\n', ' ', text)
        cond_stack = []
        active = True
        varassigns = {}
        lines = []
        for raw in text.splitlines():
            line = raw.strip()
            if not line or line.startswith('#'):
                continue
            m = re.match(r'^if\s+(\w+)', line)
            if m:
                cond = m.group(1)
                if cond in TRUE_CONDS:
                    val = True
                elif cond in FALSE_CONDS:
                    val = False
                else:
                    raise SystemExit('UNKNOWN conditional %s in %s' % (cond, am))
                cond_stack.append((active, val))
                active = active and val
                continue
            if re.match(r'^else\b', line):
                par, val = cond_stack[-1]
                cond_stack[-1] = (par, val)
                active = par and not val
                continue
            if re.match(r'^endif\b', line):
                par, _val = cond_stack.pop()
                active = par
                continue
            lines.append((line, active))
            m = re.match(r'^([\w%]+)\s*\+?=\s*(.*)$', line)
            if m and active:
                var, val = m.group(1), m.group(2)
                if var.isupper():
                    varassigns.setdefault(var, '')
                    varassigns[var] += ' ' + val

        def expand(tok, depth=0):
            if depth > 5:
                return [tok]
            m = re.match(r'^\$\((\w+)\)$', tok)
            if m and m.group(1) in varassigns:
                out = []
                for t in varassigns[m.group(1)].split():
                    out.extend(expand(t, depth + 1))
                return out
            return [tok]

        for line, active in lines:
            if not active:
                continue
            m = re.match(r'^([\w%]+)\s*\+?=\s*(.*)$', line)
            if m:
                var, val = m.group(1), m.group(2)
                var = var.replace('%C%', canon(d))
                if var == 'STARTUP_TCL_SRCS':
                    for tok in val.split():
                        startup_tcl.append(tok.replace('%D%', d).replace('%C%', canon(d)))
                    continue
                if var.endswith('_SOURCES') or var == 'DRIVERFILES':
                    for rawtok in val.split():
                        for tok in expand(rawtok):
                            tok = tok.replace('%D%', d).replace('%C%', canon(d))
                            if '$(' in tok or not tok.endswith(('.c', '.h', '.inc')):
                                continue
                            results.setdefault(var, [])
                            if tok not in results[var]:
                                results[var].append(tok)

    with open('cmake/openocd-sources.cmake', 'w') as f:
        f.write('# Auto-generated from automake fragments (reference Linux configuration)\n')
        for var in sorted(results):
            files = sorted(set(results[var]))
            f.write('\nset(%s\n' % var)
            for fn in files:
                f.write('    %s\n' % fn)
            f.write(')\n')
        f.write('\nset(STARTUP_TCL_SRCS\n')
        for fn in startup_tcl:
            f.write('    %s\n' % fn)
        f.write(')\n')

    for var in sorted(results):
        print(var, len(set(results[var])))
    print('startup tcl:', len(startup_tcl), sorted(set(startup_tcl)))


if __name__ == '__main__':
    main()
