local result = {}
local orig = gdb.read_memory(0x400, 4, 2)
local pc0 = gdb.read_register('PC')
local acc0 = gdb.read_register('ACC')
result.orig = orig
result.pc0 = pc0
local ok, err = pcall(function()
    gdb.write_memory(0x400, {0x1901, 0x1901, 0x1901, 0x1901}, 2)
    gdb.write_register('ACC', 5)
    gdb.write_register('PC', 0x400)
    local hit, run_pc = gdb.run_to(0x403, 2000)
    result.hit = hit
    result.run_pc = run_pc
    result.pc_at_bp = gdb.read_register('PC')
    result.acc_at_bp = gdb.read_register('ACC')
    result.step_ret = gdb.step()
    result.pc_after_step = gdb.read_register('PC')
    result.acc_after_step = gdb.read_register('ACC')
end)
result.ok = ok
result.err = err
pcall(function() gdb.write_memory(0x400, orig, 2) end)
pcall(function() gdb.write_register('PC', pc0) end)
pcall(function() gdb.write_register('ACC', acc0) end)
result.restored = gdb.read_memory(0x400, 4, 2)
gdb.emit(result)
