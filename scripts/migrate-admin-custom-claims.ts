#!/usr/bin/env node
import 'dotenv/config';
import process from 'node:process';
import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getAuth, type UserRecord } from 'firebase-admin/auth';
import { getFirestore, initializeFirestore } from 'firebase-admin/firestore';
import {
  type AdminDocInput,
  BOOTSTRAP_TOP_ADMIN_EMAILS,
  BOOTSTRAP_TOP_ADMIN_UID,
  resolveTargetCustomClaimsForAccount,
  syncUserCustomClaimFromDatabase,
  type UserDocInput,
} from '../api/_lib/customClaims.js';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
} from '../api/_lib/firebaseAdmin.js';

interface CliOptions {
  apply: boolean;
  revokeStale: boolean;
  batchSize: number;
  uid?: string;
  email?: string;
}

function parseCliArgs(argv: string[]): CliOptions {
  let apply = false;
  let revokeStale = false;
  let batchSize = 10;
  let uid: string | undefined;
  let email: string | undefined;

  for (const arg of argv) {
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--dry-run') {
      apply = false;
    } else if (arg === '--revoke-stale') {
      revokeStale = true;
    } else if (arg.startsWith('--batch-size=')) {
      const parsed = Number(arg.slice('--batch-size='.length));
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 50) {
        batchSize = Math.floor(parsed);
      }
    } else if (arg.startsWith('--uid=')) {
      uid = arg.slice('--uid='.length).trim() || undefined;
    } else if (arg.startsWith('--email=')) {
      email = arg.slice('--email='.length).trim().toLowerCase() || undefined;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
A-ReUse Enterprise Custom Claims Migration Script
Usage:
  npx tsx scripts/migrate-admin-custom-claims.ts [options]

Options:
  --dry-run            Preview planned custom claim updates without writing (default)
  --apply              Apply custom claim updates and revoke tokens for demoted admins
  --revoke-stale       Scan Auth users and downgrade stale ADMIN/TOP_ADMIN claims not active in Firestore
  --batch-size=<1-50>  Concurrent Auth write batch size (default: 10)
  --uid=<UID>          Reconcile a single user by Firebase UID
  --email=<EMAIL>      Reconcile a single user by email address

Required Environment / Credentials:
  FIREBASE_PROJECT_ID   (defaults to "${DEFAULT_FIREBASE_PROJECT_ID}")
  FIREBASE_DATABASE_ID  (defaults to "${DEFAULT_FIRESTORE_DATABASE_ID}")
  Either:
    - FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
    - OR GOOGLE_APPLICATION_CREDENTIALS / gcloud Application Default Credentials (ADC)
`);
      process.exit(0);
    }
  }

  return { apply, revokeStale, batchSize, uid, email };
}

function normalizePrivateKey(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').trim();
  if (!trimmed.includes('BEGIN') || !trimmed.includes('PRIVATE KEY')) return null;
  return trimmed;
}

function initializeMigrationAdminApp(projectId: string) {
  if (getApps().length > 0) return getApp();

  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY);

  if (clientEmail && privateKey) {
    const serviceAccount: ServiceAccount = {
      projectId,
      clientEmail,
      privateKey,
    };
    return initializeApp({
      credential: cert(serviceAccount),
      projectId,
    });
  }

  // Falls back cleanly to GOOGLE_APPLICATION_CREDENTIALS / ADC in Cloud environments
  return initializeApp({ projectId });
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const projectId =
    (process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim() ||
    DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId =
    (process.env.FIREBASE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim() ||
    DEFAULT_FIRESTORE_DATABASE_ID;

  if (!databaseId || databaseId === '(default)') {
    throw new Error('Refusing to run against "(default)" database; named Firestore database ID is required.');
  }

  const app = initializeMigrationAdminApp(projectId);
  const auth = getAuth(app);
  let db;
  try {
    db = initializeFirestore(app, { preferRest: true }, databaseId);
  } catch {
    db = getFirestore(app, databaseId);
  }

  console.log(
    `[ClaimsMigration] Mode=${opts.apply ? 'APPLY' : 'DRY_RUN'} Project=${projectId} Database=${databaseId} BatchSize=${opts.batchSize}`
  );

  // Single-user targeted sync mode
  if (opts.uid || opts.email) {
    const outcome = await syncUserCustomClaimFromDatabase({
      auth,
      db,
      uid: opts.uid,
      email: opts.email,
      dryRun: !opts.apply,
    });
    console.log('[ClaimsMigration] Targeted sync result:', JSON.stringify(outcome, null, 2));
    return;
  }

  // 1. Load authoritative `/admins` docs & elevated `/users` docs
  const [adminsSnap, elevatedUsersSnap] = await Promise.all([
    db.collection('admins').get(),
    db.collection('users').where('role', 'in', ['ADMIN', 'TOP_ADMIN']).get(),
  ]);

  const adminDocsByEmail = new Map<string, AdminDocInput[]>();
  const adminDocsByUid = new Map<string, AdminDocInput[]>();
  const candidateUids = new Set<string>([BOOTSTRAP_TOP_ADMIN_UID]);
  const candidateEmails = new Set<string>(Array.from(BOOTSTRAP_TOP_ADMIN_EMAILS));

  for (const docSnap of adminsSnap.docs) {
    const data = { id: docSnap.id, ...(docSnap.data() as AdminDocInput) };
    const cleanEmail = String(data.email || '').toLowerCase().trim();
    const rawUserId = String(data.userId || docSnap.id).trim();

    if (cleanEmail) {
      candidateEmails.add(cleanEmail);
      const list = adminDocsByEmail.get(cleanEmail) || [];
      list.push(data);
      adminDocsByEmail.set(cleanEmail, list);
    }
    if (rawUserId && !rawUserId.includes('@') && !rawUserId.includes('/')) {
      candidateUids.add(rawUserId);
      const list = adminDocsByUid.get(rawUserId) || [];
      list.push(data);
      adminDocsByUid.set(rawUserId, list);
    }
  }

  const userDocsByUid = new Map<string, UserDocInput>();
  for (const docSnap of elevatedUsersSnap.docs) {
    const data = { id: docSnap.id, ...(docSnap.data() as UserDocInput) };
    userDocsByUid.set(docSnap.id, data);
    candidateUids.add(docSnap.id);
    const cleanEmail = String(data.email || '').toLowerCase().trim();
    if (cleanEmail) candidateEmails.add(cleanEmail);
  }

  // 2. Batch-resolve Firebase Auth user records cleanly via Auth SDK `getUsers` (up to 100 identifiers per RPC)
  const resolvedUsersByUid = new Map<string, UserRecord>();
  const unresolvedEmails: string[] = [];

  for (const uidChunk of chunkArray(Array.from(candidateUids), 100)) {
    const result = await auth.getUsers(uidChunk.map((uid) => ({ uid })));
    for (const user of result.users) {
      resolvedUsersByUid.set(user.uid, user);
    }
  }

  const resolvedEmails = new Set<string>(
    Array.from(resolvedUsersByUid.values())
      .map((u) => String(u.email || '').toLowerCase().trim())
      .filter(Boolean)
  );
  const remainingEmails = Array.from(candidateEmails).filter((em) => !resolvedEmails.has(em));

  for (const emailChunk of chunkArray(remainingEmails, 100)) {
    const result = await auth.getUsers(emailChunk.map((email) => ({ email })));
    for (const user of result.users) {
      resolvedUsersByUid.set(user.uid, user);
      if (user.email) resolvedEmails.add(user.email.toLowerCase().trim());
    }
    for (const missing of result.notFound) {
      if ('email' in missing && missing.email) {
        unresolvedEmails.push(missing.email);
      }
    }
  }

  // 3. Optional `--revoke-stale` full Auth scan to clear orphaned ADMIN/TOP_ADMIN claims
  if (opts.revokeStale) {
    let nextPageToken: string | undefined;
    do {
      const page = await auth.listUsers(1000, nextPageToken);
      for (const authUser of page.users) {
        const tokenRole = String(authUser.customClaims?.role || '').toUpperCase().trim();
        if ((tokenRole === 'ADMIN' || tokenRole === 'TOP_ADMIN') && !resolvedUsersByUid.has(authUser.uid)) {
          resolvedUsersByUid.set(authUser.uid, authUser);
        }
      }
      nextPageToken = page.pageToken;
    } while (nextPageToken);
  }

  // Fetch any missing `/users/{uid}` docs in batches of 30 (`getAll`) for resolved Auth users
  const missingUserDocUids = Array.from(resolvedUsersByUid.keys()).filter((uid) => !userDocsByUid.has(uid));
  for (const uidChunk of chunkArray(missingUserDocUids, 30)) {
    const refs = uidChunk.map((uid) => db.collection('users').doc(uid));
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (snap.exists) {
        userDocsByUid.set(snap.id, { id: snap.id, ...(snap.data() as UserDocInput) });
      }
    }
  }

  // 4. Plan and execute custom claim updates in bounded batches
  let inspected = 0;
  let updated = 0;
  let unchanged = 0;
  let revoked = 0;
  let failed = 0;

  const plans = Array.from(resolvedUsersByUid.values()).map((authUser) => {
    const cleanEmail = String(authUser.email || '').toLowerCase().trim();
    const combinedAdminRecords = [
      ...(adminDocsByUid.get(authUser.uid) || []),
      ...(cleanEmail ? adminDocsByEmail.get(cleanEmail) || [] : []),
    ];
    return resolveTargetCustomClaimsForAccount({
      uid: authUser.uid,
      email: cleanEmail,
      existingClaims: (authUser.customClaims || {}) as Record<string, unknown>,
      adminRecords: combinedAdminRecords,
      userDoc: userDocsByUid.get(authUser.uid) || null,
    });
  });

  for (const planBatch of chunkArray(plans, opts.batchSize)) {
    await Promise.all(
      planBatch.map(async (plan) => {
        inspected += 1;
        if (!plan.changed) {
          unchanged += 1;
          return;
        }

        const label = `${plan.uid}${plan.email ? ` (${plan.email})` : ''} -> role=${plan.targetRole}, adminStatus=${plan.targetAdminStatus}, accountStatus=${plan.targetAccountStatus} [${plan.reason}]`;
        if (!opts.apply) {
          updated += 1;
          if (plan.shouldRevokeTokens) revoked += 1;
          console.log(`[DRY-RUN] Would update ${label}`);
          return;
        }

        try {
          await auth.setCustomUserClaims(plan.uid, plan.nextClaims);
          updated += 1;
          if (plan.shouldRevokeTokens) {
            await auth.revokeRefreshTokens(plan.uid);
            revoked += 1;
          }
          console.log(
            `[APPLIED] Updated ${label}${plan.shouldRevokeTokens ? ' (refresh tokens revoked)' : ''}`
          );
        } catch (err: any) {
          failed += 1;
          console.error(`[ERROR] Failed updating ${plan.uid}:`, err?.message || err);
        }
      })
    );
  }

  if (unresolvedEmails.length > 0) {
    console.log(
      `[ClaimsMigration] Skipped ${unresolvedEmails.length} pre-appointed email(s) with no Firebase Auth signup yet:`,
      unresolvedEmails.join(', ')
    );
  }

  console.log(
    `[ClaimsMigration] Complete. Inspected=${inspected} Updated=${updated} Unchanged=${unchanged} TokensRevoked=${revoked} PendingSignup=${unresolvedEmails.length} Failed=${failed}`
  );

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[ClaimsMigration] Fatal error:', err?.message || err);
  process.exit(1);
});
