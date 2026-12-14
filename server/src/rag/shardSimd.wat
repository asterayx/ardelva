;; Memory page 0 contains an i8 query in groups of 32 coordinates
;; (even 16, odd 16), then 128 authorized slot indices and 128 i32 scores.
;; Pages 1..N hold the index itself. No copies or loads of rejected rows.
(module
  (import "index" "memory" (memory 1 392))
  (func (export "score") (param $count i32) (param $bias i32)
    (local $offset i32) (local $address i32) (local $query i32)
    (local $bytes v128) (local $even v128) (local $odd v128)
    (local $levels v128) (local $mask v128) (local $sum v128)
    ;; Add 15 to each level to keep the second operand nonnegative (<128).
    ;; A pair of products is bounded by 2*127*30 < 32767. Both relaxed
    ;; dot lowerings therefore give the same integer, even on x86.
    (local.set $levels (v128.const i8x16 15 16 17 18 20 22 25 30 15 14 13 12 10 8 5 0))
    (local.set $mask (i8x16.splat (i32.const 15)))
    (local.set $offset (i32.shl (local.get $count) (i32.const 2)))
    (loop $rows
      (local.set $offset (i32.sub (local.get $offset) (i32.const 4)))
      (local.set $address (i32.shl (i32.load offset=1024 (local.get $offset)) (i32.const 9)))
      (local.set $query (i32.const 0))
      (local.set $even (v128.const i32x4 0 0 0 0))
      (local.set $odd (v128.const i32x4 0 0 0 0))
      (loop $coordinates
        (local.set $bytes (v128.load offset=65536 (local.get $address)))
        (local.set $even
          (i32x4.relaxed_dot_i8x16_i7x16_add_s
            (v128.load (local.get $query))
            (i8x16.relaxed_swizzle (local.get $levels)
              (v128.and (local.get $bytes) (local.get $mask)))
            (local.get $even)))
        (local.set $odd
          (i32x4.relaxed_dot_i8x16_i7x16_add_s
            (v128.load offset=16 (local.get $query))
            (i8x16.relaxed_swizzle (local.get $levels)
              (v128.and (i16x8.shr_u (local.get $bytes) (i32.const 4)) (local.get $mask)))
            (local.get $odd)))
        (local.set $address (i32.add (local.get $address) (i32.const 16)))
        (local.set $query (i32.add (local.get $query) (i32.const 32)))
        (br_if $coordinates (i32.lt_u (local.get $query) (i32.const 1024))))
      (local.set $sum (i32x4.add (local.get $even) (local.get $odd)))
      (i32.store offset=1536 (local.get $offset)
        (i32.sub
          (i32.add
            (i32.add (i32x4.extract_lane 0 (local.get $sum)) (i32x4.extract_lane 1 (local.get $sum)))
            (i32.add (i32x4.extract_lane 2 (local.get $sum)) (i32x4.extract_lane 3 (local.get $sum))))
          (local.get $bias)))
      (br_if $rows (local.get $offset)))))
