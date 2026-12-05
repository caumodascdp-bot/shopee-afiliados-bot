// Termos equivalentes conhecidos; mantém marcas, modelos e medidas da pesquisa.
const GROUPS = [
  ['smartphone', 'celular'], ['notebook', 'laptop'], ['televisao', 'tv'],
  ['fone', 'auricular'], ['capinha', 'capa'], ['capinhas', 'capas'],
  ['penteadeira', 'toucador'], ['geladeira', 'refrigerador'],
  ['skincare', 'cuidados pele'], ['puff', 'pufe'],
];
const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'com', 'para', 'pra', 'por', 'em', 'e', 'um', 'uma']);
const normalize = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function alternatives(keyword) {
  const input = normalize(keyword);
  const result = [];
  for (const [a, b] of GROUPS) {
    if (a === b) continue;
    const pattern = new RegExp(`\\b${a}\\b`);
    const inverse = new RegExp(`\\b${b}\\b`);
    const variant = pattern.test(input) ? input.replace(pattern, b) : inverse.test(input) ? input.replace(inverse, a) : '';
    if (variant && variant !== input && !result.includes(variant)) result.push(variant);
    if (result.length >= 2) break;
  }
  const important = input.split(' ').filter(word => word && !STOP.has(word));
  if (important.length > 1 && result.length < 2) {
    const shortened = important.slice(0, -1).join(' ');
    if (shortened && shortened !== input && !result.includes(shortened)) result.push(shortened);
  }
  return result;
}

function relevant(title, keyword) {
  const words = normalize(title).split(' ');
  const terms = normalize(keyword).split(' ').filter(w => w && !STOP.has(w));
  const accessory = new Set(['capa', 'capinha', 'capinhas', 'pelicula', 'suporte', 'carregador']);
  if (terms.some(t => t === 'smartphone' || t === 'celular') &&
      !terms.some(t => accessory.has(t)) && words.some(w => accessory.has(w))) return false;
  return terms.length > 0 && terms.every(term => {
    const group = GROUPS.find(pair => pair.includes(term));
    const options = group || [term];
    return options.some(option => {
      const parts = option.split(' ');
      return parts.every(part => words.some(word => word === part || (part.length >= 4 && word.startsWith(part))));
    });
  });
}
module.exports = { alternatives, relevant };
