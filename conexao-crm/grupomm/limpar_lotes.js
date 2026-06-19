// Execute este script UMA VEZ para limpar os lotes corrompidos:
// node limpar_lotes.js
const fs   = require('fs');
const path = require('path');

const LOTES_FILE = path.join(__dirname, 'data', 'lotes.json');

// Apaga todos os lotes de teste — eles têm dados misturados
fs.writeFileSync(LOTES_FILE, '[]');
console.log('✅ Lotes limpos. Os próximos disparos criarão lotes com dados corretos.');
