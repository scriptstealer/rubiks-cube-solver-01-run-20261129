// Rubik's Cube solver — my own implementation of Herbert Kociemba's two-phase
// algorithm, written from scratch for this bounty.
//
// Idea: a scrambled cube is solved in two phases. Phase 1 turns the cube (with
// any of the 18 face moves) into the subgroup where every corner and edge is
// oriented and the four middle-slice edges sit in the middle slice. Phase 2
// finishes it using only quarter turns of U/D and half turns of R/L/F/B, which
// keep the cube inside that subgroup. Both phases are iterative-deepening
// searches guided by pruning tables (exact lower bounds) built once at
// startup by breadth-first search. The search is driven by a node budget, so
// it is deterministic: the same input always yields the same bytes, and it
// never reads the clock.
//
// The search keeps going after its first solution and keeps the shortest one
// it finds inside the budget (up to 22 moves), which is what beats a solver
// that stops at its first answer.
//
// Run: node main.ts — reads /input/<id>/cube.txt (or MAKEFUN_INPUT_DIR) and
// writes /output/<id>/solution.txt (or MAKEFUN_OUTPUT_DIR). Node 22,
// standard library only, no network, no files outside the entry.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ the cube

// Faces in Kociemba order; a move number is face * 3 + power (0 quarter turn,
// 1 half turn, 2 counter-quarter). The six quarter turns as cubie maps: for
// each destination slot, which cubie moves there and how its orientation
// changes. Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7); edges UR UF UL UB
// DR DF DL DB FR FL BL BR (0..11).
const FACE_NAMES = 'URFDLB';
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Facelet slots of each corner / edge in the 54-letter Kociemba string.
// f(face, n) = 9 * faceIndex + n - 1; the net is drawn with U on top, F below
// it, and D at the bottom, faces read row by row from outside.
const slot = (face, n) => 9 * FACE_NAMES.indexOf(face) + n - 1;
const CORNER_SLOTS = [
  [slot('U', 9), slot('R', 1), slot('F', 3)],
  [slot('U', 7), slot('F', 1), slot('L', 3)],
  [slot('U', 1), slot('L', 1), slot('B', 3)],
  [slot('U', 3), slot('B', 1), slot('R', 3)],
  [slot('D', 3), slot('F', 9), slot('R', 7)],
  [slot('D', 1), slot('L', 9), slot('F', 7)],
  [slot('D', 7), slot('B', 9), slot('L', 7)],
  [slot('D', 9), slot('R', 9), slot('B', 7)],
];
const EDGE_SLOTS = [
  [slot('U', 6), slot('R', 2)],
  [slot('U', 8), slot('F', 2)],
  [slot('U', 4), slot('L', 2)],
  [slot('U', 2), slot('B', 2)],
  [slot('D', 6), slot('R', 8)],
  [slot('D', 2), slot('F', 8)],
  [slot('D', 4), slot('L', 8)],
  [slot('D', 8), slot('B', 8)],
  [slot('F', 6), slot('R', 4)],
  [slot('F', 4), slot('L', 6)],
  [slot('B', 6), slot('L', 4)],
  [slot('B', 4), slot('R', 6)],
];
const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// A cube: cp/co for corners, ep/eo for edges. Identity when built empty.
class Cube {
  constructor() {
    this.cp = [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  // Multiply by a quarter turn: new[dest] = old[move.cp[dest]], orientation added.
  turnFace(face) {
    const m = QUARTER[face];
    const cp = new Array(8);
    const co = new Array(8);
    for (let i = 0; i < 8; i++) {
      cp[i] = this.cp[m.cp[i]];
      co[i] = (this.co[m.cp[i]] + m.co[i]) % 3;
    }
    const ep = new Array(12);
    const eo = new Array(12);
    for (let i = 0; i < 12; i++) {
      ep[i] = this.ep[m.ep[i]];
      eo[i] = (this.eo[m.ep[i]] + m.eo[i]) % 2;
    }
    this.cp = cp;
    this.co = co;
    this.ep = ep;
    this.eo = eo;
    return this;
  }
  // Move number m: face * 3 + power; apply the quarter turn power + 1 times.
  turn(m) {
    const n = (m % 3) + 1;
    for (let k = 0; k < n; k++) this.turnFace((m / 3) | 0);
    return this;
  }
  // The facelet string this cube names, or null when the string names no cube.
  static fromFacelets(s) {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACE_NAMES[i]) return null;
    const c = new Cube();
    const seenC = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_SLOTS[i][ori]] !== 'U' && s[CORNER_SLOTS[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const j = CORNER_NAMES.findIndex(
        (cc) => cc[0] === s[CORNER_SLOTS[i][ori]] && cc[1] === s[CORNER_SLOTS[i][(ori + 1) % 3]] && cc[2] === s[CORNER_SLOTS[i][(ori + 2) % 3]],
      );
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j;
      c.co[i] = ori;
    }
    const seenE = new Set();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_SLOTS[i][0]];
      const b = s[EDGE_SLOTS[i][1]];
      let j = EDGE_NAMES.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_NAMES.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j;
      c.eo[i] = o;
    }
    return c;
  }
}

