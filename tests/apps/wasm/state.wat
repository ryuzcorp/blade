(module
  (memory (export "mem") 1 4)
  (global (export "count") (mut i32) (i32.const 1))
  (table (export "tbl") 2 4 funcref)
  (func $inc (export "inc") (result i32)
    global.get 0
    i32.const 1
    i32.add
    global.set 0
    global.get 0)
  (elem (i32.const 0) func $inc)
  (func (export "write") (param i32 i32)
    local.get 0
    local.get 1
    i32.store)
  (func (export "read") (param i32) (result i32)
    local.get 0
    i32.load)
  (func (export "pair") (param i32) (result i32)
    local.get 0 i32.load
    local.get 0 i32.load offset=4
    i32.add)
  (func (export "call0") (result i32)
    i32.const 0
    call_indirect (result i32))
)
