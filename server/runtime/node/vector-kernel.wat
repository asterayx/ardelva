;; Eight interleaved queries (8192 * 8 doubles), eight scores and one
;; <= 1 MiB block of Float32 vectors. SIMD lanes represent different
;; queries. Each lane retains scalar JS multiply/add order and precision.
(module
  (memory (export "memory") 25 25)
  (func (export "dot8") (param $offset i32) (param $end i32)
    (local $q i32)
    (local $v v128)
    (local $a v128) (local $b v128) (local $c v128) (local $d v128)
    (loop $again
      (local.set $v (f64x2.splat (f64.promote_f32 (f32.load (local.get $offset)))))
      (local.set $a (f64x2.add (local.get $a) (f64x2.mul (local.get $v) (v128.load (local.get $q)))))
      (local.set $b (f64x2.add (local.get $b) (f64x2.mul (local.get $v) (v128.load offset=16 (local.get $q)))))
      (local.set $c (f64x2.add (local.get $c) (f64x2.mul (local.get $v) (v128.load offset=32 (local.get $q)))))
      (local.set $d (f64x2.add (local.get $d) (f64x2.mul (local.get $v) (v128.load offset=48 (local.get $q)))))
      (local.set $q (i32.add (local.get $q) (i32.const 64)))
      (br_if $again (i32.lt_u (local.tee $offset (i32.add (local.get $offset) (i32.const 4))) (local.get $end)))
    )
    (v128.store (i32.const 524288) (local.get $a))
    (v128.store (i32.const 524304) (local.get $b))
    (v128.store (i32.const 524320) (local.get $c))
    (v128.store (i32.const 524336) (local.get $d))
  )
)
