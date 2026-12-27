// mineflayer only speaks Java Edition (pc), but minecraft-data ships ~400 MB of
// Bedrock data too. supportsFeature.js reads one shared file from it, so keep
// just that folder and drop the rest before the app gets bundled.
'use strict';
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'node_modules/minecraft-data/minecraft-data/data/bedrock');
if (!fs.existsSync(dir)) process.exit(0);

let removed = 0;
for (const name of fs.readdirSync(dir)) {
  if (name === 'common') continue;
  fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  removed++;
}
console.log(`prune.js: removed ${removed} unused Bedrock data folder(s).`);
