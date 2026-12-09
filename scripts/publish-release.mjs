import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function publicationDecision(result, localIntegrity) {
  if (result.error) {
    throw new Error(`npm registry lookup could not run: ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (!Number.isInteger(result.status) || result.status < 0 || result.signal) {
    throw new Error('npm registry lookup did not complete');
  }

  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error('npm registry lookup returned invalid JSON', { cause: error });
  }

  if (result.status !== 0) {
    const code = response?.error?.code;
    if (code === 'E404') return 'publish';
    throw new Error(`npm registry lookup failed: ${code ?? `exit status ${result.status}`}`);
  }
  if (typeof response !== 'string' || response.length === 0) {
    throw new Error('npm registry lookup returned no dist.integrity');
  }
  if (response !== localIntegrity) {
    throw new Error('Published version integrity differs from the release tarball');
  }
  return 'skip';
}

function main(args) {
  if (args.length !== 1) {
    throw new Error('Usage: node scripts/publish-release.mjs <tarball.tgz>');
  }
  const tarball = resolve(args[0]);
  const localIntegrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { name, version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const lookup = spawnSync('npm', ['view', `${name}@${version}`, 'dist.integrity', '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
  });

  if (publicationDecision(lookup, localIntegrity) === 'skip') {
    console.log(
      `${name}@${version} already contains this tarball; continuing release reconciliation.`,
    );
    return;
  }

  const published = spawnSync('npm', ['publish', tarball, '--access', 'public', '--provenance'], {
    cwd: root,
    stdio: 'inherit',
    timeout: 300000,
  });
  if (published.error) throw published.error;
  if (published.status !== 0) {
    throw new Error(`npm publish failed: ${published.signal ?? `exit status ${published.status}`}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
