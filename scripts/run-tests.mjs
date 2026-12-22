import { spawn } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const tmpTestsDir = path.join(projectRoot, '.tmp-tests');

// The published tarball carries this suite so the Signal K plugin registry can
// run it against an App Store install, and such an install has production
// dependencies only. TypeScript is a devDependency, so resolve it instead of
// assuming a node_modules/ beside this checkout - under a Signal K server the
// plugin's dependencies are hoisted to the server's own tree - and treat "not
// installed" as "run the suites that need no compiler" rather than as failure.
// In the repo and in CI, where npm ci has run, nothing is skipped.
function resolveTscBin() {
  try {
    return require.resolve('typescript/bin/tsc');
  } catch {
    return null;
  }
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      stdio: 'inherit'
    });

    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(
          signal === null
            ? `Command failed with exit code ${code ?? 'unknown'}`
            : `Command terminated with signal ${signal}`
        )
      );
    });
  });
}

async function findCompiledTests() {
  const entries = await readdir(tmpTestsDir, { withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
    .map((entry) => path.join(tmpTestsDir, entry.name))
    .sort((left, right) => left.localeCompare(right));
}

async function findStandaloneTests(folder) {
  const standaloneTestDir = path.join(projectRoot, folder);

  try {
    const entries = await readdir(standaloneTestDir, { withFileTypes: true });

    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.cjs'))
      .map((entry) => path.join(standaloneTestDir, entry.name))
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

async function main() {
  await rm(tmpTestsDir, { recursive: true, force: true });
  const tscBin = resolveTscBin();

  if (!tscBin) {
    console.log(
      'typescript is not installed: type-checking the panel sources and their tests is skipped, ' +
        'and only the node:test suites under test/ run. Install devDependencies to run the full suite.'
    );
  }

  try {
    if (tscBin) {
      await runNode([tscBin, '-p', 'tsconfig.test.json']);
    }

    // trial/ is in the repository only, not in the published package.
    const [compiledTests, standaloneTests, trialTests] = await Promise.all([
      tscBin ? findCompiledTests() : [],
      findStandaloneTests('test'),
      findStandaloneTests('trial')
    ]);
    const testFiles = [...compiledTests, ...standaloneTests, ...trialTests];

    if (testFiles.length === 0) {
      throw new Error(`No test files found in ${tmpTestsDir} or ${path.join(projectRoot, 'test')}`);
    }

    // Compiled tests use explicit .js specifiers, so no resolver flag is
    // needed — and --experimental-specifier-resolution is not accepted by
    // every Node release the plugin CI matrix covers.
    // A regression that stops a request being bounded turns a failing test into
    // a test that never settles - this suite has hung that way before, and with
    // no timeout the CI job burns the runner's full default instead of failing.
    await runNode(['--test', '--test-timeout=30000', ...testFiles]);
  } finally {
    await rm(tmpTestsDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
