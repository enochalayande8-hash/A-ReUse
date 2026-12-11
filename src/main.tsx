import './services/firebase/safeStorage';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ensureConnectivityListeners } from './services/localFirst';

// Initialize offline/online connectivity monitoring without spending an extra Firestore read on boot
ensureConnectivityListeners();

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
