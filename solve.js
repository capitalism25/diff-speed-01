// Fast drop-in for makefun-diff 1.0.0.
//
// Same answer as makefun-diff's diffPatch for every input, computed by the
// same rule: lines cut after every "\n", common prefix then common suffix,
// then Myers's greedy search where, on each diagonal, the path reaching
// furthest into the old text wins and a deletion wins a tie with an
// insertion (jsdiff takes the insertion's), no edge diagonal pruned, every
// run of equal lines followed as far as it goes.
//
// Speed comes from three changes over the reference's jsdiff-shaped search:
//  1. Lines are interned to integer ids once per run, so every comparison
//     in the search is one integer compare instead of a string compare.
//  2. The search keeps only one Int32Array of furthest-x per depth d
//     (the V array), never a path object per (d, k): no allocation in the
//     hot loop, no linked-list history to walk while searching.
//  3. The edit script is recovered by walking the stored V arrays back
//     from the end, re-applying the same deletion-wins choice at each step,
//     instead of carrying every path's history forward.
//
// The patch rendering (header, hunks, 3 lines of context, runs merged at
// most 6 kept lines apart, "%" after a line with no trailing newline) is
// the reference's, line for line.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines as integer ids from the shared map, so equal lines in the
 * two texts share one id. Lines are interned by their segment (the text
 * cut at "\n", without the newline): every line but possibly the last ends
 * in "\n", so segments alone tell middle lines apart, and the bare last
 * line — the only one that may lack "\n" — is keyed by its segment plus
 * "\n" (a segment never holds "\n"), so it never collides with a middle
 * line of the same text. `parts` is kept for rendering the patch.
 */
function tokenize(text, map) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const count = last + (bare ? 1 : 0);
  const ids = new Int32Array(count);
  for (let i = 0; i < last; i++) {
    const seg = parts[i];
    let id = map.get(seg);
    if (id === undefined) {
      id = map.size;
      map.set(seg, id);
    }
    ids[i] = id;
  }
  if (bare) {
    const key = `${parts[last]}\n`;
    let id = map.get(key);
    if (id === undefined) {
      id = map.size;
      map.set(key, id);
    }
    ids[last] = id;
  }
  return { parts, ids, bare, last };
}

/**
 * The middle runs of the edit script of A into B (Int32Array views of the
 * interned line ids, lengths N and M), as [kind, count] pairs in order:
 * kind 0 kept, 1 deleted, 2 inserted. The forward search stores one V
 * array per depth (row d holds diagonal k at index k + d, storing x + 1
 * so a fresh zero means unreachable, with no per-row fill); the script is
 * then walked back from the end.
 */
function myersRuns(A, B, N, M) {
  // Vs[d] is the furthest old-lines-consumed x on each diagonal k of depth
  // d, at index k + d, stored as x + 1 (0 where that diagonal was
  // unreachable at that depth).
  const Vs = [];
  let D = -1;

  // d = 0: the snake from the start.
  {
    const v = new Int32Array(1);
    let x = 0;
    while (x < N && x < M && A[x] === B[x]) x++;
    v[0] = x + 1;
    Vs.push(v);
    if (x === N && x === M) D = 0;
  }

  for (let d = 1; D < 0; d++) {
    const v = new Int32Array(2 * d + 1);
    const pv = Vs[d - 1];
    // piPrev carries the previous iteration's insertion predecessor
    // (row d - 1, index j - 2), so each predecessor is loaded once.
    let piPrev = 0;
    for (let j = 0; j <= 2 * d; j += 2) {
      const k = j - d;
      // Predecessors at depth d - 1: deletion from diagonal k - 1, insertion
      // from diagonal k + 1. Stored values hold x + 1; 0 is unreachable.
      const piS = j <= 2 * d - 2 ? pv[j] : 0;
      const pdS = j >= 2 ? piPrev : 0;
      piPrev = piS;
      const pd = pdS - 1;
      const pi = piS - 1;
      // A deletion needs an old line left to delete; an insertion needs a
      // new line left to insert.
      const delValid = pdS !== 0 && pd < N;
      const insValid = piS !== 0 && pi - k <= M;
      if (!delValid && !insValid) continue;
      // Deletion wins the tie, exactly as the reference does.
      let x = delValid && (!insValid || pd + 1 >= pi) ? pd + 1 : pi;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[j] = x + 1;
      if (x === N && y === M) {
        D = d;
        break;
      }
    }
    Vs.push(v);
  }

  // Walk back from (D, N - M) to the start, re-applying the same choice.
  const ops = [];
  let d = D;
  let k = N - M;
  let x = N;
  while (d > 0) {
    const pv = Vs[d - 1];
    const j = k + d;
    let prevK;
    let isDel;
    if (k === -d) {
      prevK = k + 1;
      isDel = false;
    } else if (k === d) {
      prevK = k - 1;
      isDel = true;
    } else {
      const pdS = pv[j - 2];
      const piS = pv[j];
      const pd = pdS - 1;
      const pi = piS - 1;
      const delValid = pdS !== 0 && pd < N;
      const insValid = piS !== 0 && pi - k <= M;
      if (delValid && (!insValid || pd + 1 >= pi)) {
        prevK = k - 1;
        isDel = true;
      } else {
        prevK = k + 1;
        isDel = false;
      }
    }
    const xPrev = pv[prevK + d - 1] - 1;
    const xPre = isDel ? xPrev + 1 : xPrev;
    const keep = x - xPre;
    if (keep > 0) ops.push([KEEP, keep]);
    ops.push([isDel ? DELETE : INSERT, 1]);
    x = xPrev;
    k = prevK;
    d--;
  }
  if (x > 0) ops.push([KEEP, x]);
  ops.reverse();
  return ops;
}

/** A line as the patch writes it: its op, the segment, a newline, and "%" on a line of its own when it had none. */
function written(op, seg, hasNewline) {
  return hasNewline ? `${op}${seg}\n` : `${op}${seg}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const a = tokenize(input.old, map);
  const b = tokenize(input.new, map);
  const aIds = a.ids;
  const bIds = b.ids;
  const n = aIds.length;
  const m = bIds.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  // The middle runs, merged with the prefix and suffix keeps.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  if (N > 0 || M > 0) {
    const middle = myersRuns(aIds.subarray(prefix, prefix + N), bIds.subarray(prefix, prefix + M), N, M);
    for (const [kind, count] of middle) pushRun(kind, count);
  } else if (N === 0 && M === 0) {
    // Identical middle: nothing to add; prefix and suffix already cover it.
  }
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    // A line has a newline unless it is the text's bare last line.
    const aHasNl = (i) => i < a.last || !a.bare;
    const bHasNl = (i) => i < b.last || !b.bare;
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a.parts[at], aHasNl(at)));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a.parts[c.o + i], aHasNl(c.o + i)));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b.parts[c.p + i], bHasNl(c.p + i)));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a.parts[at], aHasNl(at)));
  }
  return out.join('');
}