const moveName = (m) => FACE_NAMES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ------------------------------------------------------------------ combinatorics

const CNK = Array.from({ length: 13 }, (_, n) => {
  const row = new Array(13).fill(0);
  row[0] = 1;
  for (let k = 1; k <= n; k++) row[k] = (row[k - 1] * (n - k + 1)) / k;
  return row;
});
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// Lehmer code of an ordering (values a permutation of 0..n-1), and its inverse.
const permRank = (order) => {
  let r = 0;
  for (let i = 0; i < order.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < order.length; j++) if (order[j] < order[i]) smaller++;
    r += smaller * FACT[order.length - 1 - i];
  }
  return r;
};
const permUnrank = (rank, n) => {
  const pool = Array.from({ length: n }, (_, i) => i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const k = (rank / f) | 0;
    rank -= k * f;
    out[i] = pool.splice(k, 1)[0];
  }
  return out;
};

// Co-lexicographic rank of sorted positions p[0] < ... < p[k-1] (< n), and inverse.
const combRank = (p) => {
  let r = 0;
  for (let i = 0; i < p.length; i++) r += CNK[p[i]][i + 1];
  return r;
};
const combUnrank = (rank, k, n) => {
  const p = new Array(k);
  for (let i = k - 1; i >= 0; i--) {
    let v = n - 1;
    while (CNK[v][i + 1] > rank) v--;
    p[i] = v;
    rank -= CNK[v][i + 1];
  }
  return p;
};

// ------------------------------------------------------------------ coordinates
// twist 0..2186: corner orientations as a base-3 number (first seven corners).
// flip 0..2047: edge orientations as a base-2 number (first eleven edges).
// slice 0..494: where the four middle-slice edges sit, ranked from the D end
//   so that 0 means they sit exactly in the middle slice.
// slicePerm 0..23: the order of those four edges (FRtoBR = slice * 24 + perm).
// urf 0..20159: corners URF..DLF — their positions among the 8 (rank 0..27)
//   times their order (0..719). urtoDF 0..20159: edges UR..DF the same way.
// urtoUL / ubtoDF 0..1319: edges UR..UL / UB..DF, positions among the 12
//   (rank) times their order. parity 0/1: corner permutation parity.

