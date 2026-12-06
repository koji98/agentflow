import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TZ = 'America/New_York';
const repo = path.resolve(process.argv[2]);
const req = createRequire(path.join(repo, 'package.json'));
const names = ['isWeekend','addBusinessDays','subBusinessDays','differenceInBusinessDays','eachWeekendOfInterval','eachWeekendOfMonth','eachWeekendOfYear'];
const masks = [[2,5], [6,0,1], [3], [4,4,2], [0,1,2,3,4,5]];
const first = new Date(2024,2,1,2,26,17,832);
const civil = (d, n=0) => new Date(d.getFullYear(), d.getMonth(), d.getDate()+n);
const at = (d,n) => new Date(d.getFullYear(), d.getMonth(), d.getDate()+n,d.getHours(),d.getMinutes(),d.getSeconds(),d.getMilliseconds());
function shift(start,n,weekend) {
  let days = 0;
  for (let left = Math.abs(n); left > 0;) {
    days += Math.sign(n);
    if (!weekend.includes(civil(start,days).getDay())) left--;
  }
  return at(start,days);
}
function difference(left,right,weekend) {
  const end = +civil(left);
  const step = Math.sign(end - civil(right));
  let count = 0;
  for (let day = civil(right); +day !== end; day = civil(day,step)) {
    if (!weekend.includes(day.getDay())) count += step;
  }
  return count;
}
function listing(start,end,weekend) {
  const reversed = +start > +end;
  const earlier = civil(reversed ? end : start), later = civil(reversed ? start : end);
  const dates = [];
  for(let day = earlier; +day <= +later; day = civil(day,1)) if(weekend.includes(day.getDay())) dates.push(+day);
  return reversed ? dates.reverse() : dates;
}
const stamp = d => d.toISOString();
function dateEq(actual, expected, label='date') {
  assert.ok(actual instanceof Date, label+' must return a Date');
  assert.ok(+actual === +expected, label+' expected '+stamp(expected)+' got '+String(actual));
}
function expectedList(actual, start, end, weekend) {
  assert.deepEqual(actual.map(Number), listing(start,end,weekend));
}
const opts = weekendDays => ({weekendDays});
const all = [0,1,2,3,4,5,6];
const checks = {
  legacy_calendar(api,fp) {
    for (const delta of [-7,-5,-1,0,1,5,7]) {
      dateEq(api.addBusinessDays(first,delta), shift(first,delta,[0,6]));
      dateEq(fp.subBusinessDays(delta)(first), shift(first,-delta,[0,6]));
    }
    assert.equal(fp.isWeekend(first), false);
    assert.equal(api.differenceInBusinessDays(at(first,8),first), difference(at(first,8),first,[0,6]));
    expectedList(fp.eachWeekendOfInterval({start:first,end:at(first,10)}),first,at(first,10),[0,6]);
  },
  invalid_date_contract(api) {
    const bad = new Date(NaN), ordinary = opts([2,5]);
    assert.equal(api.isWeekend(bad,ordinary),false);
    assert.ok(Number.isNaN(+api.addBusinessDays(bad,1,ordinary)));
    assert.ok(Number.isNaN(+api.subBusinessDays(first,NaN,ordinary)));
    assert.ok(Number.isNaN(api.differenceInBusinessDays(first,bad,ordinary)));
    assert.deepEqual(api.eachWeekendOfInterval({start:bad,end:first},ordinary),[]);
  },
  membership_and_sets(api) {
    for(const mask of [...masks,[],all]) for(let i=0;i<7;i++) {
      const d = at(first,i);
      assert.equal(api.isWeekend(d.toISOString(),opts(Object.freeze([...mask]))),mask.includes(d.getDay()));
      assert.equal(api.isWeekend(+d,opts(mask)), mask.includes(d.getDay()));
    }
  },
  signed_shifts(api) {
    for(const mask of masks) for(let day=0;day<7;day++) for(const delta of [-13,-7,-5,-3,-1,0,1,3,5,7,13]) {
      const start=at(first,day), frozen=+start, o=opts(mask);
      dateEq(api.addBusinessDays(start,delta,o), shift(start,delta,mask),'add '+mask+' '+day+' '+delta);
      dateEq(api.subBusinessDays(start,delta,o), shift(start,-delta,mask),'sub '+mask+' '+day+' '+delta);
      assert.equal(+start,frozen);
    }
  },
  directed_differences(api) {
    for(const mask of masks) for(let start=0;start<7;start++) for(const delta of [-18,-7,-2,-1,0,1,2,7,18]) {
      const right=at(first,start), left=at(right,delta);
      left.setHours(22,53);
      assert.equal(api.differenceInBusinessDays(left,right,opts(mask)),difference(left,right,mask),'difference '+mask+' '+start+' '+delta);
    }
  },
  degenerate_calendars(api) {
    assert.equal(api.differenceInBusinessDays(at(first,-7),first,opts(all)),0);
    const unchanged=api.addBusinessDays(first,0,opts(all));
    dateEq(unchanged,first); assert.notEqual(unchanged,first);
    for(const fn of [api.subBusinessDays,api.addBusinessDays]) for(const n of [-10,2]) {
      assert.ok(Number.isNaN(+fn(first,n,opts(all))));
    }
    for(const n of [-14,-2,0,3,11]) {
      dateEq(api.addBusinessDays(first,n,opts([])),at(first,n));
      assert.equal(api.differenceInBusinessDays(at(first,n),first,opts([])),n);
    }
    expectedList(api.eachWeekendOfInterval({start:first,end:at(first,5)},opts(all)),first,at(first,5),all);
  },
  weekend_enumeration(api) {
    const mask=[1,4,6], o=opts(mask);
    for(const [a,b] of [[new Date(2024,2,5,20),new Date(2024,2,14,7)],[new Date(2024,10,6,3),new Date(2024,9,27,8)],[new Date(2024,1,29,23),new Date(2024,1,29,6)]]) {
      expectedList(api.eachWeekendOfInterval({start:a,end:b},o),a,b,mask);
    }
    const leap=new Date(2024,1,29,20);
    expectedList(api.eachWeekendOfMonth(leap,o),new Date(2024,1,1),new Date(2024,1,29),mask);
    expectedList(api.eachWeekendOfYear(leap,o),new Date(2024,0,1),new Date(2024,11,31),mask);
  },
  default_precedence_all_apis(api) {
    const mask=[3,5], d=new Date(2024,0,5,14), end=at(d,11);
    api.setDefaultOptions({weekStartsOn:3,weekendDays:mask});
    assert.deepEqual(new Set(api.getDefaultOptions().weekendDays),new Set(mask));
    for(const [options,days] of [[{},mask],[{weekendDays:undefined},mask],[opts([]),[]]]) {
      assert.equal(api.isWeekend(d,options),days.includes(d.getDay()));
      dateEq(api.addBusinessDays(d,3,options),shift(d,3,days));
      dateEq(api.subBusinessDays(d,3,options),shift(d,-3,days));
      assert.equal(api.differenceInBusinessDays(end,d,options),difference(end,d,days));
      expectedList(api.eachWeekendOfInterval({start:d,end},options),d,end,days);
      expectedList(api.eachWeekendOfMonth(d,options),new Date(2024,0,1),new Date(2024,0,31),days);
      expectedList(api.eachWeekendOfYear(d,options),new Date(2024,0,1),new Date(2024,11,31),days);
    }
    api.setDefaultOptions({weekendDays:undefined});
    assert.equal(api.getDefaultOptions().weekStartsOn,3);
    assert.equal(api.isWeekend(d),false);
  },
  default_array_isolation(api) {
    const input=[2,4]; api.setDefaultOptions({weekendDays:input});
    input.splice(0,2,0);
    assert.deepEqual(new Set(api.getDefaultOptions().weekendDays),new Set([2,4]));
    const exposed=api.getDefaultOptions().weekendDays;
    try { exposed.splice(0,exposed.length,1); } catch(error) { assert.ok(error instanceof TypeError); }
    assert.deepEqual(new Set(api.getDefaultOptions().weekendDays),new Set([2,4]));
  },
  invalid_entries_are_atomic(api) {
    const interval={start:first,end:at(first,5)};
    for(const invalid of [7,-1,1.25,NaN]) {
      const o=opts([4,invalid]);
      for(const [fn,args] of [[api.isWeekend,[first]],[api.addBusinessDays,[first,1]],[api.subBusinessDays,[first,1]],[api.differenceInBusinessDays,[first,first]],[api.eachWeekendOfInterval,[interval]],[api.eachWeekendOfMonth,[first]],[api.eachWeekendOfYear,[first]]]) {
        assert.throws(()=>fn(...args,o),RangeError);
      }
      api.setDefaultOptions({weekStartsOn:1,weekendDays:[4]});
      assert.throws(()=>api.setDefaultOptions({weekStartsOn:3,...o}),RangeError);
      assert.equal(api.getDefaultOptions().weekStartsOn,1);
      assert.deepEqual(new Set(api.getDefaultOptions().weekendDays),new Set([4]));
    }
  },
  utc_date_extension(api) {
    const {UTCDate}=req('@date-fns/utc');
    const t=new UTCDate(Date.UTC(2024,2,4,1,7,3,9)), mask=[1], o=opts(mask);
    assert.equal(api.isWeekend(t,o),true);
    const added=api.addBusinessDays(t,6,o), sub=api.subBusinessDays(t,6,o);
    assert.ok(added instanceof UTCDate && sub instanceof UTCDate);
    dateEq(added,new Date(Date.UTC(2024,2,10,1,7,3,9)));
    dateEq(sub,new Date(Date.UTC(2024,1,27,1,7,3,9)));
    const end=new UTCDate(Date.UTC(2024,2,12));
    const dates=api.eachWeekendOfInterval({start:t,end},o);
    assert.ok(dates.every(v=>v instanceof UTCDate));
    assert.deepEqual(dates.map(Number),[Date.UTC(2024,2,4),Date.UTC(2024,2,11)]);
    assert.equal(api.differenceInBusinessDays(end,t,o),6);
  },
  bounded_date_operations(api) {
    const start=new Date(2024,0,3,13,9), mask=[0,2,4], o=opts(mask);
    const weeks=50000, target=at(start,weeks*7), earlier=at(start,-weeks*7);
    // Start is a Wednesday and thus a business day at both ends of each complete cycle.
    let calls=0; const originals=new Map(['getDay','setDate'].map(k=>[k,Date.prototype[k]]));
    try {
      for(const [k,fn] of originals) Date.prototype[k]=function(...args) {
        if (++calls>512) throw new Error('over 512 weekday reads/date advances for three whole-week computations');
        return fn.apply(this,args);
      };
      dateEq(api.addBusinessDays(start,weeks*4,o),target);
      dateEq(api.subBusinessDays(start,weeks*4,o),earlier);
      assert.equal(api.differenceInBusinessDays(target,start,o),weeks*4);
    } finally { for(const [k,fn] of originals) Date.prototype[k]=fn; }
  },
  fp_api_and_exports(api,fp) {
    const mask=[2,4], o=opts(mask), d=new Date(2024,0,2,5), end=at(d,10);
    assert.equal(fp.isWeekendWithOptions(o)(d),true);
    dateEq(fp.addBusinessDaysWithOptions(o)(5)(d),shift(d,5,mask));
    dateEq(fp.subBusinessDaysWithOptions(o,5)(d),shift(d,-5,mask));
    assert.equal(fp.differenceInBusinessDaysWithOptions(o)(d)(end),difference(end,d,mask));
    expectedList(fp.eachWeekendOfIntervalWithOptions(o)({start:d,end}),d,end,mask);
    expectedList(fp.eachWeekendOfMonthWithOptions(o)(d),new Date(2024,0,1),new Date(2024,0,31),mask);
    expectedList(fp.eachWeekendOfYearWithOptions(o)(d),new Date(2024,0,1),new Date(2024,11,31),mask);
    const exports = JSON.parse(readFileSync(path.join(repo,'package.json'),'utf8')).exports;
    for(const n of names) {
      const name='./fp/'+n+'WithOptions';
      assert.ok(exports[name] || Object.keys(exports).some(p=>p.includes('*') && name.startsWith(p.split('*')[0]) && name.endsWith(p.split('*')[1])),'missing '+name+' package export');
    }
  },
  public_types() {
    const ts=req('typescript'), file=path.join(repo,'__weekend_grade__.ts');
    const probe=[
      "import { type WeekendOptions, type Day, isWeekend, addBusinessDays, subBusinessDays, differenceInBusinessDays, eachWeekendOfInterval, eachWeekendOfMonth, eachWeekendOfYear, setDefaultOptions, getDefaultOptions } from './src/index.js';",
      "import * as fp from './src/fp/index.js';",
      "const options: WeekendOptions = {weekendDays:[4,0] as const};",
      "// @ts-expect-error weekday is restricted to Day",
      "const bad: WeekendOptions = {weekendDays:[8] as const};",
      "class Special extends Date { readonly marker = true; }",
      "const d = new Special(); const interval = {start:d, end:d};",
      "const one: boolean = isWeekend(d, options); const diff: number = differenceInBusinessDays(d,d,options);",
      "const a: Special = addBusinessDays(d,4,options); const b: Special = subBusinessDays(d,2,options);",
      "const lists: Special[][] = [eachWeekendOfInterval(interval,options),eachWeekendOfMonth(d,options),eachWeekendOfYear(d,options)];",
      "setDefaultOptions(options); const days: readonly Day[] | undefined = getDefaultOptions().weekendDays;",
      "const f: boolean = fp.isWeekendWithOptions(options)(d);",
      "fp.addBusinessDaysWithOptions(options)(1)(d); fp.subBusinessDaysWithOptions(options)(1)(d);",
      "fp.differenceInBusinessDaysWithOptions(options)(d)(d); fp.eachWeekendOfIntervalWithOptions(options)(interval);",
      "fp.eachWeekendOfMonthWithOptions(options)(d); fp.eachWeekendOfYearWithOptions(options)(d);"
    ].join('\n');
    const settings={strict:true,noEmit:true,skipLibCheck:true,types:[],target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext};
    const host=ts.createCompilerHost(settings);
    const original=host.getSourceFile.bind(host);
    host.getSourceFile=(f,...args)=>f===file?ts.createSourceFile(f,probe,settings.target):original(f,...args);
    const program=ts.createProgram([file],settings,host);
    const diags=program.getSemanticDiagnostics(program.getSourceFile(file));
    assert.equal(diags.map(d=>ts.flattenDiagnosticMessageText(d.messageText,' ')).join(' / '),'');
  }
};
function load() {
  const result=req('esbuild').buildSync({stdin:{contents:'export * as api from "./src/index.ts"; export * as fp from "./src/fp/index.ts"',resolveDir:repo},platform:'node',bundle:true,format:'cjs',write:false,logLevel:'silent'});
  const compiled=new Module(path.join(repo,'__weekend_grade__.cjs'));
  compiled._compile(result.outputFiles[0].text,compiled.id);
  return compiled.exports;
}
if(process.argv[3]) {
  const id=process.argv[3];
  try {
    const {api,fp}=id==='public_types'?{}:load();
    checks[id](api,fp);
    process.stdout.write(JSON.stringify({id,passed:true}));
  } catch(error) {
    const detail=(error?.message||String(error)).slice(0,420);
    process.stdout.write(JSON.stringify({id,passed:false,detail}));
  }
} else {
  const results=Object.keys(checks).map(id=>{
    const r=spawnSync(process.execPath,[fileURLToPath(import.meta.url),repo,id],{timeout:30000,encoding:'utf8'});
    try { return JSON.parse(r.stdout); } catch { return {id,passed:false,detail:r.error?.message || r.stderr?.slice(0,420) || 'grader subprocess failed'}; }
  });
  console.log(JSON.stringify({checks:results},null,2));
}
