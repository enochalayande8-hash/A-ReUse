import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('TopAdminPanel auto-recovery only repeats when approved authors have zero verified points', () => {
  const topAdminSource = fs.readFileSync(path.resolve('src/pages/TopAdminPanel.tsx'), 'utf8');

  assert.match(
    topAdminSource,
    /const hasZeroPointApprovedAuthor = resolvedUsers\.some\(\s*\(u\) => approvedAuthorIds\.has\(u\.id\) && \(Number\(u\.verifiedPoints\) \|\| 0\) <= 0\s*\);/
  );
  assert.match(
    topAdminSource,
    /const hasMissingAccountMeta = resolvedUsers\.some\(\s*\(u\) => !u\.email\?\.trim\(\) \|\| parseValidIsoTimestamp\(u\.createdAt\) === null\s*\);/
  );
  assert.match(
    topAdminSource,
    /if \(\s*!attemptedRecently &&\s*\(hasZeroPointApprovedAuthor \|\| \(hasMissingAccountMeta && !alreadyRecovered\)\)\s*\)/
  );
});

test('server.ts getAuthUser rejects unverified tokens when adminAuth rejects verification', () => {
  const serverSource = fs.readFileSync(path.resolve('server.ts'), 'utf8');

  // If adminAuth.verifyIdToken throws or returns without uid, must return null rather than falling through to raw JWT decoding
  assert.match(
    serverSource,
    /if\s*\(adminAuth\)\s*\{\s*try\s*\{\s*const decoded = await adminAuth\.verifyIdToken\(token\);[\s\S]*?return null;\s*\}\s*catch\s*\{[\s\S]*?return null;\s*\}\s*\}/
  );

  // Fallback section (only when adminAuth itself did not initialize) must not honor decoded.role === 'TOP_ADMIN'
  const fallbackStart = serverSource.indexOf('// 3. Fallback:');
  assert.ok(fallbackStart > 0, 'Expected fallback auth block marker');
  const fallbackSection = serverSource.slice(fallbackStart, fallbackStart + 1000);
  assert.equal(/decoded\.role\s*===\s*'TOP_ADMIN'/.test(fallbackSection), false);
});
