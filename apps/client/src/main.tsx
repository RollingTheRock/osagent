import ReactDOM from 'react-dom/client';
import App from './App';
import { api } from './lib/api';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />);

const FRONTEND_READY_RETRY_DELAYS_MS = [0, 500, 1500] as const;

const reportFrontendReady = async (): Promise<void> => {
  for (let attempt = 0; attempt < FRONTEND_READY_RETRY_DELAYS_MS.length; attempt += 1) {
    const delayMs = FRONTEND_READY_RETRY_DELAYS_MS[attempt];
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    try {
      await api.frontendReady();
      return;
    } catch (error) {
      if (attempt === FRONTEND_READY_RETRY_DELAYS_MS.length - 1) {
        console.error('Failed to report frontend ready', error);
      }
    }
  }
};

void reportFrontendReady();
