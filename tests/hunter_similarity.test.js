const test = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../src/database/repository');
const { OfferHunter } = require('../src/services/offers/hunter');
const { alternatives, relevant } = require('../src/services/offers/search_alternatives');

function offer(title, itemId, overrides = {}) {
  return { title, itemId, shopId: '1', priceMin: 100, commissionRate: 0.1, sales: 300,
    productUrl: `https://shopee.com.br/product/1/${itemId}`, ...overrides };
}
async function setup(keyword, searchProducts) {
  const repository = new Repository();
  await repository.addHunterKeyword({keyword});
  const hunter = new OfferHunter({repository, shopeeClient: {
    searchProducts,
    async generateShortLink() { return {shortLink:'https://s.shopee.com.br/test'}; },
  }});
  await hunter.saveConfig({minPrice:80, minSales:250, minCommissionPercent:5});
  return {hunter, repository};
}

test('variantes preservam modelo e rejeitam produtos não relacionados', () => {
  assert.deepEqual(alternatives('Smartphone 256 GB'), ['celular 256 gb','smartphone 256']);
  assert.equal(relevant('Celular Samsung 256 GB', 'Smartphone 256 GB'), true);
  assert.equal(relevant('Capa para celular 128 GB', 'Smartphone 256 GB'), false);
  assert.equal(relevant('Capa para celular 256 GB', 'Smartphone 256 GB'), false);
  assert.deepEqual(alternatives('produto desconhecido'), ['produto']);
  assert.equal(relevant('Produto sem relação', 'produto desconhecido'), false);
});

test('erro 10000 busca equivalente e mantém filtros e paginação original', async () => {
  const calls = [];
  const {hunter, repository} = await setup('Smartphone 256 GB', async ({keyword,page}) => {
    calls.push([keyword,page]);
    if (keyword === 'Smartphone 256 GB') { const e=new Error('interno'); e.code='10000'; throw e; }
    return {offers:[offer('Celular Samsung 256 GB', '1'), offer('Celular Samsung 128 GB', '2'),
      offer('Celular Xiaomi 256 GB', '3', {sales:10})], pageInfo:{hasNextPage:true}};
  });
  const result = await hunter.runCycle({forceManual:true});
  assert.deepEqual(calls, [['Smartphone 256 GB',1],['celular 256 gb',1]]);
  assert.equal(result.offersSelected, 1);
  assert.equal(result.offers[0].title, 'Celular Samsung 256 GB');
  assert.deepEqual(await repository.getSetting('hunter_search_pages', {}), {});
});

test('resultado vazio aciona equivalente e não substitui a página original', async () => {
  const calls=[];
  const {hunter, repository}=await setup('Geladeira', async ({keyword,page}) => {
    calls.push([keyword,page]);
    return keyword === 'Geladeira' ? {offers:[],pageInfo:{hasNextPage:true}} :
      {offers:[offer('Refrigerador 300 litros','9')],pageInfo:{hasNextPage:false}};
  });
  const result=await hunter.runCycle({forceManual:true});
  assert.equal(result.offersSelected,1);
  assert.deepEqual(calls,[['Geladeira',1],['refrigerador',1]]);
  assert.deepEqual(Object.values(await repository.getSetting('hunter_search_pages', {})),[2]);
});

test('falha de autenticação não dispara pesquisas alternativas', async () => {
  const calls=[];
  const {hunter}=await setup('Geladeira',async ({keyword})=>{calls.push(keyword);const e=new Error('auth');e.code='UPSTREAM_AUTH';throw e;});
  await assert.rejects(hunter.runCycle({forceManual:true}),/auth/);
  assert.deepEqual(calls,['Geladeira']);
});

test('falhas persistentes permanecem visíveis e tentativas são limitadas',async()=>{
  const calls=[];
  const {hunter}=await setup('Geladeira',async ({keyword})=>{calls.push(keyword);const e=new Error('interno');e.code='10000';throw e;});
  await assert.rejects(hunter.runCycle({forceManual:true}),/Todas as buscas falharam/);
  assert.deepEqual(calls,['Geladeira','refrigerador']);
});

test('orçamento de variantes limita chamadas adicionais no ciclo', async () => {
  const repository = new Repository();
  for (let i=0;i<10;i++) await repository.addHunterKeyword({keyword:`produto modelo${i}`});
  const calls=[];
  const hunter = new OfferHunter({repository, shopeeClient:{async searchProducts({keyword}) {
    calls.push(keyword); return {offers:[]};
  }}});
  await hunter.runCycle({forceManual:true});
  assert.equal(calls.length,16); // dez originais e até seis variantes
});
