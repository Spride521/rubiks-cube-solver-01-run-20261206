// Rubik's Cube solver: Herbert Kociemba's two-phase algorithm, written from scratch.
//
// One program answers 10 scrambled cubes (Kociemba facelet strings) in a single
// run, inside a 60 s wall budget shared by the whole set. Search is budgeted by
// counted nodes only: no wall clock, no randomness, so two runs write identical
// bytes. Move tables and pruning tables are built at startup by BFS; nothing is
// read from disk but /input, nothing is written but /output.
//
// Coordinates (all with the solved state at 0):
//   phase 1: corner twist (2187), edge flip (2048), slice-edge slots (495)
//   phase 2: corner permutation (40320), permutation of the 8 U/D edges (40320),
//            permutation of the 4 slice edges within their slots (24)
// Pruning tables: slice x twist, slice x flip (phase 1); edge-perm x slice-perm
// and corner-perm x slice-perm (phase 2), all BFS distances in the allowed moves.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FACES = 'URFDLB';

// The six face turns as cubie permutations and orientation deltas, in the order
// U, R, F, D, L, B (the kit's subject definition: generator/subject/cube.mjs).
// cp/co index corners URF UFL ULB UBR DFR DLF DBL DRB (0..7);
// ep/eo index edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Facelet positions (Kociemba order, faces U R F D L B, nine facelets each).
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The name of move number m (face x 3 + power: 0 quarter, 1 half, 2 counter). */
export const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

/** Parse a whitespace-separated move string into move numbers, or null. */
export function parseMoves(text) {
  const out = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const m = /^([URFDLB])([2']?)$/.exec(tok);
    if (m === null) return null;
    out.push(FACES.indexOf(m[1]) * 3 + (m[2] === '' ? 0 : m[2] === '2' ? 1 : 2));
  }
  return out;
}

/** A cube in cubie form: cp/co (8 corners), ep/eo (12 edges). */
export function makeCube(cp, co, ep, eo) {
  return {
    cp: cp ?? [0, 1, 2, 3, 4, 5, 6, 7],
    co: co ?? [0, 0, 0, 0, 0, 0, 0, 0],
    ep: ep ?? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: eo ?? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

/** Apply one quarter turn of face f to a cubie state, in place. */
function quarterTurn(c, f) {
  const m = BASIC[f];
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = c.cp[from];
    co[to] = (c.co[from] + m.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = c.ep[from];
    eo[to] = (c.eo[from] + m.eo[to]) % 2;
  }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}

/** Apply move number m to a cubie state, in place. */
export function applyMove(c, m) {
  const reps = (m % 3) + 1;
  for (let k = 0; k < reps; k++) quarterTurn(c, (m / 3) | 0);
  return c;
}

/** Apply a list of move numbers to a cubie state, in place. */
export function applyMoves(c, moves) {
  for (const m of moves) applyMove(c, m);
  return c;
}

/** The cube a 54-letter facelet string names, or null when it names no cube. */
export function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = makeCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  // Legality: a facelet string can name an unreachable cubie state even when
  // every cubie is unique, because the encoders drop the last orientation
  // digit. Reject it here instead of searching a cube that cannot be solved:
  // the corner twist sum must be 0 mod 3, the edge flip sum 0 mod 2, and the
  // corner and edge permutations must have the same parity.
  let twistSum = 0;
  for (let i = 0; i < 8; i++) twistSum += c.co[i];
  if (twistSum % 3 !== 0) return null;
  let flipSum = 0;
  for (let i = 0; i < 12; i++) flipSum += c.eo[i];
  if (flipSum % 2 !== 0) return null;
  let cpParity = 0;
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (c.cp[j] < c.cp[i]) cpParity ^= 1;
  let epParity = 0;
  for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) if (c.ep[j] < c.ep[i]) epParity ^= 1;
  if (cpParity !== epParity) return null;
  return c;
}

/** The facelet string of a cubie state. */
export function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

// ---------------------------------------------------------------------------
// Coordinates. Every coordinate is 0 on the solved state.
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// Binomial coefficient C(n, k); 0 outside the triangle.
function C(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Corner twist: base-3 number of co[0..6]; co[7] follows from the twist sum.
export function twistOf(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
export function coOf(t, co) {
  let s = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
}

// Edge flip: base-2 number of eo[0..10]; eo[11] follows from the flip parity.
export function flipOf(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
export function eoOf(f, eo) {
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = (f >> (10 - i)) & 1; s += eo[i]; }
  eo[11] = s % 2;
}

// Slice coordinate: combination rank of the slots holding the four slice edges
// (FR FL BL BR, ids 8..11). Ranked from the far end so the solved state, with
// the slice edges in slots 8..11, is 0: with the slice slots p0<p1<p2<p3 and
// r_j = 11 - p_{3-j}, the coordinate is C(r0,1)+C(r1,2)+C(r2,3)+C(r3,4).
export function sliceOf(ep) {
  const p = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return C(11 - p[3], 1) + C(11 - p[2], 2) + C(11 - p[1], 3) + C(11 - p[0], 4);
}
export function sliceSlots(coord, p) {
  // Unrank: find r3, r2, r1, r0, then p[3-j] = 11 - r_j.
  let c = coord;
  let r = 11;
  while (C(r, 4) > c) r--;
  p[0] = 11 - r; c -= C(r, 4);
  r--;
  while (C(r, 3) > c) r--;
  p[1] = 11 - r; c -= C(r, 3);
  r--;
  while (C(r, 2) > c) r--;
  p[2] = 11 - r; c -= C(r, 2);
  r--;
  while (C(r, 1) > c) r--;
  p[3] = 11 - r;
}

// Corner permutation: Lehmer code of cp[0..7].
export function cpOf(cp) {
  let c = 0;
  for (let i = 0; i < 8; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) cnt++;
    c += cnt * FACT[7 - i];
  }
  return c;
}
export function cpFrom(c, cp) {
  const rem = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const q = (c / f) | 0;
    c %= f;
    cp[i] = rem.splice(q, 1)[0];
  }
}

// Permutation of the eight U/D edges (ids 0..7) over slots 0..7: Lehmer code.
export function ep8Of(ep) {
  let c = 0;
  for (let i = 0; i < 8; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 8; j++) if (ep[j] < ep[i]) cnt++;
    c += cnt * FACT[7 - i];
  }
  return c;
}
export function ep8From(c, ep) {
  const rem = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const q = (c / f) | 0;
    c %= f;
    ep[i] = rem.splice(q, 1)[0];
  }
}