const coord = {
  twist(c) {
    let v = 0;
    for (let i = 0; i < 7; i++) v = 3 * v + c.co[i];
    return v;
  },
  flip(c) {
    let v = 0;
    for (let i = 0; i < 11; i++) v = 2 * v + c.eo[i];
    return v;
  },
  slice(c) {
    const p = [];
    for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) p.push(i);
    return combRank(p.map((x, i) => 11 - p[3 - i]));
  },
  slicePerm(c) {
    const order = [];
    for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) order.push(c.ep[i] - 8);
    return permRank(order);
  },
  frtoBR(c) {
    return coord.slice(c) * 24 + coord.slicePerm(c);
  },
  urf(c) {
    const pos = [];
    const order = [];
    for (let i = 0; i < 8; i++) if (c.cp[i] <= 5) { pos.push(i); order.push(c.cp[i]); }
    return combRank(pos) * 720 + permRank(order);
  },
  urtoDF(c) {
    const pos = [];
    const order = [];
    for (let i = 0; i < 12; i++) if (c.ep[i] <= 5) { pos.push(i); order.push(c.ep[i]); }
    return combRank(pos) * 720 + permRank(order);
  },
  urtoUL(c) {
    const pos = [];
    const order = [];
    for (let i = 0; i < 12; i++) if (c.ep[i] <= 2) { pos.push(i); order.push(c.ep[i]); }
    return combRank(pos) * 6 + permRank(order);
  },
  ubtoDF(c) {
    const pos = [];
    const order = [];
    for (let i = 0; i < 12; i++) if (c.ep[i] >= 3 && c.ep[i] <= 5) { pos.push(i); order.push(c.ep[i] - 3); }
    return combRank(pos) * 6 + permRank(order);
  },
  parity(c) {
    let s = 0;
    for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
    return s % 2;
  },
};

// Representative cubes: a cube whose coordinate is `index` and which is the
// identity everywhere else, so a move table can be built by turning it.
function setCoord(c, which, index) {
  if (which === 'twist') {
    let v = index;
    let sum = 0;
    for (let i = 6; i >= 0; i--) {
      c.co[i] = v % 3;
      sum += c.co[i];
      v = (v / 3) | 0;
    }
    c.co[7] = (3 - (sum % 3)) % 3;
  } else if (which === 'flip') {
    let v = index;
    let sum = 0;
    for (let i = 10; i >= 0; i--) {
      c.eo[i] = v % 2;
      sum += c.eo[i];
      v = (v / 2) | 0;
    }
    c.eo[11] = sum % 2;
  } else if (which === 'frtoBR') {
    const slice = (index / 24) | 0;
    const perm = index % 24;
    const q = combUnrank(slice, 4, 12);
    const p = q.map((_, i) => 11 - q[3 - i]);
    const order = permUnrank(perm, 4);
    const rest = [0, 1, 2, 3, 4, 5, 6, 7];
    for (let i = 0; i < 12; i++) c.ep[i] = -1;
    for (let j = 0; j < 4; j++) c.ep[p[j]] = order[j] + 8;
    for (let i = 0; i < 12; i++) if (c.ep[i] === -1) c.ep[i] = rest.shift();
  } else if (which === 'urf') {
    const rank = (index / 720) | 0;
    const order = permUnrank(index % 720, 6);
    const pos = combUnrank(rank, 6, 8);
    const rest = [6, 7];
    for (let i = 0; i < 8; i++) c.cp[i] = -1;
    for (let j = 0; j < 6; j++) c.cp[pos[j]] = order[j];
    for (let i = 0; i < 8; i++) if (c.cp[i] === -1) c.cp[i] = rest.shift();
  } else if (which === 'urtoDF') {
    const rank = (index / 720) | 0;
    const order = permUnrank(index % 720, 6);
    const pos = combUnrank(rank, 6, 12);
    const rest = [6, 7, 8, 9, 10, 11];
    for (let i = 0; i < 12; i++) c.ep[i] = -1;
    for (let j = 0; j < 6; j++) c.ep[pos[j]] = order[j];
    for (let i = 0; i < 12; i++) if (c.ep[i] === -1) c.ep[i] = rest.shift();
  } else if (which === 'urtoUL') {
    const rank = (index / 6) | 0;
    const order = permUnrank(index % 6, 3);
    const pos = combUnrank(rank, 3, 12);
    const rest = [3, 4, 5, 6, 7, 8, 9, 10, 11];
    for (let i = 0; i < 12; i++) c.ep[i] = -1;
    for (let j = 0; j < 3; j++) c.ep[pos[j]] = order[j];
    for (let i = 0; i < 12; i++) if (c.ep[i] === -1) c.ep[i] = rest.shift();
  } else if (which === 'ubtoDF') {
    const rank = (index / 6) | 0;
    const order = permUnrank(index % 6, 3);
    const pos = combUnrank(rank, 3, 12);
    const rest = [0, 1, 2, 6, 7, 8, 9, 10, 11];
    for (let i = 0; i < 12; i++) c.ep[i] = -1;
    for (let j = 0; j < 3; j++) c.ep[pos[j]] = order[j] + 3;
    for (let i = 0; i < 12; i++) if (c.ep[i] === -1) c.ep[i] = rest.shift();
  }
  return c;
}

