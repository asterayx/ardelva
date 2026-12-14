// The local workerd experiment supplies a trusted, statically imported module.
// No loader, dynamic compilation or installation in either deployment entry.
export class PersonalSimd {
  private readonly memory = new WebAssembly.Memory({initial:3, maximum:3});
  private readonly data = new Uint8Array(this.memory.buffer);
  private readonly digits = new Int16Array(this.memory.buffer,0,3072);
  private readonly scales = new Float64Array(this.memory.buffer,6144,256);
  private readonly dots = new Float64Array(this.memory.buffer,8192,256);
  private readonly score: (count:number)=>void;

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module,{personal:{memory:this.memory}});
    if (typeof instance.exports.score!=="function") throw Error("invalid personal SIMD module");
    this.score = instance.exports.score as (count:number)=>void;
  }

  prepare(q:Float32Array,steps:Float64Array) {
    // q' rounds each query component to 42 fractional bits. For 1024
    // coordinates ||q-q'|| <= 32*2^-43. Its contribution to the projection
    // is < 8e-12 for ||w|| < 2.002, inside the existing 1e-9 numerical guard.
    this.scales.set(steps);
    for (let i=0;i<q.length;i++) {
      const j=(i>>4)*48 + (i&1)*8 + ((i&15)>>1);
      let v=q[i];
      for (let k=0;k<3;k++) {
        v*=16384;
        const digit=Math.round(v);
        this.digits[j+k*16]=digit;
        v-=digit;
      }
    }
  }

  project(codes:Uint8Array, scales:Uint8Array, eligible:Uint8Array, count:number) {
    // A run contains only adjacent authorized dense rows. Ineligible rows
    // never enter Wasm, including holes left by an incremental deletion.
    let start=0;
    while (start<count) {
      let end=start+1;
      while (end<count && eligible[end]===eligible[end-1]+1) end++;
      const lo=eligible[start], hi=lo+end-start;
      this.data.set(codes.subarray(lo*512,hi*512),16384 + start*512);
      this.data.set(scales.subarray(lo*64,hi*64),147456 + start*64);
      start=end;
    }
    this.score(count);
    return this.dots;
  }

  clear() { this.data.fill(0); }
}

let installed: PersonalSimd|undefined;
export function installPersonalSimd(module:WebAssembly.Module|undefined) {
  installed=undefined;
  if (module) {
    try { installed=new PersonalSimd(module); }
    catch { return false; }
  }
  return !!installed;
}

export function personalSimd() { return installed; }