// Slice permutation: Lehmer code of the four slice edges over slots 8..11.
export function spOf(ep) {
  let c = 0;
  for (let i = 0; i < 4; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 4; j++) if (ep[8 + j] < ep[8 + i]) cnt++;
    c += cnt * FACT[3 - i];
  }
  return c;
}
export function spFrom(c, ep) {
  const rem = [8, 9, 10, 11];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const q = (c / f) | 0;
    c %= f;
    ep[8 + i] = rem.splice(q, 1)[0];
  }
}

// ---------------------------------------------------------------------------
// Move tables and pruning tables, built once at startup by BFS.
// ---------------------------------------------------------------------------

// Move tables: index [coord * 18 + move] for phase 1, [coord * 10 + p2move]
// for phase 2 (phase-2 moves only: U U2 U' D D2 D' R2 F2 L2 B2).
export let twistMove, flipMove, sliceMove, cpMove, ep8Move, spMove;
// Pruning tables (BFS distances, -1 = unreachable coordinate pair).
export let sliceTwistPrun, sliceFlipPrun, eSlicePrun, cSlicePrun;

/** Phase-2 moves, as move numbers. */
export const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

// Scratch cubie arrays reused by table generation (no allocation in loops).
const _co = new Array(8); const _co2 = new Array(8); const _coT = new Array(8);
const _eo = new Array(12); const _eo2 = new Array(12); const _eoT = new Array(12);
const _cp = new Array(8); const _cp2 = new Array(8); const _cpT = new Array(8);
const _ep = new Array(12); const _ep2 = new Array(12); const _epT = new Array(12);

