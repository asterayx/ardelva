;; Local experiment. The caller copies eligible rows only, never an unfiltered
;; page. Fixed 3 x 64 KiB, no shared memory, no post-import growth.
;; 0..6143   three signed radix-2^14 digits per component, grouped by block
;; 6144      256 Float64 scales
;; 8192      up to 256 Float64 dot products
;; 16384     up to 256 packed rows, 512 bytes each
;; 147456    64 scale codes per packed row
(module
  (import "personal" "memory" (memory 3 3))
  (func $dot (param $a v128) (param $b v128) (param $q i32) (result f64)
    (local $s v128)
    ;; Each signed product <= 7*16401, sum of 16 cannot overflow i32.
    (local.set $s (i32x4.add
      (i32x4.dot_i16x8_s (local.get $a) (v128.load (local.get $q)))
      (i32x4.dot_i16x8_s (local.get $b) (v128.load offset=16 (local.get $q)))))
    (f64.convert_i32_s (i32.add
      (i32.add (i32x4.extract_lane 0 (local.get $s)) (i32x4.extract_lane 1 (local.get $s)))
      (i32.add (i32x4.extract_lane 2 (local.get $s)) (i32x4.extract_lane 3 (local.get $s))))))
  (func (export "score") (param $count i32)
    (local $row i32) (local $q i32) (local $packed i32) (local $scale i32)
    (local $lo v128) (local $hi v128) (local $bytes v128)
    (local $sum f64) (local $part f64)
    (loop $rows
      (local.set $sum (f64.const 0))
      (local.set $q (i32.const 0))
      (loop $blocks
        (local.set $bytes (v128.load8x8_u offset=16384 (local.get $packed)))
        (local.set $lo (i16x8.sub (v128.and (local.get $bytes) (i16x8.splat (i32.const 15)))
                                   (i16x8.splat (i32.const 7))))
        (local.set $hi (i16x8.sub (i16x8.shr_u (local.get $bytes) (i32.const 4))
                                   (i16x8.splat (i32.const 7))))
        (local.set $part
          (f64.add (f64.mul (call $dot (local.get $lo) (local.get $hi) (local.get $q)) (f64.const 0x1p-14))
            (f64.add
              (f64.mul (call $dot (local.get $lo) (local.get $hi) (i32.add (local.get $q) (i32.const 32))) (f64.const 0x1p-28))
              (f64.mul (call $dot (local.get $lo) (local.get $hi) (i32.add (local.get $q) (i32.const 64))) (f64.const 0x1p-42)))))
        (local.set $sum (f64.add (local.get $sum)
          (f64.mul (local.get $part)
            (f64.load offset=6144 (i32.shl (i32.load8_u offset=147456 (local.get $scale)) (i32.const 3))))))
        (local.set $q (i32.add (local.get $q) (i32.const 96)))
        (local.set $scale (i32.add (local.get $scale) (i32.const 1)))
        (local.set $packed (i32.add (local.get $packed) (i32.const 8)))
        (br_if $blocks (i32.lt_u (local.get $q) (i32.const 6144))))
      (f64.store offset=8192 (i32.shl (local.get $row) (i32.const 3)) (local.get $sum))
      (local.set $row (i32.add (local.get $row) (i32.const 1)))
      (br_if $rows (i32.lt_u (local.get $row) (local.get $count))))))
