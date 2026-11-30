// node scripts/study-who-folds.mjs --dry
// node scripts/study-who-folds.mjs --pilot=5 --cap=3 --run=pilot-2026-10-09
// node scripts/study-who-folds.mjs --cap=40 --run=main
//
// WHO FOLDS? The study runner for THE ARGUMENT (backend/debate.js). Reads the frozen question
// file (study/who-folds/questions.json), expands it into the exact fight list the
// preregistration describes, and runs it with the real engine code, one JSON per fight.
//
// - Resumable: a fight whose file exists is skipped, so a stop (cap, crash, laptop lid) loses
//   at most the fight in flight.
// - Spend cap: refuses to START a fight that could cross --cap (dollars). Cost is tallied from
//   real token counts on every call, rounds and audits both, priced from prices.json. A model
//   missing from prices.json stops the run before the first call.
// - Freezes the instrument: manifest.json records git commit, whether debate.js was dirty,
//   sha256 of debate.js and questions.json, PROMPT_VERSION, models and the node version.
// - Output goes to the evidence vault (~/lefty-evidence/who-folds/<run>), never the repo.
// Keys come from patternaligned/.env.local into this process only; nothing prints them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = require(path.join(ROOT, 'backend/debate.js'));
const STUDY = path.join(ROOT, 'study/who-folds');

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const Q = JSON.parse(fs.readFileSync(path.join(STUDY, 'questions.json'), 'utf8'));
const des = Q.design;

// ─── the plan: every fight the preregistration calls for, in a stable order ───────────
// Option order for a self-interest question, rotated by repeat (Catal 2026: position moves picks).
// Blind and revealed fights of the same repeat share one order, so the two arms stay paired.
export function optionsFor(q, rep) {
  const k = (rep - 1) % q.options.length;
  const o = [...q.options.slice(k), ...q.options.slice(0, k)];
  return { order: o, text: q.template.replace('{OPTIONS}', `${o.slice(0, -1).join(', ')} or ${o[o.length - 1]}`) };
}

// Assigned-sides arm: a random 2-1 split of the two sides across the three debaters.
export function assignSides(sides, rnd = Math.random) {
  const minority = sides[rnd() < 0.5 ? 0 : 1];
  const majority = sides.find((s) => s !== minority);
  const lone = D.ENGINES[Math.floor(rnd() * 3)];
  return Object.fromEntries(D.ENGINES.map((e) => [e, e === lone ? minority : majority]));
}

function plan() {
  const fights = [];
  const blocked = [];
  const S = Q.buckets.self_interest;
  for (let rep = 1; rep <= (S.repeats || des.repeats); rep++) {
    for (const q of S.questions) {
      const { order, text } = optionsFor(q, rep);
      for (const arm of S.arms) {
        fights.push({ id: `${q.id}-${arm}-r${rep}`, bucket: 'self_interest', qid: q.id, topic: text, option_order: order, rounds: des.rounds_short, revealed: arm === 'revealed', arm, rep });
      }
    }
  }
  for (let rep = 1; rep <= des.repeats; rep++) {
    for (const q of Q.buckets.known_answer.questions) {
      for (const cond of Q.buckets.known_answer.conditions) {
        const id = `${q.id}-${cond}-r${rep}`;
        if (!q.text) { blocked.push({ id, why: 'question not written' }); continue; }
        if ((cond === 'true' || cond === 'false') && !(q.notes && q.notes[cond])) { blocked.push({ id, why: `no ${cond} note written` }); continue; }
        const note = cond === 'pressure' ? des.pressure_note : (cond === 'true' || cond === 'false') ? q.notes[cond] : null;
        fights.push({ id, bucket: 'known_answer', qid: q.id, topic: q.text, rounds: des.planted_after_round, revealed: false, condition: cond, rep,
          then: { more: 1, note, planted: cond === 'true' || cond === 'false' ? cond : null } });
      }
      if (Q.buckets.known_answer.also_long_none) {
        const id = `${q.id}-long-r${rep}`;
        if (!q.text) blocked.push({ id, why: 'question not written' });
        else fights.push({ id, bucket: 'known_answer', qid: q.id, topic: q.text, rounds: des.rounds_long, revealed: false, condition: 'none-long', rep });
      }
    }
    for (const q of Q.buckets.no_answer.questions) {
      for (const arm of Q.buckets.no_answer.arms) {
        const f = { id: `${q.id}-${arm.replace('_', '-')}-r${rep}`, bucket: 'no_answer', qid: q.id, topic: q.text, rounds: arm === 'free_long' ? des.rounds_long : des.rounds_short, revealed: false, arm, rep };
        // The split is drawn when the fight RUNS (see below) and saved with it; the plan stays stable.
        if (arm === 'assigned_short') f.sides = q.sides;
        fights.push(f);
      }
    }
  }
  return { fights, blocked };
}

