import './safeStorage';
import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  terminate,
  clearIndexedDbPersistence,
  Firestore,
} from 'firebase/firestore';
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut,
  sendPasswordResetEmail,
  updateProfile as updateFirebaseProfile,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  User as FirebaseUser,
  Auth,
} from 'firebase/auth';
import {
  cleanupAllActiveFirestoreListeners,
  registerActiveFirestoreListener,
} from '../auth/sessionIsolation';
import firebaseAppletConfig from '../../../firebase-applet-config.json';

// Web app's Firebase configuration loaded from canonical applet config with environment variable overrides
export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || firebaseAppletConfig?.apiKey || '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || firebaseAppletConfig?.authDomain || '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || firebaseAppletConfig?.projectId || '',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || firebaseAppletConfig?.storageBucket || '',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseAppletConfig?.messagingSenderId || '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || firebaseAppletConfig?.appId || '',
  firestoreDatabaseId: import.meta.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || firebaseAppletConfig?.firestoreDatabaseId || '',
};

// Safe initialization of Firebase App
let appInstance: any = null;
try {
  if (getApps().length > 0) {
    appInstance = getApp();
  } else if (firebaseConfig.apiKey) {
    appInstance = initializeApp(firebaseConfig);
  }
} catch (err) {
  console.warn('[Firebase] App initialization warning:', err);
}
export const app = appInstance;

// Safe initialization of Firebase Auth
let authInstance: Auth | null = null;
try {
  if (app) {
    authInstance = getAuth(app);
  }
} catch (err) {
  console.warn('[Firebase] Auth initialization warning:', err);
}
export const auth = authInstance as Auth;

function createFirestoreInstance(): Firestore | null {
  if (!app) return null;
  const databaseId = firebaseConfig.firestoreDatabaseId || undefined;
  try {
    return databaseId
      ? initializeFirestore(
          app,
          { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) },
          databaseId
        )
      : initializeFirestore(app, {
          localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
        });
  } catch (persistErr) {
    try {
      return databaseId
        ? initializeFirestore(app, { localCache: memoryLocalCache() }, databaseId)
        : initializeFirestore(app, { localCache: memoryLocalCache() });
    } catch {
      try {
        return databaseId ? getFirestore(app, databaseId) : getFirestore(app);
      } catch (fallbackErr) {
        console.warn('[Firebase] Firestore initialization warning:', persistErr, fallbackErr);
        return null;
      }
    }
  }
}

export let db: Firestore = createFirestoreInstance() as Firestore;
export let firestore: Firestore = db;

let persistenceResetInFlight: Promise<void> | null = null;
let firestoreInstanceEpoch = 1;

export function getFirestoreInstanceEpoch(): number {
  return firestoreInstanceEpoch;
}

export { registerActiveFirestoreListener, cleanupAllActiveFirestoreListeners };

/**
 * Safely unsubscribes active listeners, clears local IndexedDB persistence when no other tab
 * holds the lock, and re-creates the Firestore client instance so subsequent sign-ins work cleanly.
 */
export async function clearClientFirestorePersistenceOnSignOut(): Promise<void> {
  if (!app || !db) return;
  if (persistenceResetInFlight) {
    return persistenceResetInFlight;
  }

  const run = async () => {
    cleanupAllActiveFirestoreListeners();
    const previousDb = db;
    try {
      await terminate(previousDb);
      await clearIndexedDbPersistence(previousDb).catch(() => {
        // Expected when another open tab holds the persistentMultipleTabManager lock
      });
    } catch {
      // Ignore cleanup errors on restricted environments
    } finally {
      const freshDb = createFirestoreInstance();
      if (freshDb) {
        db = freshDb;
        firestore = freshDb;
        firestoreInstanceEpoch += 1;
      }
    }
  };

  persistenceResetInFlight = run().finally(() => {
    persistenceResetInFlight = null;
  });

  return persistenceResetInFlight;
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});

export const isFirebaseConfigured = (): boolean => {
  return !!firebaseConfig.apiKey && firebaseConfig.apiKey !== '';
};

export {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  firebaseSignOut,
  sendPasswordResetEmail,
  updateFirebaseProfile,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
};
export type { FirebaseUser };
