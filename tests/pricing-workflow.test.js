import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Parser, Lexer, Evaluator, data } from '@actions/expressions';
import { parse } from 'yaml';

const source = readFileSync('.github/workflows/nightly-prices.yml', 'utf8');
const workflow = parse(source);
const job = workflow.jobs.prices;
const worker = job.steps.at(-1);
const repo = 'crichardson5/magicconshopping';

test('pricing schedule matches the database day and exposes credentials only to the worker', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.schedule, [{ cron: '0 0 * * *', timezone: 'America/Los_Angeles' }]);
  assert.ok(
    readFileSync('sql/phase3.sql', 'utf8').includes(
      "at time zone '" + workflow.on.schedule[0].timezone + "'",
    ),
  );
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, 'check');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(job.environment, 'wishclaw-pricing');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(job.steps[0].with['persist-credentials'], false);
  for (const step of job.steps.filter((s) => s.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/);
  assert.equal(source.match(/secrets\./g)?.length, 1);
  assert.equal(worker.env.WISHCLAW_PRICE_DATABASE_URL, '${{ secrets.WISHCLAW_PRICE_DATABASE_URL }}');
  assert.equal(worker.run, 'node ops/update-prices.js "$MODE"');
});

function evaluate(expression, context) {
  const tokens = new Lexer(expression).lex().tokens;
  const ast = new Parser(tokens, Object.keys(context), []).parse();
  return new Evaluator(ast, JSON.parse(JSON.stringify(context), data.reviver)).evaluate().coerceString();
}

test('only an enabled main branch run can refresh, check-only rollout blocks all writes', () => {
  for (const repository of [repo, 'fork/magicconshopping']) {
    for (const ref of ['refs/heads/main', 'refs/heads/other', 'refs/tags/main']) {
      for (const setting of [undefined, 'off', 'check', 'enabled']) {
        for (const [event_name, mode] of [
          ['schedule'],
          ['workflow_dispatch', 'check'],
          ['workflow_dispatch', 'refresh'],
          ['workflow_dispatch', 'unknown'],
          ['pull_request'],
        ]) {
          const context = {
            github: { repository, ref, event_name },
            vars: { WISHCLAW_PRICING: setting },
            inputs: { mode },
          };
          const allowed =
            repository === repo &&
            ref === 'refs/heads/main' &&
            ((setting === 'enabled' && (event_name === 'schedule' || mode === 'refresh')) ||
              (['check', 'enabled'].includes(setting) && mode === 'check'));
          assert.equal(evaluate(job.if, context), String(allowed), JSON.stringify(context));
          if (allowed) assert.equal(evaluate(worker.env.MODE.slice(3, -2), context), mode ?? 'refresh');
        }
      }
    }
  }
});