// Apply one quarter turn of face f to a corner-orientation array, in place.
function coQuarter(co, f) {
  const m = BASIC[f];
  for (let to = 0; to < 8; to++) _coT[to] = (co[m.cp[to]] + m.co[to]) % 3;
  for (let to = 0; to < 8; to++) co[to] = _coT[to];
}
// Apply one quarter turn of face f to an edge-orientation array, in place.
function eoQuarter(eo, f) {
  const m = BASIC[f];
  for (let to = 0; to < 12; to++) _eoT[to] = (eo[m.ep[to]] + m.eo[to]) % 2;
  for (let to = 0; to < 12; to++) eo[to] = _eoT[to];
}
// Apply one quarter turn of face f to a corner-permutation array, in place.
function cpQuarter(cp, f) {
  const m = BASIC[f];
  for (let to = 0; to < 8; to++) _cpT[to] = cp[m.cp[to]];
  for (let to = 0; to < 8; to++) cp[to] = _cpT[to];
}
// Apply one quarter turn of face f to an edge-permutation array, in place.
function epQuarter(ep, f) {
  const m = BASIC[f];
  for (let to = 0; to < 12; to++) _epT[to] = ep[m.ep[to]];
  for (let to = 0; to < 12; to++) ep[to] = _epT[to];
}

function buildMoveTables() {
  twistMove = new Uint16Array(2187 * 18);
  flipMove = new Uint16Array(2048 * 18);
  sliceMove = new Uint16Array(495 * 18);
  cpMove = new Uint16Array(40320 * 18);
  ep8Move = new Uint16Array(40320 * 10);
  spMove = new Uint16Array(24 * 10);
  const p = [0, 0, 0, 0];

  for (let t = 0; t < 2187; t++) {
    coOf(t, _co);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 8; i++) _co2[i] = _co[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) coQuarter(_co2, (m / 3) | 0);
      twistMove[t * 18 + m] = twistOf(_co2);
    }
  }
  for (let f = 0; f < 2048; f++) {
    eoOf(f, _eo);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 12; i++) _eo2[i] = _eo[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) eoQuarter(_eo2, (m / 3) | 0);
      flipMove[f * 18 + m] = flipOf(_eo2);
    }
  }
  for (let s = 0; s < 495; s++) {
    sliceSlots(s, p);
    // Representative: slice edges 8..11 at slots p[0..3], other edges 0..7 in order.
    let nxt = 0;
    for (let i = 0; i < 12; i++) {
      if (i === p[0] || i === p[1] || i === p[2] || i === p[3]) _ep[i] = 8 + (i === p[0] ? 0 : i === p[1] ? 1 : i === p[2] ? 2 : 3);
      else _ep[i] = nxt++;
    }
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 12; i++) _ep2[i] = _ep[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) epQuarter(_ep2, (m / 3) | 0);
      sliceMove[s * 18 + m] = sliceOf(_ep2);
    }
  }
  for (let c = 0; c < 40320; c++) {
    cpFrom(c, _cp);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 8; i++) _cp2[i] = _cp[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) cpQuarter(_cp2, (m / 3) | 0);
      cpMove[c * 18 + m] = cpOf(_cp2);
    }
  }
  for (let e = 0; e < 40320; e++) {
    ep8From(e, _ep);
    _ep[8] = 8; _ep[9] = 9; _ep[10] = 10; _ep[11] = 11;
    for (let pm = 0; pm < 10; pm++) {
      const m = P2_MOVES[pm];
      for (let i = 0; i < 12; i++) _ep2[i] = _ep[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) epQuarter(_ep2, (m / 3) | 0);
      ep8Move[e * 10 + pm] = ep8Of(_ep2);
    }
  }
  for (let s = 0; s < 24; s++) {
    for (let i = 0; i < 8; i++) _ep[i] = i;
    spFrom(s, _ep);
    for (let pm = 0; pm < 10; pm++) {
      const m = P2_MOVES[pm];
      for (let i = 0; i < 12; i++) _ep2[i] = _ep[i];
      const reps = (m % 3) + 1;
      for (let k = 0; k < reps; k++) epQuarter(_ep2, (m / 3) | 0);
      spMove[s * 10 + pm] = spOf(_ep2);
    }
  }
}

// BFS over a combined coordinate; `next(state, move)` returns the next state.
function bfsPruning(nStates, nMoves, next) {
  const prun = new Int8Array(nStates);
  prun.fill(-1);
  const queue = new Int32Array(nStates);
  prun[0] = 0;
  queue[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = queue[head++];
    const d = prun[s];
    for (let m = 0; m < nMoves; m++) {
      const ns = next(s, m);
      if (prun[ns] === -1) {
        prun[ns] = d + 1;
        queue[tail++] = ns;
      }
    }
  }
  return prun;
}

