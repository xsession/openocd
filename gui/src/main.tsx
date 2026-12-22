import { createRoot } from 'react-dom/client';
import { App } from './App';
import { OpenOcdProvider } from './state/OpenOcdContext';
import { installSelects } from './utils/selectList';
import './styles.css';

installSelects();

createRoot(document.getElementById('root')!).render(
  <OpenOcdProvider>
    <App />
  </OpenOcdProvider>
);
