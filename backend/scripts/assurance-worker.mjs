/**
 * Authorized worker process. Never run in a Vercel request handler. No secrets printed.
 *
 * Each round visits every ACTIVE + READY tenant (platform.tenants) and claims at most one job inside that
 * tenant's context, so a job is only ever claimed, run and completed in its own tenant's schema. A tenant whose
 * schema is out of date for the worker is skipped and named on stderr; the others are still processed (T6).
 * stdout: one JSON line per tenant that did work (with --once, one per tenant visited), carrying the tenant.
 */
import {setTimeout as sleep} from 'node:timers/promises';
import {openAssuranceRepository} from '../server/assurance/repository.mjs';
import {loadAssuranceConfig} from '../server/assurance/config.mjs';
import {workOnce} from '../server/assurance/worker.mjs';
import {openDatabase} from '../server/workflow-store.mjs';
import {withTenant} from '../server/tenancy/context.mjs';
import {createTenantGate} from '../server/tenancy/gate.mjs';
import {openTenantRegistry} from '../server/tenancy/registry.mjs';
import {requireWorkerSchema} from '../server/tenancy/tenant-schema.mjs';
let repository,registry,gateDb,stopping=false;
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{stopping=true;});
try{
 if(process.argv.length!==3||!['--once','--poll'].includes(process.argv[2]))throw new Error('EXPLICIT_WORKER_MODE_REQUIRED');
 const poll=process.argv[2]==='--poll',interval=Number(process.env.QIVVERA_WORKER_POLL_MS??2000);
 if(!Number.isInteger(interval)||interval<1000||interval>60000)throw new Error('INVALID_POLL_INTERVAL');
 const config=loadAssuranceConfig();if(!config.enabled)throw new Error('ASSURANCE_NOT_ENABLED');
 const connectionString=process.env.ASSURANCE_DATABASE_URL;
 if(!connectionString)throw new Error('WORKER_DATABASE_REQUIRED');
 if(!process.env.QIVVERA_WORKER_ID)throw new Error('WORKER_IDENTITY_REQUIRED');
 // Template preparation belongs to the web service; shared environment settings must not
 // grant the worker template access or make it require template-table privileges.
 const database={driver:'postgres',connectionString,sslMode:process.env.DATABASE_SSL_MODE??'verify-full',ca:process.env.DATABASE_CA};
 // One shared handle per purpose; the tenant comes from withTenant in each step, never from a job.
 repository=await openAssuranceRepository({...database,...config,templatesEnabled:false,worker:true,migrate:false,deferSchemaCheck:true});
 registry=await openTenantRegistry(database);
 gateDb=await openDatabase(database);const gate=createTenantGate(gateDb,db=>requireWorkerSchema(db,config));
 do{
  for(const tenant of await registry.listReady()){
   if(stopping)break;
   try{await gate.check(tenant);}
   catch(e){if(e?.message!=='TENANT_SCHEMA_OUT_OF_DATE')throw e;console.error(JSON.stringify({event:'tenant_skipped',tenant:tenant.slug,reason:'TENANT_SCHEMA_OUT_OF_DATE'}));continue;}
   const result=await withTenant(tenant,()=>workOnce({repository,...config,workerId:process.env.QIVVERA_WORKER_ID,allowLoopback:config.allowLocalTargets}));
   if(result.worked||!poll)console.log(JSON.stringify({tenant:tenant.slug,...result}));
  }
  if(!poll||stopping)break;
  await sleep(interval);
 }while(!stopping);
}catch{console.error('ASSURANCE_WORKER_FAILED: inspect approved configuration without logging secrets.');process.exitCode=1;}finally{await repository?.close();await registry?.close();await gateDb?.close();}
