const test = require('node:test');
const assert = require('node:assert/strict');
const {Repository}=require('../src/database/repository');
const {MessageDispatcher}=require('../src/services/queue/dispatcher');
const group='123456789@g.us';

async function scenario({ageDays=10, previousStatus='delivered', key='hunter:reuso:1', blocked=false}={}) {
  const repo=new Repository();let calls=0;
  const whatsapp={status:'CONNECTED',async prepareGroupText(){return {messageId:'reuse-test-1',async send(){calls++;}}}};
  const queue=new MessageDispatcher({repository:repo,whatsapp});
  const prior=await repo.createOffer({title:'Cesto Organizador para Cozinha e Banheiro',sourceType:'hunter',affiliateUrl:'https://example.org/old',formattedMessage:'old',dedupHash:'old'});
  const current=await repo.createOffer({title:'Cesto Organizador para Cozinha e Banheiro',sourceType:'hunter',affiliateUrl:'https://example.org/new',formattedMessage:'new',dedupHash:'new'});
  const previous=await repo.enqueueJob({offerId:prior.id,destinationJid:group,payload:{text:'old'},idempotencyKey:'previous'});
  await repo.markJobSent(previous.job.id,'prev-msg');
  const storedPrevious=repo._memory.queueJobs.find(job=>job.id===previous.job.id);
  storedPrevious.status=previousStatus;
  storedPrevious.updated_at=new Date(Date.now()-ageDays*86400000).toISOString();
  storedPrevious.submitted_at=storedPrevious.updated_at;
  const next=await repo.enqueueJob({offerId:current.id,destinationJid:group,payload:{text:blocked?'formex':'Oferta aprovada'},idempotencyKey:key});
  if(blocked)await repo.setSetting('blocked_product_terms',['formex']);
  await queue.processSingleJob(next.job,{skipDelay:true});
  return {repo,job:repo._memory.queueJobs.find(job=>job.id===next.job.id),calls};
}

test('reuso permite produto antigo e continua aguardando recibo',async()=>{
  const s=await scenario();assert.equal(s.calls,1);assert.equal(s.job.status,'awaiting_receipt');
});
test('reuso bloqueia produto semelhante entregue nos últimos sete dias',async()=>{
  const s=await scenario({ageDays:2});assert.equal(s.calls,0);assert.equal(s.job.status,'dead_letter');
});
test('reuso nunca repete tentativa antiga sem recibo',async()=>{
  const s=await scenario({ageDays:30,previousStatus:'awaiting_receipt'});assert.equal(s.calls,0);assert.equal(s.job.status,'dead_letter');
});
test('envio habitual mantém bloqueio de produtos semelhantes antigos',async()=>{
  const s=await scenario({key:'hunter:normal:1'});assert.equal(s.calls,0);assert.equal(s.job.status,'dead_letter');
});
test('reuso não ultrapassa bloqueio de produto da dona',async()=>{
  const s=await scenario({blocked:true});assert.equal(s.calls,0);assert.equal(s.job.status,'dead_letter');
});

test('mesmo produto com título alterado é bloqueado dentro dos sete dias',async()=>{
  const repo=new Repository();let calls=0;
  const whatsapp={status:'CONNECTED',async prepareGroupText(){return {messageId:'x',async send(){calls++;}}}};
  const queue=new MessageDispatcher({repository:repo,whatsapp});
  const prior=await repo.createOffer({title:'Cafeteira elétrica modelo especial',sourceType:'hunter',affiliateUrl:'https://example.org/old',formattedMessage:'old',dedupHash:'x'});
  const next=await repo.createOffer({title:'Aparelho para preparar café',sourceType:'hunter',affiliateUrl:'https://example.org/new',formattedMessage:'new',dedupHash:'y'});
  repo._memory.offers.find(o=>o.id===prior.id).product_id=42;
  repo._memory.offers.find(o=>o.id===next.id).product_id=42;
  const old=await repo.enqueueJob({offerId:prior.id,destinationJid:group,payload:{text:'old'},idempotencyKey:'prior-item'});
  await repo.markJobSent(old.job.id,'prev');
  repo._memory.queueJobs.find(j=>j.id===old.job.id).submitted_at=new Date(Date.now()-86400000).toISOString();
  const job=await repo.enqueueJob({offerId:next.id,destinationJid:group,payload:{text:'new'},idempotencyKey:'hunter:reuso:new-title'});
  await queue.processSingleJob(job.job,{skipDelay:true});
  assert.equal(calls,0);
  assert.equal(repo._memory.queueJobs.find(j=>j.id===job.job.id).status,'dead_letter');
});
