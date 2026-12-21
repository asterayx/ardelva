// Shared deterministic dense fixture. No model or remote I/O.
import { VectorMath } from "../../src/memory/retrieval.ts";

export const dim = 1024, seed = 71933;
function noise(i) {
  let state = (seed ^ Math.imul(i+1,0x9e3779b9)) >>> 0;
  const v = new Float32Array(dim);
  for (let j=0;j<dim;j++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    v[j]=state / 0x80000000;
  }
  return VectorMath.normalized(v);
}

// 128 clusters of dense vectors with independent noise. Every other centroid
// has its dominant component in the second half of the vector.
const centers = Array.from({length:128},(_,i)=>{
  const v = noise(i);
  if (i%2) v[700+i]=1;
  return VectorMath.normalized(v);
});
export function point(i) {
  const center = centers[i%centers.length];
  const v = noise(1024+i);
  for(let j=0;j<dim;j++) v[j]+=center[j];
  return VectorMath.normalized(v);
}
export const query = i => {
  const v = noise(100_000+i);
  for(let j=0;j<dim;j++) v[j]=v[j]*0.25+centers[i][j];
  return VectorMath.normalized(v);
};
