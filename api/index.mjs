import {loadIntakeConfig} from '../backend/server/intake/github.mjs';
import {openIntakeRepository} from '../backend/server/intake/repository.mjs';
/** Requests only. Never runs verification inside a Vercel invocation. */
import {loadConfig} from '../backend/server/config.mjs';
import {loadAssuranceConfig} from '../backend/server/assurance/config.mjs';
import {openWorkflowRepository} from '../backend/server/workflow-repository.mjs';
import {openAssuranceRepository} from '../backend/server/assurance/repository.mjs';
import {openResolutionRepository} from '../backend/server/resolution/repository.mjs';
import {createApplicationServer} from '../backend/dist/server.js';
import {fileURLToPath} from 'node:url';
import {loadDraftingConfig} from '../backend/server/drafting/generator.mjs';
import {openWorkspaceAccounts} from '../backend/server/accounts/repository.mjs';
import {loadPrAssuranceConfig} from '../backend/server/pr-assurance/config.mjs';
import {openPrAssuranceService} from '../backend/server/pr-assurance/service.mjs';
import {loadEvaluationConfig,openEvaluationService} from '../backend/server/evaluation/service.mjs';
import {withTenant} from '../backend/server/tenancy/context.mjs';
import {resolveServedTenant,resolveWebhookTenant,openServedGate,servedSchemaIsCurrent} from '../backend/server/tenancy/serve.mjs';
let initialising;
async function getHandler(){
 if(!initialising)initialising=(async()=>{
  const cfg=loadConfig({...process.env,NODE_ENV:'production'}),ac=loadAssuranceConfig({...process.env,NODE_ENV:'production'});
  // As start.mjs: the served tenant (QIVVERA_TENANT) and its schema gate; repositories open without their own check.
  const tenant=await resolveServedTenant({...cfg,database:{...cfg.database,migrate:false}}),ic=loadIntakeConfig();
  const webhookTenant=await resolveWebhookTenant(cfg,ic.enabled&&ic.webhook.enabled);
  const database={...cfg.database,migrate:false,deferSchemaCheck:true};
  let repository,accounts,assurance,resolution,intake,prAssurance,evaluation,served;
  try{served=await openServedGate(cfg);const current=await servedSchemaIsCurrent(served.gate,tenant);
   await withTenant(tenant,async()=>{
    repository=await openWorkflowRepository({...database,drafting:loadDraftingConfig(),impact:{...ac,assuranceEnabled:ac.enabled}});
    accounts=await openWorkspaceAccounts({...cfg,database},{checkActive:current});
    if(ac.enabled)assurance=await openAssuranceRepository({...database,...ac});
    if(process.env.QIVVERA_RESOLUTION_ENABLED==='true'){if(!assurance)throw new Error('RESOLUTION_REQUIRES_ASSURANCE');resolution=await openResolutionRepository({...database,...ac,directory:accounts,reviewMode:cfg.reviewMode});}
    if(ic.enabled)intake=await openIntakeRepository({...database,...ic});
    const pc=loadPrAssuranceConfig();if(pc.enabled)prAssurance=await openPrAssuranceService({database,migrate:false,deferSchemaCheck:true,githubWrite:pc.githubWrite,publicOrigin:cfg.publicOrigin});
    const ec=loadEvaluationConfig();if(ec.enabled)evaluation=await openEvaluationService({database,migrate:false,deferSchemaCheck:true,embeddingProvider:ec.embeddingProvider,embeddingModel:ec.embeddingModel,githubWrite:ec.githubWrite,publicOrigin:cfg.publicOrigin});
   });
   const server=createApplicationServer({repository,assurance,resolution,intake,prAssurance,evaluation,accountDirectory:accounts,publicOrigin:cfg.publicOrigin,secureCookies:true,releaseRevision:cfg.releaseRevision,tenant,tenantGate:served.gate,webhookTenant,webRoot:fileURLToPath(new URL('../frontend/public',import.meta.url))});
   return server.listeners('request')[0];
  }catch(e){await evaluation?.close();await prAssurance?.close();await intake?.close();await resolution?.close();await assurance?.close();await accounts?.close();await repository?.close();await served?.close();throw e;}
 })().catch(e=>{initialising=undefined;throw e;});
 return initialising;
}
export default async function handler(req,res){try{return await(await getHandler())(req,res);}catch(err){
 console.error('QIVVERA_FUNCTION_INITIALISATION_FAILED:', err?.stack || err?.message || err);res.statusCode=503;res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify({error:'SERVICE_UNAVAILABLE',message:'The workspace is unavailable. Contact the deployment owner.'}));
}}
