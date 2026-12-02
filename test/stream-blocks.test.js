// Streaming replies render block by block: a finished block's source must never change as more
// text arrives (the renderer keeps its DOM), and half-typed syntax mustn't render as something else.
const test = require('node:test');
const assert = require('node:assert');

let streamBlocks, renderMarkdown;
test.before(async () => { ({ streamBlocks, renderMarkdown } = await import('../src/renderer/markdown.js')); });

const REPLY = `## Plan

Here is what I found in **the renderer**.

1. one
2. two
   - nested

| File | Lines |
|------|------:|
| a.js | 12 |

Some text.

---

\`\`\`js
function f() {
  return 1;
}
\`\`\`

> quote
> more

Final paragraph with a [link](https://example.com).
`;

test('every block but the last stays the same as the reply streams in', () => {
  let prev = [];
  for (let n = 1; n <= REPLY.length; n++) {
    const blocks = streamBlocks(REPLY.slice(0, n));
    for (let i = 0; i < prev.length - 1; i++) {
      // A block that was finished before (not the last one) is identical now.
      assert.strictEqual(blocks[i].raw, prev[i].raw, `block ${i} changed at ${n}: ${JSON.stringify(REPLY.slice(0, n).slice(-20))}`);
    }
    prev = blocks;
  }
});

test('the finished blocks put together render like the whole reply', () => {
  const html = streamBlocks(REPLY, { live: false }).map((b) => b.html()).join('');
  assert.strictEqual(html, renderMarkdown(REPLY));
});

test('an open code block is closed without an extra line, and a half-typed fence is ignored', () => {
  const code = (src) => streamBlocks(src).at(-1).html().match(/<code[^>]*>([\s\S]*)<\/code>/)[1].replace(/<[^>]+>/g, '');
  assert.strictEqual(code('```js\nf()\n'), 'f()');
  assert.strictEqual(code('```js\nf()'), 'f()');
  assert.strictEqual(code('```js\nf()\n`'), 'f()');
  assert.strictEqual(code('```js\nf()\n``'), 'f()');
});

test('a heading still being typed is not shown as a bigger heading', () => {
  assert.ok(!/<h1/.test(streamBlocks('text\n\n#').map((b) => b.html()).join('')));
  assert.match(streamBlocks('text\n\n## Hi').at(-1).html(), /<h2>Hi<\/h2>/);
});
