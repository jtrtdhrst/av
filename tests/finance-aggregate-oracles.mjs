#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
// Pure formula oracles: no DB, HTTP, credentials or production writes.
const context = vm.createContext({window:{},document:{},console,Date,Intl,setTimeout,clearTimeout,URL,Math});
for(const name of ['core.js','data.js','state.js'])
  vm.runInContext(fs.readFileSync(path.join(process.cwd(),'public/js',name),'utf8'),context,{filename:name});
const AV=context.window.AV;
const eq=(a,b,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<1e-8,label+': '+a+' != '+b);
const state=AV.buildEmpty();
state.accounts=[
{id:'a',name:'Included',currency:'USDT',start:1000,balance:1234.56,include:true},
{id:'b',name:'Excluded',currency:'USDT',start:10000,balance:10000,include:false}
];
state.trades=[
{id:'one',account:'Included',date:'2026-03-01T10:00:00Z',closedAt:'2026-03-04T10:00:00Z',result:22,fee:1,
 partials:[{at:'2026-03-02T10:00:00Z',result:10},{at:'2026-03-03T10:00:00Z',result:-3}],r:1.1},
{id:'two',account:'Included',date:'2026-03-05T10:00:00Z',closedAt:'2026-03-05T11:00:00Z',result:-8,fee:.4,r:-.5},
{id:'three',account:'Included',date:'2026-03-06T10:00:00Z',result:null,fee:null,
 partials:[{at:'2026-03-06T10:00:00Z',result:3}]},
{id:'four',account:'Excluded',date:'2026-03-06T11:00:00Z',closedAt:'2026-03-06T12:00:00Z',result:9999,fee:0}
];
state.flows=[
{account:'Included',type:'Wpłata',amount:120},
{account:'Included',type:'Wypłata',amount:50},
{account:'Excluded',type:'Wpłata',amount:10000}
];
const events=AV.tradeRealizedEvents(state.trades[0]);
assert.deepEqual(Array.from(events,e=>e.result),[10,-3,15]);
eq(events.reduce((v,e)=>v+e.result,0),22,'partials sum');
assert.equal(AV.isTradeClosed(state.trades[2]),false);
assert.equal(AV.tradeRealizedEvents(state.trades[2]).length,1);
const included=AV.realizedTrades(state);
assert.equal(included.length,3);
const metrics=AV.computeStats(included,state);
assert.equal(metrics.n,3);
assert.equal(metrics.wins,2);
assert.equal(metrics.losses,1);
eq(metrics.net,17,'net');
eq(metrics.gp,25,'gross profit');
eq(metrics.gl,8,'gross loss');
eq(metrics.pf,3.125,'profit factor');
assert.equal(metrics.fees,null,'Unknown fees must remain unknown');
eq(AV.startCapital(state),1000,'initial capital');
eq(AV.totalCapital(state),1234.56,'included manual balance');
eq(AV.calculatedEquity(state),1087,'initial + realized + net cashflows');
state.trades[2].fee=0;
eq(AV.computeStats(AV.realizedTrades(state),state).fees,1.4,'known fees');
const bulk=AV.buildEmpty();
bulk.accounts=[state.accounts[0]];
bulk.trades=Array.from({length:250},(_,i)=>({id:'p'+i,account:'Included',date:'2026-01-01T10:00:00Z',
closedAt:'2026-01-01T11:00:00Z',result:((i*73)%151)-75}));
const values=bulk.trades.map(t=>t.result);
const oracle={
wins:values.filter(v=>v>0).length,
losses:values.filter(v=>v<0).length,
net:values.reduce((a,v)=>a+v,0),
gp:values.filter(v=>v>0).reduce((a,v)=>a+v,0),
gl:-values.filter(v=>v<0).reduce((a,v)=>a+v,0)
};
const m=AV.computeStats(AV.realizedTrades(bulk),bulk);
assert.equal(m.n,250);assert.equal(m.wins,oracle.wins);assert.equal(m.losses,oracle.losses);
eq(m.net,oracle.net,'250-trade net');eq(m.gp,oracle.gp,'250-trade gains');
eq(m.gl,oracle.gl,'250-trade losses');eq(m.pf,oracle.gp/oracle.gl,'250-trade PF');
const tax=AV.buildEmpty();
tax.tax={version:AV.TAX_VERSION,year:2026,carryLoss:100};
tax.flows=[
{id:'cost',date:'2026-01-02',type:'Wpłata',tax:'cost',fiat:1000,currency:'PLN'},
{id:'income',date:'2026-02-02',type:'Wypłata',tax:'income',fiat:300,currency:'EUR',fx:4},
{id:'unknown',date:'2026-02-03',type:'Wypłata',tax:'income',fiat:900,currency:'EUR',fx:0}
];
const tt=AV.taxData(tax);
eq(tt.revenue,1200,'PIT revenue');eq(tt.costs,1000,'PIT costs');
eq(tt.income,100,'PIT taxable');eq(tt.due,19,'PIT 19%');
assert.equal(tt.invalidFlows,1,'Unknown FX must be excluded');
console.log('FINANCIAL ORACLES PASS — 250 trades, partials, equity, fees, tax, account isolation');