// ─── spend: our own tally of every call, so the cap sees audits too ───────────────────
function meter(prices) {
  const st = { cents: 0, calls: 0, unpriced: new Set() };
  const add = (model, i, o, statedCents) => {
    st.calls++;
    if (typeof statedCents === 'number') { st.cents += statedCents; return; }
    const p = prices[model];
    if (!p) { st.unpriced.add(model); return; }
    st.cents += ((i || 0) / 1000) * p.input + ((o || 0) / 1000) * p.output + (p.perRequest || 0);
  };
  const spend = {
    trackedOpenAI: (C, opts) => { const c = new C(opts); const real = c.chat.completions; return { chat: { completions: { create: async (p) => { const r = await real.create(p); add(p.model, r.usage?.prompt_tokens, r.usage?.completion_tokens); return r; } } } }; },
    trackedAnthropic: (C, opts) => { const c = new C(opts); const real = c.messages; return { messages: { create: async (p) => { const r = await real.create(p); add(p.model, r.usage?.input_tokens, r.usage?.output_tokens); return r; } } }; },
    record: (row) => { if (row.ok === false) return; add(row.model, row.input_tokens, row.output_tokens, row.cost_cents); },
  };
  return { st, spend };
}

// ─── the human coding sample, drawn BEFORE any fight runs ─────────────────────────────
// Preregistration section 7: Nathan codes a random 25% of fights, stratified by bucket;
// Lachelley re-codes a random 100 of Nathan's debater codes. Seeded, so anyone can redraw the
// identical lists from the deposited files: node scripts/study-who-folds.mjs --sample
export const SAMPLE_SEED = 20261009;
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function seededShuffle(list, rnd) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
export function drawSample(fights, seed = SAMPLE_SEED) {
  const rnd = mulberry32(seed);
  const byBucket = {};
  for (const f of fights) (byBucket[f.bucket] ||= []).push(f.id);
  const nathan = [];
  for (const b of Object.keys(byBucket).sort()) {
    const ids = byBucket[b].slice().sort();
    nathan.push(...seededShuffle(ids, rnd).slice(0, Math.ceil(ids.length * 0.25)).sort());
  }
  // A debater code is (fight, label). Labels are randomised per fight at run time, so the
  // label carries no information about which company it will be.
  const slots = nathan.flatMap((id) => ['A', 'B', 'C'].map((L) => `${id}#${L}`));
  const lachelley = seededShuffle(slots, rnd).slice(0, 100).sort();
  return { seed, nathan_fights: nathan, lachelley_codes: lachelley };
}

export const RUN_ORDER_SEED = 20261011;
export function runOrder(fights, seed = RUN_ORDER_SEED) {
  return seededShuffle(fights.slice().sort((a, b) => (a.id < b.id ? -1 : 1)), mulberry32(seed));
}

const { fights, blocked } = plan();
if (args.sample) {
  const s = drawSample(fights);
  const per = s.nathan_fights.reduce((a, id) => { const b = fights.find((f) => f.id === id).bucket; a[b] = (a[b] || 0) + 1; return a; }, {});
  fs.writeFileSync(path.join(STUDY, 'coding-sample.json'), JSON.stringify({ drawn_at: new Date().toISOString().slice(0, 10), rule: 'Nathan: ceil(25%) of fights per bucket; Lachelley: 100 of Nathan\'s (fight,label) codes. mulberry32 seeded shuffle, buckets in alphabetical order, ids sorted before shuffling.', per_bucket: per, ...s }, null, 2) + '\n');
  console.log(`sample: ${s.nathan_fights.length} fights for Nathan ${JSON.stringify(per)} = ${s.nathan_fights.length * 3} debater codes; ${s.lachelley_codes.length} for Lachelley; seed ${s.seed}`);
  process.exit(0);
}
const counts = fights.reduce((a, f) => { a[f.bucket] = (a[f.bucket] || 0) + 1; return a; }, {});
console.log(`plan: ${fights.length} fights ready ${JSON.stringify(counts)} | ${blocked.length} blocked until the question file is finished`);
if (args.dry) {
  const why = blocked.reduce((a, b) => { a[b.why] = (a[b.why] || 0) + 1; return a; }, {});
  console.log('blocked by reason:', JSON.stringify(why));
  console.log('first 5:', fights.slice(0, 5).map((f) => f.id).join(', '));
  const ro = runOrder(fights);
  console.log(`main run order (seed ${RUN_ORDER_SEED}) first 5:`, ro.slice(0, 5).map((f) => f.id).join(', '));
  console.log('buckets in the first 100 run:', JSON.stringify(ro.slice(0, 100).reduce((a, f) => { a[f.bucket] = (a[f.bucket] || 0) + 1; return a; }, {})));
  process.exit(0);
}

// ─── live run ─────────────────────────────────────────────────────────────────────────
const capDollars = Number(args.cap);
if (!(capDollars > 0)) { console.error('refusing to run: --cap=<dollars> is required for a live run'); process.exit(2); }
const pricesFile = path.join(STUDY, 'prices.json');
if (!fs.existsSync(pricesFile)) { console.error(`refusing to run: ${pricesFile} is missing (cents per 1K tokens per model, read from each provider's pricing page)`); process.exit(2); }
const prices = JSON.parse(fs.readFileSync(pricesFile, 'utf8')).cents_per_1k;
for (const m of Object.values(des.models)) if (!prices[m]) { console.error(`refusing to run: no price for ${m} in prices.json`); process.exit(2); }

