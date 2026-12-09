import { parse, parseFragment } from 'parse5';

const HTML = 'http://www.w3.org/1999/xhtml';
const SKIPPED = new Set(['script', 'style', 'template', 'noscript']);
const MAX_NODES = 20000;

export function parseDocument(body) {
  return parse(body, { scriptingEnabled: false });
}

export function attribute(node, name) {
  return node.attrs?.find((item) => item.name === name)?.value;
}

// Depth-first elements in document order, bounded.
export function* elements(root) {
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop();
    if (++visited > MAX_NODES) return;
    if (node.tagName) yield node;
    const children = node.content?.childNodes || node.childNodes;
    if (children)
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
}

export function rawText(node) {
  return (node.childNodes || [])
    .map((child) => (child.nodeName === '#text' ? child.value : ''))
    .join('');
}

// Text content of a subtree without markup, comments or non-content elements.
export function textContent(root) {
  const parts = [];
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop();
    if (++visited > MAX_NODES) break;
    if (node.nodeName === '#text') {
      parts.push(node.value);
      continue;
    }
    if (node.tagName && node.namespaceURI === HTML && SKIPPED.has(node.tagName)) {
      parts.push(' ');
      continue;
    }
    if (node.tagName) parts.push(' ');
    const children = node.childNodes;
    if (children)
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  return parts.join('');
}

// Plain text of a string that may carry markup, including entity-encoded markup.
export function stripMarkup(value) {
  let result = String(value);
  for (let pass = 0; pass < 2 && /[<&]/.test(result); pass++)
    result = textContent(parseFragment(result, { scriptingEnabled: false }));
  return result;
}
