import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = new URL('../scripts/publish-release.mjs', import.meta.url);
const integrity = createHash('sha512').update('release tarball').digest('base64');
const localIntegrity = `sha512-${integrity}`;

async function publicationDecision() {
  try {
    const release = await import(script.href);
    assert.equal(typeof release.publicationDecision, 'function');
    return release.publicationDecision;
  } catch (error) {
    assert.fail(`Release publication helper is unavailable: ${String(error)}`);
  }
}

test('a matching published tarball skips publication so release reconciliation can continue', async () => {
  const decide = await publicationDecision();
  assert.equal(
    decide({ status: 0, stdout: JSON.stringify(localIntegrity), stderr: '' }, localIntegrity),
    'skip',
  );
});

test('a missing npm package or version permits its first publication', async () => {
  const decide = await publicationDecision();
  assert.equal(
    decide(
      {
        status: 1,
        stdout: JSON.stringify({
          error: {
            code: 'E404',
            summary: 'No match found for version 0.1.0',
            detail: "'@karerckor-dev/issue-tracker@0.1.0' is not in this registry.",
          },
        }),
        stderr: 'npm error code E404',
      },
      localIntegrity,
    ),
    'publish',
  );
});

test('a previously published version with different bytes cannot be replaced', async () => {
  const decide = await publicationDecision();
  const different = `sha512-${createHash('sha512').update('different tarball').digest('base64')}`;
  assert.throws(
    () => decide({ status: 0, stdout: JSON.stringify(different), stderr: '' }, localIntegrity),
    /integrity.*differ/i,
  );
});

for (const code of ['E401', 'E403', 'E429', 'E500', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT']) {
  test(`npm lookup ${code} does not permit publication`, async () => {
    const decide = await publicationDecision();
    assert.throws(
      () =>
        decide(
          {
            status: 1,
            stdout: JSON.stringify({ error: { code, summary: 'Registry lookup failed' } }),
            stderr: `npm error code ${code}`,
          },
          localIntegrity,
        ),
      new RegExp(code),
    );
  });
}

for (const stdout of ['', 'not json', 'null', '[]', '{}', '""', '42']) {
  test(`successful npm lookup with unusable integrity ${JSON.stringify(stdout)} fails closed`, async () => {
    const decide = await publicationDecision();
    assert.throws(() => decide({ status: 0, stdout, stderr: '' }, localIntegrity));
  });
}

for (const stdout of [
  '',
  'npm error code E404',
  JSON.stringify({ code: 'E404' }),
  JSON.stringify({ error: { summary: 'E404 appears in text only' } }),
  JSON.stringify(localIntegrity),
]) {
  test(`failed npm lookup without a structured E404 ${JSON.stringify(stdout)} fails closed`, async () => {
    const decide = await publicationDecision();
    assert.throws(() => decide({ status: 1, stdout, stderr: 'E404' }, localIntegrity));
  });
}

test('E404 in an otherwise successful lookup is not permission to publish', async () => {
  const decide = await publicationDecision();
  assert.throws(() =>
    decide(
      { status: 0, stdout: JSON.stringify({ error: { code: 'E404' } }), stderr: '' },
      localIntegrity,
    ),
  );
});

test('a terminated npm lookup is not mistaken for an unpublished version', async () => {
  const decide = await publicationDecision();
  assert.throws(() =>
    decide(
      {
        status: null,
        signal: 'SIGTERM',
        stdout: JSON.stringify({ error: { code: 'E404' } }),
        stderr: '',
      },
      localIntegrity,
    ),
  );
});

test('failure to start npm is not mistaken for an unpublished version', async () => {
  const decide = await publicationDecision();
  assert.throws(() =>
    decide(
      {
        status: null,
        error: new Error('spawn npm ENOENT'),
        stdout: '',
        stderr: '',
      },
      localIntegrity,
    ),
  );
});

test('the publication CLI requires exactly one tarball', () => {
  for (const args of [[], ['first.tgz', 'second.tgz']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(script), ...args], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage:.*publish-release.*tarball/i);
  }
});
