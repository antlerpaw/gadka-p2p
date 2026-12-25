import fs from 'node:fs';import assert from 'node:assert';
const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
const readme=fs.readFileSync(new URL('../README.md',import.meta.url),'utf8');
assert(html.includes('antlerpaw-gadka'));assert(html.includes('trystero/nostr'));
for(const n of ['cwel','debil','pedal','jan'])assert(html.includes(n));
assert(!html.includes('—')&&!readme.includes('—'));
console.log('smoke ok');
