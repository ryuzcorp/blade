(module
  (memory 1)
  ;; 4096 records in a single cycle. 1009 is odd, so it visits every record.
  (func $init (local $p i32)
    (loop $again
      local.get $p local.get $p i32.const 16144 i32.add i32.const 65535 i32.and i32.store
      local.get $p local.get $p i32.const 131 i32.mul i32.store offset=4
      local.get $p local.get $p i32.const 17 i32.mul i32.store offset=8
      local.get $p local.get $p i32.const 7 i32.xor i32.store offset=12
      local.get $p i32.const 16 i32.add local.tee $p i32.const 65536 i32.lt_u br_if $again))
  (start $init)

  ;; CRC-32 of the records, 16 passes.
  (func (export "crc32") (result i32) (local $n i32) (local $k i32) (local $c i32)
    i32.const -1 local.set $c
    (loop $bytes
      local.get $c local.get $n i32.const 65535 i32.and i32.load8_u i32.xor local.set $c
      i32.const 8 local.set $k
      (loop $bits
        local.get $c i32.const 1 i32.shr_u
        i32.const 0xedb88320 i32.const 0 local.get $c i32.const 1 i32.and select
        i32.xor local.set $c
        local.get $k i32.const 1 i32.sub local.tee $k br_if $bits)
      local.get $n i32.const 1 i32.add local.tee $n i32.const 1048576 i32.lt_u br_if $bytes)
    local.get $c i32.const -1 i32.xor)

  ;; Apply a two by two rotation matrix. Return the bits of the final sum.
  (func (export "rotate") (result i64)
    (local $n i32) (local $x f64) (local $y f64) (local $c f64) (local $s f64)
    i32.const 4000000 local.set $n
    f64.const 1 local.set $x
    f64.const 0.8 local.set $c
    f64.const 0.6 local.set $s
    (loop $again
      local.get $c local.get $x f64.mul local.get $s local.get $y f64.mul f64.sub
      local.get $s local.get $x f64.mul local.get $c local.get $y f64.mul f64.add
      local.set $y local.set $x
      local.get $n i32.const 1 i32.sub local.tee $n br_if $again)
    local.get $x local.get $y f64.add i64.reinterpret_f64)

  (func (export "walk") (result i32) (local $p i32) (local $sum i32) (local $n i32)
    i32.const 4000000 local.set $n
    (loop $again
      local.get $sum
      local.get $p i32.load offset=4 i32.add
      local.get $p i32.load16_u offset=8 i32.xor
      local.get $p i32.load offset=12 i32.add local.set $sum
      local.get $p i32.load local.set $p
      local.get $n i32.const 1 i32.sub local.tee $n br_if $again)
    local.get $sum)

  (func $add (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
  (func $fib (param $n i32) (result i32)
    local.get $n i32.const 2 i32.lt_u
    if local.get $n return end
    local.get $n i32.const 1 i32.sub call $fib
    local.get $n i32.const 2 i32.sub call $fib
    call $add)
  (func (export "fib") (result i32) i32.const 31 call $fib))
