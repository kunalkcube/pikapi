import { formatEvalReportTable, runEvalSuite, type EvalMode } from './runner.js';

function parseArgs(argv: readonly string[]): { mode?: EvalMode; jsonOnly: boolean; concurrency?: number } {
  let mode: EvalMode | undefined;
  let jsonOnly = false;
  let concurrency: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === '--') continue;

    if (arg === '--json') {
      jsonOnly = true;
      continue;
    }

    if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length).trim();
      if (val === 'live' || val === 'deterministic') {
        mode = val;
      } else {
        throw new Error(`Invalid --mode value "${val}". Expected "live" or "deterministic".`);
      }
      continue;
    }

    if (arg === '--mode') {
      const next = argv[i + 1];
      if (next === 'live' || next === 'deterministic') {
        mode = next;
        i++;
      } else {
        throw new Error(`Invalid --mode value "${next ?? ''}". Expected "live" or "deterministic".`);
      }
      continue;
    }

    if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice('--concurrency='.length));
      if (Number.isInteger(n) && n > 0) {
        concurrency = n;
      }
    }
  }

  return { mode, jsonOnly, concurrency };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mode: EvalMode =
    args.mode ?? (process.env['VERLOC_API_KEY'] ? 'live' : 'deterministic');

  const report = await runEvalSuite({
    mode,
    ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
  });

  if (!args.jsonOnly) {
    console.log(formatEvalReportTable(report));
    console.log('\nJSON Summary:');
  }

  console.log(
    JSON.stringify(
      {
        mode: report.mode,
        timestamp: report.timestamp,
        totalScenarios: report.totalScenarios,
        passedScenarios: report.passedScenarios,
        failedScenarios: report.failedScenarios,
        metrics: report.metrics,
        gates: report.gates,
        categoryBreakdown: report.categoryBreakdown,
      },
      null,
      2,
    ),
  );

  if (!report.gates.passed) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error('Eval runner failed:', err);
  process.exit(1);
});