function buildPruningTables() {
  sliceTwistPrun = bfsPruning(495 * 2187, 18, (s, m) => {
    const sl = (s / 2187) | 0, tw = s % 2187;
    return sliceMove[sl * 18 + m] * 2187 + twistMove[tw * 18 + m];
  });
  sliceFlipPrun = bfsPruning(495 * 2048, 18, (s, m) => {
    const sl = (s / 2048) | 0, fl = s % 2048;
    return sliceMove[sl * 18 + m] * 2048 + flipMove[fl * 18 + m];
  });
  eSlicePrun = bfsPruning(40320 * 24, 10, (s, pm) => {
    const e = (s / 24) | 0, sp = s % 24;
    return ep8Move[e * 10 + pm] * 24 + spMove[sp * 10 + pm];
  });
  cSlicePrun = bfsPruning(40320 * 24, 10, (s, pm) => {
    const c = (s / 24) | 0, sp = s % 24;
    return cpMove[c * 18 + P2_MOVES[pm]] * 24 + spMove[sp * 10 + pm];
  });
}

export function buildTables() {
  buildMoveTables();
  buildPruningTables();
}

// ---------------------------------------------------------------------------
// Search: phase-1 IDA* into the subgroup, phase-2 IDA* to solved.
// Budgets are counted nodes only: no clock, no randomness, fully deterministic.
// ---------------------------------------------------------------------------

// Six rotations of the face order; each cube (and each pass) tries its moves
// in a different order, so different phase-1 solutions are found first.
const FACE_ORDERS = [
  [0, 1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 0], [2, 3, 4, 5, 0, 1],
  [3, 4, 5, 0, 1, 2], [4, 5, 0, 1, 2, 3], [5, 0, 1, 2, 3, 4],
];
function moveOrderFor(rotation) {
  const faces = FACE_ORDERS[rotation % 6];
  const order = [];
  for (const f of faces) for (const p of [0, 2, 1]) order.push(f * 3 + p);
  return order;
}

function h1(tw, fl, sl) {
  const a = sliceTwistPrun[sl * 2187 + tw];
  const b = sliceFlipPrun[sl * 2048 + fl];
  return a > b ? a : b;
}
function h2(cp, ep8, sp) {
  const a = eSlicePrun[ep8 * 24 + sp];
  const b = cSlicePrun[cp * 24 + sp];
  return a > b ? a : b;
}

// Search state, reset for every cube.
let nodeCount = 0;
let nodeLimit = 0;
let aborted = false;
let bestLen = Infinity;
let bestMoves = null;
// Stop target for this cube (the earlyStop of solveCube): once a solution
// of this length or shorter is found, enumeration stops right away, inside
// the phase-1 level, instead of finishing the level first.
let stopTarget = Infinity;
let stopHit = false;
let p1Found = 0;
let p1Cap = 200;
let curOrder = null;
let initCube = null;
const curPath1 = new Int8Array(16);
const curPath2 = new Int8Array(20);

/** Skip a move that repeats the last face, or that is the low face of an
 * opposite-face pair after the high one (U/D, R/L, F/B commute, so one order
 * reaches every state). */
function skipMove(face, lastFace) {
  if (face === lastFace) return true;
  if (lastFace >= 0 && ((face + 3) % 6) === lastFace && face < lastFace) return true;
  return false;
}

// Phase-2 IDA*: returns the depth at which the cube is solved, or -1.
function dfs2(cp, ep8, sp, depth, maxDepth, lastFace) {
  if (aborted) return -1;
  nodeCount++;
  if (nodeCount >= nodeLimit) { aborted = true; return -1; }
  if (cp === 0 && ep8 === 0 && sp === 0) return depth;
  if (depth === maxDepth) return -1;
  if (depth + h2(cp, ep8, sp) > maxDepth) return -1;
  for (let oi = 0; oi < 10; oi++) {
    const m = P2_MOVES[oi];
    const face = (m / 3) | 0;
    if (skipMove(face, lastFace)) continue;
    curPath2[depth] = m;
    const r = dfs2(cpMove[cp * 18 + m], ep8Move[ep8 * 10 + oi], spMove[sp * 10 + oi], depth + 1, maxDepth, face);
    if (r >= 0) return r;
    if (aborted) return -1;
  }
  return -1;
}

