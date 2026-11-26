'use strict';
// Myers O(ND) line diff producing unified-style hunks.

function diffLines(a, b) {
  const split = (t) => { if (t === '') return []; const l = t.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
  const A = split(a);
  const B = split(b);
  // Trim common prefix/suffix for speed.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const mid = myers(a2, b2);
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ t: ' ', s: A[i] });
  ops.push(...mid);
  for (let i = A.length - suf; i < A.length; i++) ops.push({ t: ' ', s: A[i] });
  return ops;
}

function myers(a, b) {
  const n = a.length, m = b.length;
  if (!n) return b.map((s) => ({ t: '+', s }));
  if (!m) return a.map((s) => ({ t: '-', s }));
  const max = n + m;
  // Guard pathological sizes: fall back to replace-all.
  if (n * m > 25e6 && max > 20000) return [...a.map((s) => ({ t: '-', s })), ...b.map((s) => ({ t: '+', s }))];
  const off = max;
  let v = new Int32Array(2 * max + 2);
  const trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  // Backtrack
  const out = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1]) ? k + 1 : k - 1;
    const prevX = vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { out.push({ t: ' ', s: a[x - 1] }); x--; y--; }
    if (d > 0) {
      if (x === prevX) out.push({ t: '+', s: b[y - 1] });
      else out.push({ t: '-', s: a[x - 1] });
    }
    x = prevX; y = prevY;
  }
  return out.reverse();
}

/** Build a compact unified diff string with context lines. */
function unifiedDiff(oldText, newText, { context = 3, path = 'file' } = {}) {
  const ops = diffLines(oldText, newText);
  let added = 0, removed = 0;
  for (const o of ops) { if (o.t === '+') added++; else if (o.t === '-') removed++; }
  if (!added && !removed) return { text: '', added, removed };
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let oldLn = 1, newLn = 1;
  const lnAt = [];
  for (const o of ops) { lnAt.push([oldLn, newLn]); if (o.t !== '+') oldLn++; if (o.t !== '-') newLn++; }
  while (i < ops.length) {
    while (i < ops.length && ops[i].t === ' ') i++;
    if (i >= ops.length) break;
    let start = Math.max(0, i - context);
    let end = i;
    // Extend hunk while changes are within 2*context of each other.
    for (;;) {
      while (end < ops.length && ops[end].t !== ' ') end++;
      let j = end;
      while (j < ops.length && ops[j].t === ' ' && j - end < context * 2) j++;
      if (j < ops.length && ops[j].t !== ' ') { end = j; continue; }
      end = Math.min(ops.length, end + context);
      break;
    }
    const [os, ns] = lnAt[start];
    let oc = 0, nc = 0;
    const body = [];
    for (let k = start; k < end; k++) {
      const o = ops[k];
      if (o.t !== '+') oc++;
      if (o.t !== '-') nc++;
      body.push(o.t + o.s);
    }
    lines.push(`@@ -${os},${oc} +${ns},${nc} @@`, ...body);
    i = end;
  }
  return { text: lines.join('\n'), added, removed };
}

module.exports = { diffLines, unifiedDiff };