// ------------------------------------------------------------------ tables

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_SLICE = 495;
const N_FRTOBR = 11880;
const N_URF = 20160;
const N_URTODF = 20160;
const N_URTOUL = 1320;
const N_UBTODF = 1320;

// Phase 2 moves: U U2 U' R2 F2 D D2 D' L2 B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// Moves allowed after a move of face `last` (6 = none yet): never the same
// face twice running, and of an opposite pair only the first face then the
// second (U then D, never D then U; same for R/L and F/B).
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++) {
    if (last !== 6 && (face === last || face === last - 3)) continue;
    for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  }
  return out;
});
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3)),
);

// A quarter turn flips corner parity; a half turn does not.
const parityAfter = (parity, m) => (m % 3 === 1 ? parity : 1 - parity);

let T = null;

function buildMoveTable(which, size) {
  const table = new Int32Array(size * 18);
  for (let i = 0; i < size; i++) {
    const cube = setCoord(new Cube(), which, i);
    for (let face = 0; face < 6; face++) {
      for (let p = 0; p < 3; p++) {
        cube.turn(face * 3);
        const v = coord[which](cube);
        table[i * 18 + face * 3 + p] = v < size ? v : 0;
      }
      cube.turn(face * 3); // fourth quarter turn: back to the representative
    }
  }
  return table;
}

// Breadth-first pruning table: table[i] = fewest moves from state i to 0.
// `next(i, m)` gives the state after move m; only the given moves are used.
function buildPruneTable(size, moves, next) {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  let done = 1;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    for (const m of moves) {
      const j = next(i, m);
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
        if (++done === size) return table;
      }
    }
  }
  return table;
}

function initTables() {
  if (T) return;
  const twist = buildMoveTable('twist', N_TWIST);
  const flip = buildMoveTable('flip', N_FLIP);
  const frtoBR = buildMoveTable('frtoBR', N_FRTOBR);
  const urf = buildMoveTable('urf', N_URF);
  const urtoDF = buildMoveTable('urtoDF', N_URTODF);
  const urtoUL = buildMoveTable('urtoUL', N_URTOUL);
  const ubtoDF = buildMoveTable('ubtoDF', N_UBTODF);
  // Merging the two halves of the UD edges: which URtoDF index the pair
  // (urtoUL, ubtoDF) names, once phase 1 has put the middle edges aside.
  // Only the 336 values each coordinate can take inside phase 2 are needed.
  const merge = new Int32Array(336 * 336);
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      const a = setCoord(new Cube(), 'urtoUL', x);
      const b = setCoord(new Cube(), 'ubtoDF', y);
      const ep = new Array(12).fill(-1);
      let bad = false;
      for (let i = 0; i < 12; i++) if (a.ep[i] <= 2) ep[i] = a.ep[i];
      for (let i = 0; i < 12; i++) {
        if (b.ep[i] >= 3 && b.ep[i] <= 5) {
          if (ep[i] !== -1) { bad = true; break; }
          ep[i] = b.ep[i];
        }
      }
      if (!bad) {
        const rest = [6, 7, 8, 9, 10, 11];
        for (let i = 0; i < 12; i++) if (ep[i] === -1) ep[i] = rest.shift();
        merge[x * 336 + y] = coord.urtoDF({ ep });
      } else {
        merge[x * 336 + y] = -1;
      }
    }
  }
  const all18 = Array.from({ length: 18 }, (_, m) => m);
  const sliceTwist = buildPruneTable(N_SLICE * N_TWIST, all18, (i, m) => {
    const slice = i % N_SLICE;
    const tw = (i / N_SLICE) | 0;
    return twist[tw * 18 + m] * N_SLICE + ((frtoBR[slice * 24 * 18 + m] / 24) | 0);
  });
  const sliceFlip = buildPruneTable(N_SLICE * N_FLIP, all18, (i, m) => {
    const slice = i % N_SLICE;
    const fl = (i / N_SLICE) | 0;
    return flip[fl * 18 + m] * N_SLICE + ((frtoBR[slice * 24 * 18 + m] / 24) | 0);
  });
  const sliceUrfParity = buildPruneTable(N_URF * 24 * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const perm = ((i / 2) | 0) % 24;
    const u = ((i / 48) | 0);
    return (urf[u * 18 + m] * 24 + frtoBR[perm * 18 + m]) * 2 + parityAfter(parity, m);
  });
  const sliceUrtoDFParity = buildPruneTable(N_URTODF * 24 * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const perm = ((i / 2) | 0) % 24;
    const u = ((i / 48) | 0);
    return (urtoDF[u * 18 + m] * 24 + frtoBR[perm * 18 + m]) * 2 + parityAfter(parity, m);
  });
  T = { twist, flip, frtoBR, urf, urtoDF, urtoUL, ubtoDF, merge, sliceTwist, sliceFlip, sliceUrfParity, sliceUrtoDFParity };
}

