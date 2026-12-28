import {loadIntakeConfig} from './intake/github.mjs';
import {openIntakeRepository} from './intake/repository.mjs';
import {fileURLToPath} from 'node:url';
import {loadConfig} from './config.mjs';
import {loadAssuranceConfig} from './assurance/config.mjs';
import {openWorkflowRepository} from './workflow-repository.mjs';
import {openAssuranceRepository} from './assurance/repository.mjs';
import {openResolutionRepository} from './resolution/repository.mjs';
import {createApplicationServer} from '../dist/server.js';
import {PRODUCT_VERSION} from './release.mjs';
import {loadDraftingConfig} from './drafting/generator.mjs';
import {openWorkspaceAccounts} from './accounts/repository.mjs';
import {loadPrAssuranceConfig} from './pr-assurance/config.mjs';
import {openPrAssuranceService} from './pr-assurance/service.mjs';
import {loadEvaluationConfig,openEvaluationService} from './evaluation/service.mjs';
import {withTenant} from './tenancy/context.mjs';
import {resolveServedTenant,resolveWebhookTenant,openServedGate,servedSchemaIsCurrent} from './tenancy/serve.mjs';
let repository,accounts,assurance,resolution,intake,prAssurance,evaluation,served;
try{
 const cfg=loadConfig(),ac=loadAssuranceConfig();
 // The served tenant (QIVVERA_TENANT). Repositories open once, without their own schema check; every request
 // then runs inside the tenant, and the gate answers 503 while the tenant's schema is out of date (tenancy/serve.mjs).
 const tenant=await resolveServedTenant(cfg),ic=loadIntakeConfig();
 // Webhook deliveries are stored in QIVVERA_WEBHOOK_TENANT, whatever tenant this server serves (T4).
 const webhookTenant=await resolveWebhookTenant(cfg,ic.enabled&&ic.webhook.enabled);served=await openServedGate(cfg);
 const current=await servedSchemaIsCurrent(served.gate,tenant);
 if(!current)console.error(`TENANT_SCHEMA_OUT_OF_DATE: tenant ${tenant.slug} (${tenant.schemaName}) needs npm run migrate; its requests get 503 until then.`);
 const database={...cfg.database,deferSchemaCheck:true};
 await withTenant(tenant,async()=>{
  repository=await openWorkflowRepository({...database,drafting:loadDraftingConfig(),impact:{...ac,assuranceEnabled:ac.enabled}});
  accounts=await openWorkspaceAccounts({...cfg,database},{checkActive:current});
  if(ac.enabled)assurance=await openAssuranceRepository({...database,...ac});
  if(process.env.QIVVERA_RESOLUTION_ENABLED==='true'){if(!assurance)throw new Error('RESOLUTION_REQUIRES_ASSURANCE');resolution=await openResolutionRepository({...database,...ac,directory:accounts,reviewMode:cfg.reviewMode});}
  // Local storage applies the intake/webhook migrations; hosted storage only verifies them.
  if(ic.enabled)intake=await openIntakeRepository({...database,...ic,migrate:cfg.database.migrate===true});
  const pc=loadPrAssuranceConfig();if(pc.enabled)prAssurance=await openPrAssuranceService({database,migrate:cfg.database.migrate,deferSchemaCheck:true,githubWrite:pc.githubWrite,publicOrigin:cfg.publicOrigin});
  // Obligation workflow (QIVVERA_OBLIGATION_WORKFLOW_ENABLED). Local storage applies its add-on migration.
  const ec=loadEvaluationConfig();if(ec.enabled)evaluation=await openEvaluationService({database,migrate:cfg.database.migrate===true,deferSchemaCheck:true,embeddingProvider:ec.embeddingProvider,embeddingModel:ec.embeddingModel,githubWrite:ec.githubWrite,testRunner:ec.testRunner,publicOrigin:cfg.publicOrigin});
 });
 const server=createApplicationServer({repository,assurance,resolution,intake,prAssurance,evaluation,accountDirectory:accounts,publicOrigin:cfg.publicOrigin,separateFrontend:cfg.separateFrontend,secureCookies:cfg.hosted,releaseRevision:cfg.releaseRevision,tenant,tenantGate:served.gate,webhookTenant,webRoot:fileURLToPath(new URL('../../frontend/public',import.meta.url))});
 server.listen(cfg.port,cfg.host,()=>console.log(`Qivvera ${PRODUCT_VERSION} started. Assessment requests use a separate worker.`));
 let closing=false;
 for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>{
  if(closing)return;closing=true;const timer=setTimeout(()=>process.exit(1),10000);timer.unref();
  server.close(async()=>{await evaluation?.close();await prAssurance?.close();await intake?.close();await resolution?.close();await assurance?.close();await accounts?.close();await repository.close();await served?.close();process.exit(0);});
 });
}catch(err){console.error('QIVVERA_STARTUP_FAILED:', err?.stack || err?.message || err);await evaluation?.close();await prAssurance?.close();await intake?.close();await resolution?.close();await assurance?.close();await accounts?.close();await repository?.close();await served?.close();process.exitCode=1;}