// Try to complete a phase-1 solution of length d1 (path in curPath1).
function tryPhase2(d1) {
  if (stopHit) return;
  p1Found++;
  const c = makeCube(initCube.cp.slice(), initCube.co.slice(), initCube.ep.slice(), initCube.eo.slice());
  for (let i = 0; i < d1; i++) applyMove(c, curPath1[i]);
  const cp = cpOf(c.cp), ep8 = ep8Of(c.ep), sp = spOf(c.ep);
  const lb2 = h2(cp, ep8, sp);
  if (d1 + lb2 >= bestLen) return;
  const maxD2 = bestLen === Infinity ? 18 : Math.min(18, bestLen - 1 - d1);
  for (let d2 = lb2; d2 <= maxD2; d2++) {
    if (aborted) return;
    const found = dfs2(cp, ep8, sp, 0, d2, -1);
    if (found >= 0) {
      bestLen = d1 + found;
      bestMoves = [];
      for (let i = 0; i < d1; i++) bestMoves.push(curPath1[i]);
      for (let i = 0; i < found; i++) bestMoves.push(curPath2[i]);
      // A qualifying solution: stop the whole phase-1 enumeration now,
      // instead of finishing this depth level first.
      if (bestLen <= stopTarget) stopHit = true;
      return;
    }
  }
}

// Phase-1 IDA*: enumerate subgroup solutions of exactly maxDepth.
function dfs1(tw, fl, sl, depth, maxDepth, lastFace) {
  if (aborted || stopHit || p1Found >= p1Cap) return;
  nodeCount++;
  if (nodeCount >= nodeLimit) { aborted = true; return; }
  if (depth === maxDepth) {
    if (tw === 0 && fl === 0 && sl === 0) tryPhase2(depth);
    return;
  }
  if (depth + h1(tw, fl, sl) > maxDepth) return;
  const twB = tw * 18, flB = fl * 18, slB = sl * 18;
  for (let oi = 0; oi < 18; oi++) {
    const m = curOrder[oi];
    const face = (m / 3) | 0;
    if (skipMove(face, lastFace)) continue;
    curPath1[depth] = m;
    dfs1(twistMove[twB + m], flipMove[flB + m], sliceMove[slB + m], depth + 1, maxDepth, face);
    if (aborted || stopHit || p1Found >= p1Cap) return;
  }
}

const MAX_D1 = 13;

/**
 * Solve one cube within a node budget. `incumbent` (if any) is the best
 * solution so far; only a strictly shorter one replaces it. `earlyStop`
 * ends the search once a solution of that length or shorter is found.
 * Returns { moves, nodes }.
 */
export function solveCube(cube, budget, rotation, earlyStop, incumbent, maxD1, cap) {
  initCube = cube;
  bestLen = incumbent ? incumbent.length : Infinity;
  bestMoves = incumbent ? incumbent.slice() : null;
  nodeCount = 0;
  nodeLimit = budget;
  aborted = false;
  stopTarget = earlyStop;
  stopHit = false;
  p1Cap = cap ?? 200;
  curOrder = moveOrderFor(rotation);
  const tw0 = twistOf(cube.co), fl0 = flipOf(cube.eo), sl0 = sliceOf(cube.ep);
  const lb1 = h1(tw0, fl0, sl0);
  const d1Max = maxD1 ?? MAX_D1;
  for (let d1 = lb1; d1 <= d1Max; d1++) {
    if (aborted || stopHit) break;
    p1Found = 0;
    dfs1(tw0, fl0, sl0, 0, d1, -1);
    if (bestMoves !== null && bestLen <= earlyStop) break;
  }
  return { moves: bestMoves, nodes: nodeCount };
}

// ---------------------------------------------------------------------------
// Driver: one run answers the whole set, budgeted by nodes, never by time.
// The shared 300M-node pool is spent in order: a first solution for every
// cube, rescue of any cube still unsolved, shortening of long solutions
// (holding a rescue reserve back), and a last-resort rescue from whatever
// is left. Every allocation is capped by the pool that remains, so the run
// can never exceed 300M counted nodes. Every candidate solution is replayed
// on its cube and only a verified one is written.
// ---------------------------------------------------------------------------

