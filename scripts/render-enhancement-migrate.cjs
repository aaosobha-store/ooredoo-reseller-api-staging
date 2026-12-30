'use strict';
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Client } = require('pg');

module.exports = async function migrate(pg, url) {
  if (process.env.RENDER_SERVICE_NAME !== 'ooredoo-staging-rehearsal' || url.pathname !== '/ooredoo_staging_db') {
    throw new Error('Unexpected staging migration target');
  }
  const {rows:[current]}=await pg.query('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
  if(current.name==='1000000000020_payroll_defaults') {
    console.log(JSON.stringify({check:'staging-migrations',status:'already-applied',version:current.name}));
    return;
  }
  const env = {...process.env, PGHOST:url.hostname, PGPORT:url.port || '5432',
    PGUSER:decodeURIComponent(url.username), PGPASSWORD:decodeURIComponent(url.password),
    PGDATABASE:'ooredoo_staging_db'};
  const command=(bin,args,options={})=>execFileSync(bin,args,{env,stdio:['pipe','pipe','pipe'],timeout:120000,maxBuffer:64*1024*1024,...options});
  const restoreName='ooredoo_stage_restore_'+randomBytes(6).toString('hex');
  let backup;
  let created=false;
  const counts=async client=>{
    const {rows}=await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    const result={};
    for(const {tablename} of rows) result[tablename]=(await client.query('SELECT count(*)::text AS n FROM "'+tablename.replaceAll('"','""')+'"')).rows[0].n;
    return JSON.stringify(result);
  };
  try {
    const before=await counts(pg);
    backup=command('pg_dump',['-Fc','--no-owner','--no-privileges']);
    command('createdb',[restoreName]); created=true;
    command('pg_restore',['--exit-on-error','--no-owner','--no-privileges','-d',restoreName],{input:backup});
    const restoreUrl=new URL(url); restoreUrl.pathname='/'+restoreName;
    const restored=new Client({connectionString:restoreUrl.toString()});
    await restored.connect();
    try { if(await counts(restored)!==before) throw new Error('Staging restore counts differ'); }
    finally { await restored.end(); }
    console.log(JSON.stringify({check:'staging-backup-restore',status:'passed'}));
    for(const target of [restoreUrl,url]) command(process.execPath,
      ['./node_modules/node-pg-migrate/bin/node-pg-migrate.js','-d','DATABASE_URL','up'],
      {env:{...env,DATABASE_URL:target.toString()}});
    await pg.query(readFileSync('/app/scripts/runtime-grants.sql','utf8'));
    const {rows:[version]}=await pg.query('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
    if(version.name!=='1000000000020_payroll_defaults') throw new Error('Unexpected migration version');
    console.log(JSON.stringify({check:'staging-migrations',status:'passed',version:version.name}));
  } catch(error) {
    // Child-process errors can embed connection configuration; do not expose them.
    throw new Error(error.stdout || error.stderr ? 'Staging backup or migration command failed' : error.message);
  } finally {
    if(backup) backup.fill(0);
    if(created) command('dropdb',[restoreName]);
  }
};