// ------------------------------------------------------------------ search

// Search nodes allowed per cube. Deterministic: the count, never the clock,
// decides when to stop, so two runs write the same bytes.
const NODES_PER_CUBE = 3000000;
const MAX_LENGTH = 22;

function solveCube(cube, budget = NODES_PER_CUBE, firstOnly = false) {
  initTables();
  const flip0 = coord.flip(cube);
  const twist0 = coord.twist(cube);
  const frtoBR0 = coord.frtoBR(cube);
  const slice0 = (frtoBR0 / 24) | 0;
  const parity0 = coord.parity(cube);
  const urf0 = coord.urf(cube);
  const urtoUL0 = coord.urtoUL(cube);
  const ubtoDF0 = coord.ubtoDF(cube);

  const path = new Int8Array(64);
  let best = null;
  let bestLen = MAX_LENGTH + 1;
  let spent = 0;
  let stop = false;

  const dist1 = (flip, twist, slice) =>
    Math.max(T.sliceFlip[N_SLICE * flip + slice], T.sliceTwist[N_SLICE * twist + slice]);
  const dist2 = (urtodf, urftodlf, perm, parity) =>
    Math.max(
      T.sliceUrtoDFParity[(urtodf * 24 + perm) * 2 + parity],
      T.sliceUrfParity[(urftodlf * 24 + perm) * 2 + parity],
    );

  function phase2(depth, togo, urtodf, urftodlf, perm, parity, last) {
    if (++spent > budget) { stop = true; return false; }
    if (togo === 0) return dist2(urtodf, urftodlf, perm, parity) === 0;
    if (dist2(urtodf, urftodlf, perm, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (
        phase2(
          depth + 1, togo - 1,
          T.urtoDF[urtodf * 18 + m], T.urf[urftodlf * 18 + m],
          T.frtoBR[perm * 18 + m], parityAfter(parity, m), (m / 3) | 0,
        )
      ) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    let urftodlf = urf0;
    let frtobr = frtoBR0;
    let parity = parity0;
    let urtoul = urtoUL0;
    let ubtodf = ubtoDF0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urf[urftodlf * 18 + m];
      frtobr = T.frtoBR[frtobr * 18 + m];
      parity = parityAfter(parity, m);
      urtoul = T.urtoUL[urtoul * 18 + m];
      ubtodf = T.ubtoDF[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    const perm = frtobr; // inside phase 2 the slice is 0, so frtoBR is the perm
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, perm, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, perm, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (firstOnly) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > budget) { stop = true; return; }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(
        depth + 1, togo - 1,
        T.flip[flip * 18 + m], T.twist[twist * 18 + m],
        (T.frtoBR[slice * 24 * 18 + m] / 24) | 0, (m / 3) | 0,
      );
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return best;
}

// ------------------------------------------------------------------ driver

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
for (const id of readdirSync(IN_DIR).sort()) {
  const cube = Cube.fromFacelets(readFileSync(join(IN_DIR, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube) ?? solveCube(cube, 20000000, true);
  if (moves === null) throw new Error(`${id}: no solution found`);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