const TOTAL_NODES = 300000000; // hard cap on counted nodes for the whole run
const FIRST_CAP = 10000000; // per-cube budget for a first solution (practice: ~7.5M for all ten)
const PER_CUBE_CAP = 30000000; // per-cube budget for a rescue or shortening pass
const ANY_LENGTH = 99; // early-stop target: accept the first solution found, any length
const P1_CAP = 10000; // phase-1 solutions tried per depth (tuned on practice)

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  buildTables();
  const ids = readdirSync(I).sort();
  const cubes = ids.map((id, i) => {
    const cube = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    return { id, index: i, cube };
  });
  const results = new Map();
  let used = 0;
  // Nodes left in the shared pool. Every pass below allocates at most this
  // much, so the whole run stays within TOTAL_NODES by construction: no
  // per-cube floor is ever added on top of the pool.
  const remaining = () => TOTAL_NODES - used;
  // Pass 1: a first solution for every cube. Cheap on practice (~7.5M nodes
  // for all ten when any length is accepted): accept the first solution
  // found, whatever its length, so no cube is left without an answer while
  // others are shortened. (Rotation offset +1: this assignment scored
  // highest on the practice set.)
  for (const item of cubes) {
    if (remaining() <= 0) break;
    const r = solveCube(item.cube, Math.min(FIRST_CAP, remaining()), (item.index + 1) % 6, ANY_LENGTH, null, undefined, P1_CAP);
    used += r.nodes;
    results.set(item.id, r.moves);
  }
  // Pass 2: rescue any cube still without a solution, from the pool, with a
  // different move order and a deeper phase-1 cap.
  let needy = cubes.filter((item) => results.get(item.id) === null);
  if (needy.length > 0 && remaining() > 0) {
    const per = Math.min(PER_CUBE_CAP, Math.floor(remaining() / needy.length));
    if (per > 0) {
      for (const item of needy) {
        const r = solveCube(item.cube, per, (item.index + 2) % 6, ANY_LENGTH, null, 14, P1_CAP);
        used += r.nodes;
        results.set(item.id, r.moves);
      }
    }
  }
  // Pass 3: shorten every solution still above 14 moves with what is left
  // of the pool, a different move order, keeping the incumbent. The stop
  // target is 14 because a 14-move solution always scores 1,000 (par is at
  // most 16), so there is nothing better to look for; cubes that cannot
  // reach 14 simply use their whole budget looking for the shortest they
  // can find. A rescue reserve (30M per still-unsolved cube) is held back
  // for pass 4, so shortening can never starve a rescue.
  needy = cubes.filter((item) => {
    const m = results.get(item.id);
    return m !== null && m.length > 14;
  });
  const nullCount = cubes.filter((item) => results.get(item.id) === null).length;
  const spendable = Math.max(0, remaining() - PER_CUBE_CAP * nullCount);
  if (needy.length > 0 && spendable > 0) {
    const per = Math.min(PER_CUBE_CAP, Math.floor(spendable / needy.length));
    if (per > 0) {
      for (const item of needy) {
        // Same rotation assignment as pass 1 (the tuned one: it found the
        // 20-move i006 solution the other rotations missed within budget).
        const r = solveCube(item.cube, per, (item.index + 1) % 6, 14, results.get(item.id), undefined, P1_CAP);
        used += r.nodes;
        results.set(item.id, r.moves);
      }
    }
  }
  // Pass 4: last resort for any cube still unsolved: the whole remaining
  // pool, split evenly, a different move order. Strictly pool-limited, so
  // the 300M cap can never be exceeded.
  needy = cubes.filter((item) => results.get(item.id) === null);
  if (needy.length > 0 && remaining() > 0) {
    const per = Math.floor(remaining() / needy.length);
    if (per > 0) {
      for (const item of needy) {
        const r = solveCube(item.cube, per, (item.index + 5) % 6, ANY_LENGTH, null, 14, P1_CAP);
        used += r.nodes;
        results.set(item.id, r.moves);
      }
    }
  }
  // Write: every candidate is replayed on its original cube and only a
  // verified solution is written. A null (no solution found) is written as
  // an empty line, explicitly, and reported on stderr: it scores 0, and
  // must never be confused with a verified solution.
  for (const item of cubes) {
    let moves = results.get(item.id) ?? null;
    if (moves !== null) {
      const replay = makeCube(item.cube.cp.slice(), item.cube.co.slice(), item.cube.ep.slice(), item.cube.eo.slice());
      applyMoves(replay, moves);
      if (!isSolved(replay)) {
        console.error(`UNVERIFIED ${item.id}: candidate does not solve the cube; writing empty`);
        moves = null;
      }
    } else {
      console.error(`UNSOLVED ${item.id}: no solution found within the node budget; writing empty`);
    }
    mkdirSync(join(O, item.id), { recursive: true });
    writeFileSync(join(O, item.id, 'solution.txt'), moves === null ? '\n' : moves.map(moveName).join(' ') + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
