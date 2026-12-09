import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripMarkup } from '../lib/html-text.js';
import { parseLibraryMetadata } from '../lib/library-metadata.js';

const plain = (value) => stripMarkup(value).replace(/\s+/g, ' ').trim();

test('markup is removed by parsing, including irregular and nested tags', () => {
  assert.equal(plain('A <b>bold</b> title'), 'A bold title');
  assert.equal(plain('one<SCRIPT type="x">hidden</SCRIPT >two'), 'one two');
  assert.equal(plain('one<script>hidden</script\n foo="bar">two'), 'one two');
  assert.equal(plain('one<style media="all">p{}</style >two'), 'one two');
  assert.equal(plain('a<!-- note -->b<!-- other --!>c'), 'abc');
  assert.equal(plain('&lt;i&gt;Encoded&lt;/i&gt; &amp; plain'), 'Encoded & plain');
  assert.equal(plain('2 < 3 and 5 > 4'), '2 < 3 and 5 > 4');
});

test('page fields contain text only for irregular script, style and comment forms', () => {
  const metadata = parseLibraryMetadata(
    `<html><head><title>Plain <b>Title</b></title>
      <SCRIPT>var title = "<title>Other</title>";</SCRIPT >
      <!-- <meta name="author" content="Commented"> --!>
      <meta name="author" content="An &lt;i&gt;Author&lt;/i&gt;">
      <meta name="description" content="Text<script >x</script > kept">
    </head><body></body></html>`,
    { url: 'https://example.org/book' }
  );
  assert.equal(metadata.title, 'Plain <b>Title</b>'.replace(/<[^>]+>/g, ''));
  assert.equal(metadata.author, 'An Author');
  assert.equal(metadata.description, 'Text kept');
  for (const value of [metadata.title, metadata.author, metadata.description])
    assert.equal(/[<>]/.test(value), false);
});
