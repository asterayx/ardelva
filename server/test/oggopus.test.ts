import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32, encodeOggOpus, oggPages } from "../web/lib/oggopus";

test("Ogg Opus：CRC 按 Ogg 的算法（不反转、初值 0）", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0x89a1897f);
});

test("Ogg Opus：OpusHead、OpusTags 各一页，包按页放，granule 按 48 kHz、最后一页去掉补的尾巴", () => {
  const packets = Array.from({ length: 120 }, (_, i) => ({ data: new Uint8Array(i === 5 ? 300 : 60).fill(i), samples: 960 }));
  const pages = oggPages(packets, 312 + 100_000, 16000);
  assert.equal(pages.length, 2 + 3);
  const info = pages.map((p) => {
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const copy = p.slice();
    copy.fill(0, 22, 26);
    return {
      magic: new TextDecoder().decode(p.subarray(0, 4)), flags: p[5], granule: v.getUint32(6, true), seq: v.getUint32(18, true),
      crcOk: v.getUint32(22, true) === crc32(copy), segments: p[26], body: new TextDecoder().decode(p.subarray(28, 36)),
    };
  });
  assert.ok(info.every((i) => i.magic === "OggS" && i.crcOk));
  assert.deepEqual(info.map((i) => i.seq), [0, 1, 2, 3, 4]);
  assert.deepEqual(info.map((i) => i.flags), [0x02, 0, 0, 0, 0x04]);
  assert.equal(info[0].body, "OpusHead");
  assert.equal(info[1].body, "OpusTags");
  // 一页 50 个包；300 字节的包占两个 lacing
  assert.deepEqual(info.slice(2).map((i) => i.segments), [51, 50, 20]);
  assert.deepEqual(info.slice(2).map((i) => i.granule), [48_000, 96_000, 312 + 100_000]);
  const head = new DataView(pages[0].buffer, pages[0].byteOffset + 28);
  assert.equal(head.getUint16(10, true), 312, "pre-skip");
  assert.equal(head.getUint32(12, true), 16000, "原始采样率");
});

test("Ogg Opus：没有 WebCodecs（Node、旧浏览器）时返回 null，调用的地方改送 WAV", async () => {
  assert.equal(await encodeOggOpus([new Int16Array(1600)]), null);
});
