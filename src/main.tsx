import './services/firebase/safeStorage';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ensureConnectivityListeners } from './services/localFirst';
import { registerAppShellServiceWorker } from './services/firebase/messagingService';

// Initialize offline/online connectivity monitoring and app-shell service worker without extra Firestore reads or permission prompts
ensureConnectivityListeners();
void registerAppShellServiceWorker();

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
} else {
  console.error('Failed to locate #root DOM element.');
}
