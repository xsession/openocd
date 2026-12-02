import { createRoot } from 'react-dom/client';
import { App } from './App';
import { OpenOcdProvider } from './state/OpenOcdContext';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <OpenOcdProvider>
    <App />
  </OpenOcdProvider>
);