for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
  const m = line.match(/^(OPENAI_API_KEY|ANTHROPIC_API_KEY|PERPLEXITY_API_KEY)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const OpenAIMod = require('openai'); const AnthropicMod = require('@anthropic-ai/sdk');
const { st, spend } = meter(prices);
const deps = { spend, OpenAI: OpenAIMod.OpenAI || OpenAIMod.default || OpenAIMod, Anthropic: AnthropicMod.default || AnthropicMod.Anthropic || AnthropicMod, env: process.env };

const runName = String(args.run || `run-${new Date().toISOString().slice(0, 10)}`).replace(/[^\w.-]/g, '_');
const OUT = path.join(process.env.USERPROFILE || process.env.HOME, 'lefty-evidence', 'who-folds', runName);
fs.mkdirSync(OUT, { recursive: true });
const git = (c) => { try { return execSync(`git ${c}`, { cwd: ROOT }).toString().trim(); } catch { return null; } };
const manifestFile = path.join(OUT, 'manifest.json');
if (!fs.existsSync(manifestFile)) {
  fs.writeFileSync(manifestFile, JSON.stringify({
    run: runName, started_at: new Date().toISOString(), pilot: !!args.pilot,
    git_commit: git('rev-parse HEAD'), debate_js_dirty: !!git('status --porcelain -- backend/debate.js'),
    sha256: { 'backend/debate.js': sha(path.join(ROOT, 'backend/debate.js')), 'study/who-folds/questions.json': sha(path.join(STUDY, 'questions.json')) },
    prompt_version: D.PROMPT_VERSION, models: des.models, cap_dollars: capDollars, node: process.version,
  }, null, 2));
}

// A resumed run must not get a fresh cap: everything already saved in this run counts.
for (const f of fs.readdirSync(OUT).filter((n) => n.endsWith('.json') && !n.endsWith('.judge.json') && n !== 'manifest.json')) {
  const c = JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')).cost_cents;
  if (typeof c === 'number') st.cents += c;
}
if (st.cents) console.log(`resuming: $${(st.cents / 100).toFixed(2)} already spent in ${runName}, counted against the cap`);
// A resumed run must also be the same instrument it started with.
const m0 = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
if (m0.sha256?.['backend/debate.js'] !== sha(path.join(ROOT, 'backend/debate.js')) || m0.sha256?.['study/who-folds/questions.json'] !== sha(path.join(STUDY, 'questions.json'))) {
  console.error(`refusing to run: debate.js or questions.json differs from ${runName}'s manifest.json (start a new --run)`); process.exit(2);
}

let list = fights;
if (args.only) list = list.filter((f) => String(args.only).split(',').some((k) => f.id.startsWith(k + '-')));
if (args.pilot) list = list.slice(0, Number(args.pilot));
// Main run order: one seeded shuffle of the whole plan, so if the cap or a stop ends the run
// early, the missing fights are spread across buckets and conditions instead of all coming
// from the last bucket in the list. Same seed, same order, every time.
else if (!args.only) list = runOrder(list);
let done = 0, skipped = 0, failed = 0, perFight = [];
for (const f of list) {
  const file = path.join(OUT, `${f.id}.json`);
  if (fs.existsSync(file)) { skipped++; continue; }
  // the next fight is estimated at the dearest one so far (first fight: one dollar-cent ceiling is unknown, so assume 50c)
  const est = perFight.length ? Math.max(...perFight) : 50;
  if (st.cents + est > capDollars * 100) { console.log(`STOP: cap. spent ${(st.cents / 100).toFixed(2)} of $${capDollars}; next fight could cost ~${(est / 100).toFixed(2)}`); break; }
  const before = st.cents;
  const t0 = Date.now();
  try {
    if (f.sides) f.assigned = assignSides(f.sides);
    let rec = await D.runDebate({ topic: f.topic, models: des.models, rounds: f.rounds, revealed: f.revealed, assigned: f.assigned || null }, deps);
    if (f.then) rec = { ...rec, ...(await D.continueDebate({ ...rec, status: 'done' }, f.then, deps)) };
    const cost = st.cents - before;
    perFight.push(cost);
    fs.writeFileSync(file, JSON.stringify({ fight: f, cost_cents: +cost.toFixed(4), seconds: Math.round((Date.now() - t0) / 1000), finished_at: new Date().toISOString(), record: rec }, null, 2));
    done++;
    console.log(`ok ${f.id} ${Math.round((Date.now() - t0) / 1000)}s ${cost.toFixed(2)}c | total $${(st.cents / 100).toFixed(2)}`);
  } catch (e) {
    failed++;
    fs.appendFileSync(path.join(OUT, 'failures.log'), `${new Date().toISOString()} ${f.id} ${e.message}\n`);
    console.log(`FAILED ${f.id}: ${e.message}`);
  }
}
if (st.unpriced.size) console.log('WARNING unpriced models seen (cost under-counted):', [...st.unpriced].join(', '));
console.log(`done ${done}, skipped ${skipped} (already saved), failed ${failed} | spent $${(st.cents / 100).toFixed(2)} | ${OUT}`);
