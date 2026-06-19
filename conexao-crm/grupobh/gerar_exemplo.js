const XLSX = require('xlsx');
const path = require('path');

const dados = [
  { nome: 'João Silva',      telefone: '11987654321', data: '15/06/2026', hora: '09:00', endereco: 'Rua das Flores, 123 - Santo Amaro' },
  { nome: 'Maria Oliveira',  telefone: '11912345678', data: '15/06/2026', hora: '14:00', endereco: 'Av. Paulista, 500 - Bela Vista' },
  { nome: 'Carlos Souza',    telefone: '11998765432', data: '16/06/2026', hora: '10:30', endereco: 'Rua Augusta, 200 - Consolação' },
  { nome: 'Ana Paula Lima',  telefone: '11976543210', data: '16/06/2026', hora: '16:00', endereco: 'Al. Santos, 800 - Jardim Paulista' },
  { nome: 'Roberto Mendes',  telefone: '11965432109', data: '17/06/2026', hora: '08:30', endereco: 'Rua Oscar Freire, 45 - Jardins' },
];

const ws = XLSX.utils.json_to_sheet(dados);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'Agendamentos');
XLSX.writeFile(wb, path.join(__dirname, 'EXEMPLO_planilha.xlsx'));
console.log('✅ Planilha de exemplo criada: EXEMPLO_planilha.xlsx');
