// Phone vs desktop render settings.
//
// Phones get a lighter map: a lower pixel ratio that drops further if frames run slow, shadows
// drawn once instead of every frame, simpler far-away pines, and fewer skiers. Desktop keeps the
// full look. Force either with ?quality=low or ?quality=high.
const q = new URLSearchParams(location.search).get('quality');
const coarse = matchMedia('(pointer: coarse)').matches;
const small = Math.min(screen.width, screen.height) < 820; // phones and small tablets, in CSS px
export const LOW = q === 'low' || (q !== 'high' && coarse && small);

export const QUALITY = LOW ? {
  low: true,
  maxDpr: 1.5,          // phones are 3x; 1.5x is ~4x fewer pixels and still crisp
  minDpr: 1,            // adaptive resolution won't go below this
  shadowSize: 2048,
  staticShadows: true,  // the sun never moves; only cars cast moving shadows, and they don't here
  treeLodDist: 1400,    // pines farther than this (m) from the camera use the simple model
  peopleUnits: 600,     // ~800 people instead of ~1,800
} : {
  low: false,
  maxDpr: 2,
  minDpr: 2,
  shadowSize: 4096,
  staticShadows: false,
  treeLodDist: Infinity,
  peopleUnits: 1400,
};

// Adaptive resolution (phones only): steps the pixel ratio down when frames are slow and back
// up when there is headroom. Call tick(now) once per frame; it calls setDpr when it changes.
export function adaptiveDpr(setDpr, start) {
  let dpr = start, frames = 0, t0 = 0, cool = 0, ceil = QUALITY.maxDpr;
  return (now) => {
    if (QUALITY.maxDpr === QUALITY.minDpr) return;
    if (!t0) { t0 = now; return; }
    frames++;
    if (now - t0 < 1000) return;
    const ms = (now - t0) / frames;
    frames = 0; t0 = now;
    if (cool > 0) { cool--; return; } // let a change settle before judging it
    let next = dpr;
    if (ms > 24) { next = Math.max(QUALITY.minDpr, dpr - 0.25); ceil = next; } // under ~40 fps
    // Back up only when steady at 60 fps, and never to a ratio that was already too slow.
    else if (ms < 18) next = Math.min(ceil, dpr + 0.25);
    if (next !== dpr) { dpr = next; cool = 2; setDpr(dpr); }
  };
}
